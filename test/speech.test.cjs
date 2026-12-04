'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { reorganizeSpeech } = require('../src/speech.cjs');
const { planResearch, runResearch } = require('../src/research.cjs');

const promptHeading = '请改写讲稿，并核对《中华人民共和国保守国家秘密法》2024年版的“工作秘密”是否新增。';
const opening = '各位同事，这一页主要回答两个问题：为什么要加强工作秘密保护，以及如何开展专项防护。';
const legal = '2024年版《中华人民共和国保守国家秘密法》对工作秘密保护提出了规定。';
const context = '试点门户是非涉密办公系统，不能存储、处理和传输国家秘密。日常办公中的内部文件需要保护。';
const foundation = '系统首先要达到网络安全等级保护三级要求，保证主机和数据具备基本防护能力。';
const gap = '还要确定谁可以查看和下载文件，以及是否允许转发和打印。';
const measures = '通过可信身份、文件标识、加密传输和监管联动落实专项保护。';
const close = '试点门户将通过专项测评发现差距，再由项目组补齐防护能力。';
const cue = '首先看左侧。';
const body = [close, foundation, measures, cue, gap, context];

test('speech restructuring orders the whole briefing and keeps project facts', () => {
  const verifiedBasis = '官方核对结果。[原文](https://www.gov.cn/reference)';
  const revised = reorganizeSpeech({ opening, body, term: '工作秘密', verifiedBasis });
  const paragraphs = revised.split('\n\n');
  assert.equal(paragraphs.length, 7);
  assert.match(paragraphs[0], /^各位同事，今天汇报工作秘密/u);
  assert.equal(paragraphs[1], verifiedBasis);
  assert.match(paragraphs[2], /试点门户承担非涉密办公业务.*国家秘密的存储、处理和传输/u);
  assert.match(paragraphs[3], /本项目.*等级保护三级.*主机和数据/u);
  assert.equal(paragraphs[4], gap);
  assert.equal(paragraphs[5], measures);
  assert.match(paragraphs[6], /专项测评.*由项目组补齐/u);
  assert.doesNotMatch(revised, /左侧|这一页|首先要达到/u);
});

test('a substantive opening remains and unclassified content uses the preserving fallback', () => {
  const introduction = '各位同事，试点已覆盖四个大厅，今天汇报下一步工作。';
  const inputs = { opening: introduction, body, term: '工作秘密', verifiedBasis: '核对结果' };
  assert.ok(reorganizeSpeech(inputs).startsWith(introduction));
  assert.equal(reorganizeSpeech({ ...inputs, body: [...body, '本周三上午九点需要再次对齐验收表。'] }), null);
});

const previous = 'https://tjj.beijing.gov.cn/zwgkai/lzyj_31357/fl/202002/t20200216_1637811.html';
const latest = 'https://www.gov.cn/yaowen/liebiao/202402/content_6934648.htm';

function statuteHtml(term, date) {
  return '<html><head><title>中华人民共和国保守国家秘密法</title></head><body><article>' +
    '<p>第一条　为了规范保密工作的职责、程序和要求，保障各项业务能够依法开展，制定本法。有关部门依照本法履行职责。</p>' +
    '<p>第二条　' + term + '。各机关应按职责落实工作流程并对依法处理的事项做好必要保护。</p>' +
    '<p>第三条　本法自' + date + '起施行。</p></article></body></html>';
}

test('verified legal facts and links stay with a speech, including when the original order is preserved', async () => {
  const note = '本周三上午九点需要再次对齐验收表。';
  const prompt = [promptHeading, opening, cue, legal, note, context, foundation, gap, measures, close].join('\n\n');
  const plan = planResearch(prompt);
  const pages = new Map([
    [previous, statuteHtml('机关应依法保守国家秘密', '2010年10月1日')],
    [latest, statuteHtml('对不属于国家秘密但泄露后会造成一定不利影响的事项，按工作秘密管理办法采取必要的保护措施',
      '2024年5月1日')],
  ]);
  const result = await runResearch({ plan, prompt, signal: AbortSignal.timeout(3000), async reader(url) {
    if (!pages.has(url)) throw Error('fixture is unavailable');
    return { url, html: pages.get(url), fetchedAt: '2026-11-21T00:00:00.000Z' };
  } });
  assert.equal(result.comparison.verified, true);
  assert.equal(result.comparison.added, true);
  assert.ok(result.answer.startsWith('## 讲稿修订'));
  const [draft, conclusion] = result.answer.split('\n\n## 法规核对\n\n');
  assert.ok(draft.includes(note));
  assert.ok(draft.indexOf('2024年5月1日') < draft.indexOf(note));
  assert.match(draft, /按工作秘密管理办法采取必要的保护措施/u);
  assert.ok(draft.includes(previous) && draft.includes(latest + '#:~:text='));
  assert.match(conclusion, /全文未见“工作秘密”/u);
  assert.doesNotMatch(result.answer, /左侧|第七十三条/u);
});
