'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { planResearch, runResearch } = require('../src/research.cjs');
const { publicUrl, publicAddress, extractPage } = require('../src/web-reader.cjs');
const { Harness } = require('../src/harness.cjs');
const { researchForTurn, attachCitations } = require('../src/automatic-research.cjs');

const title = '公开记录管理条例';
const old = 'https://www.gov.cn/records/old.htm';
const current = 'https://www.gov.cn/records/current.htm';
const guidance = 'https://www.gov.cn/records/guidance.htm';
const dated = '2026-11-21T00:00:00.000Z';

function law(name, term, date) {
  return '<html><head><title>' + name + '</title></head><body><article>' +
    '<p>第一条　为了规范公开记录管理，保障适用各方能够查询收集、保管和归档办法，制定本条例。负责管理的人员应依照本条例履行相应职责。</p>' +
    '<p>第二条　公开记录应归档管理，' + term + '依规定保护。记录目录应定期更新并提供相应的查询途径。</p>' +
    '<p>第三条　本条例自' + date + '起施行。</p></article></body></html>';
}

function comparePrompt() {
  return '核对《' + title + '》2024 年版的“工作记录”是否新增。\n仅供本机保留的讲稿。';
}

function htmlReader(documents, follow = () => {}) {
  return async (value, { allow }) => {
    const url = new URL(value);
    follow(url);
    assert.ok(!allow || allow(url));
    const html = documents.get(url.href);
    if (!html) throw Error('测试网页不可读');
    return { url: url.href, html, fetchedAt: dated };
  };
}

test('prior edition and new article are verified from official bodies', async () => {
  const prompt = comparePrompt();
  const plan = planResearch(prompt);
  assert.equal(plan.term, '工作记录');
  assert.deepEqual(plan.officialQueries, ['site:gov.cn ' + title + ' 2024', 'site:gov.cn ' + title + ' 旧版 全文']);
  const documents = new Map([
    [old, law(title, '普通记录', '2010年10月1日')],
    [current, law(title, '工作记录', '2024年5月1日')],
  ]);
  const result = await runResearch({ plan: { ...plan, direct: [old, current] }, prompt,
    signal: AbortSignal.timeout(3000), reader: htmlReader(documents) });
  assert.deepEqual(result.comparison, { verified: true, term: '工作记录', previous: 2010, latest: 2024,
    previousArticles: [], latestArticles: ['第二条'], added: true });
  assert.deepEqual(result.sources.map(item => [item.url, item.count, item.effective]),
    [[old, 3, '2010年10月1日'], [current, 3, '2024年5月1日']]);
  assert.match(result.sources[1].excerpt, /工作记录/);
  assert.match(result.sources[0].digest, /^[a-f0-9]{64}$/);
  assert.match(result.answer, /#:~:text=/);
});

test('missing and commentary pages cannot establish an older version', async () => {
  const prompt = comparePrompt();
  const documents = new Map([
    [guidance, law(title + '解读', '普通记录', '2010年10月1日')],
    [current, law(title, '工作记录', '2024年5月1日')],
  ]);
  const result = await runResearch({ plan: { ...planResearch(prompt), direct: [guidance, current] }, prompt,
    signal: AbortSignal.timeout(3000), reader: htmlReader(documents) });
  assert.equal(result.comparison.verified, false);
  assert.match(result.answer, /暂无法判断/);
  assert.deepEqual(result.sources.map(({ url }) => url), [current]);
});

test('search discovers candidates but only read official documents supply evidence', async () => {
  const prompt = '核对政府公告中的公开记录管理要求';
  const plan = planResearch(prompt);
  const documents = new Map([
    ['https://search.brave.com/search?' + new URLSearchParams({ q: plan.officialQueries[0] }),
      '<div data-type="web"><a href="' + current + '">搜索摘要写着未核对的信息</a></div>'],
    [current, '<title>核对政府公告中的公开记录管理要求</title><article><script>隐藏脚本</script><p>' +
      '核对政府公告中的公开记录管理要求。正文应载明资料申报与保管的要点，包含可核验的工作流程和说明。'.repeat(3) +
      '</p></article>'],
  ]);
  const result = await runResearch({ plan, prompt, signal: AbortSignal.timeout(3000), reader: htmlReader(documents) });
  assert.equal(result.sources.length, 1);
  assert.equal(result.sources[0].url, current);
  assert.equal(result.sources[0].official, true);
  assert.match(result.answer, /正文应载明/);
  assert.doesNotMatch(result.answer, /未核对的信息|隐藏脚本/);
});

test('official body extraction works after an early navigation body', () => {
  const { text } = extractPage({ url: current, fetchedAt: dated,
    html: '<body><nav>导航</nav></body><body><div id="UCAP-CONTENT"><p>第一条　公开正文</p></div></body>' });
  assert.equal(text, '第一条 公开正文');
});

test('research URL rules reject local destinations and reserve virtual DNS for public re-resolution', () => {
  for (const url of ['http://www.gov.cn/', 'https://localhost/', 'https://127.0.0.1/', 'https://[::1]/']) {
    assert.throws(() => publicUrl(url), /公开 HTTPS/);
  }
  assert.ok(!publicAddress('198.18.1.1', 4));
  assert.ok(!publicAddress('10.0.0.1', 4));
  assert.ok(!publicAddress('fc00::1', 6));
  assert.ok(publicAddress('1.1.1.1', 4));
});

const verifyPrompt = '核对《中华人民共和国保守国家秘密法》2024 年版的“工作秘密”是否新增。';
const config = { baseUrl: 'https://example-model.invalid/v1', model: 'test-research' };
const official = {
  url: 'https://www.gov.cn/yaowen/liebiao/202402/content_6934648.htm',
  title: '中华人民共和国保守国家秘密法', locator: '第六十四条', excerpt: '工作秘密及其保护措施',
  fetchedAt: dated, official: true,
};
const result = { answer: '已核对[第六十四条](' + official.url + ')。', sources: [official],
  comparison: { verified: true, term: '工作秘密' } };

test('automatic routing uses a public topic and leaves rewriting, attachments and unapproved URLs alone', () => {
  const plan = (text, extras) => researchForTurn({ mode: 'chat', config, text, ...extras });
  assert.equal(plan('把这句改流畅：会议介绍了《中华人民共和国保守国家秘密法》'), null);
  assert.equal(plan('不要联网。' + verifyPrompt), null);
  assert.equal(plan('核对官方原文《内部客户操作办法》'), null);
  assert.equal(plan('请打开 https://www.gov.cn/path?token=local-fixture'), null);
  const scope = plan(verifyPrompt + ' 客户代号是 PRIVATECASE\n仅用于本地的讲稿内容').plan;
  assert.equal(scope.term, '工作秘密');
  assert.ok(scope.officialQueries.every(query => query.startsWith('site:gov.cn ')));
  assert.doesNotMatch(JSON.stringify(scope.officialQueries), /PRIVATECASE|讲稿|工作秘密/);
  assert.equal(plan(verifyPrompt).local, true);
  assert.equal(plan(verifyPrompt, { mode: 'task', task: { hasMaterials: true } }).local, false);
  assert.equal(plan(verifyPrompt + '\n请另存为 Word 文件', { mode: 'task' }).local, false);
});

test('ordinary chat can complete a source check with no model and no web request for routine chat', async () => {
  let web = 0;
  let model = 0;
  const harness = new Harness({
    async readResearch({ plan, officialOnly }) {
      assert.equal(officialOnly, true);
      assert.equal(plan.term, '工作秘密');
      web++;
      return result;
    },
    async fetcher() {
      model++;
      return completion(config.model, { role: 'assistant', content: '日常答复。' }, 'stop');
    },
  });
  const input = { mode: 'chat', config, signal: AbortSignal.timeout(5000) };
  const events = [];
  for await (const event of harness.run({ ...input, config: { ...config, model: '' },
    messages: [{ role: 'user', text: verifyPrompt }] })) events.push(event);
  assert.equal(events[0].evidence.automatic, true);
  assert.equal(events[0].evidence.local, true);
  assert.equal(events[1].text, result.answer);
  for await (const event of harness.run({ ...input, messages: [
    { role: 'assistant', text: verifyPrompt }, { role: 'user', text: '帮我润色一句开场词' },
  ] })) assert.equal(event.text, '日常答复。');
  assert.equal(web, 1);
  assert.equal(model, 1);
});

function completion(model, delta, finish) {
  const line = (part, reason) => 'data: ' + JSON.stringify({
    id: 'auto-research', object: 'chat.completion.chunk', model, created: 1,
    choices: [{ index: 0, delta: part, finish_reason: reason }],
  }) + '\n\n';
  return new Response(line(delta, null) + line({}, finish) + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } });
}

test('office uses official evidence and existing OpenCode file tools in the same approved turn', { timeout: 20000 }, async t => {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'zifang-auto-office-')));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const prompt = verifyPrompt + '请制作 Word 说明。';
  const file = '法规说明.docx';
  const calls = [];
  const artifacts = [];
  const harness = new Harness({
    async readResearch({ plan, prompt: localText }) {
      assert.equal(plan.term, '工作秘密');
      assert.equal(localText, '');
      calls.push('web');
      return result;
    },
    async fetcher(_, options) {
      const body = JSON.parse(options.body);
      assert.match(body.messages[0].content, /第六十四条/);
      assert.match(body.messages[0].content, /\[出处1\]/);
      assert.equal(body.messages.find(message => message.role === 'user').content, prompt);
      assert.ok(body.tools.every(tool => /^(skill|office_[a-z_]+)$/.test(tool.function.name)));
      if (calls.length === 1) {
        calls.push('create');
        return completion(body.model, { role: 'assistant', tool_calls: [{ index: 0, id: 'create-word',
          type: 'function', function: { name: 'office_create_word',
            arguments: JSON.stringify({ file, title: '法规说明', body: '据第六十四条，保护工作秘密。' }) },
        }] }, 'tool_calls');
      }
      calls.push('final');
      return completion(body.model, { role: 'assistant',
        content: '已保存法规说明。新条文有明确要求[出处1]。[伪造链接](https://unread.example/notice)[出处8]' }, 'stop');
    },
  });
  const events = [];
  for await (const event of harness.run({
    mode: 'task', config, task: { directory }, messages: [{ role: 'user', text: prompt }],
    report() {}, artifact: name => artifacts.push(name), signal: AbortSignal.timeout(17000),
  })) events.push(event);
  assert.deepEqual(calls, ['web', 'create', 'final']);
  assert.deepEqual(artifacts, [file]);
  assert.ok((await fs.stat(path.join(directory, file))).size > 500);
  assert.equal(events[0].evidence.local, false);
  assert.match(events.at(-1).text, /已保存法规说明/);
  assert.match(events.at(-1).text, /gov\.cn\/.*#:~:text=/);
  assert.doesNotMatch(events.at(-1).text, /https:\/\/unread\.example|\[出处8\]/);
});

test('missing verification remains visible and model links cannot become citations', () => {
  const output = attachCitations('引用 [无法复核的网页](https://unread.example/) [出处1]。',
    { answer: '暂缺完整的官方原文。', sources: [] });
  assert.match(output, /暂缺完整的官方原文/);
  assert.doesNotMatch(output, /https:\/\/|\[出处1\]/);
});
