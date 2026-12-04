'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Replay } = require('../src/replay.cjs');
const { Harness } = require('../src/harness.cjs');
const { stageReplayFiles } = require('../src/attachments.cjs');

function exportedConversation(title, messages, id = 'test-archive') {
  let parent = 'root';
  const mapping = { root: { parent: null, message: null } };
  for (const [index, [role, text, metadata = {}, extra = {}]] of messages.entries()) {
    const node = 'm' + index;
    mapping[node] = { parent, message: { author: { role }, recipient: 'all',
      metadata, content: { content_type: 'text', parts: [text] }, ...extra } };
    parent = node;
  }
  return { title, id, current_node: parent, mapping };
}

async function withFile(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'zifang-replay-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return async (name, value) => {
    const file = path.join(directory, name);
    await fs.writeFile(file, JSON.stringify(value));
    return file;
  };
}

const pick = { threadId: 'chat-1', round: 1 };
const config = { model: 'mock-replay', baseUrl: 'https://model.example/v1' };

test('only the active ChatGPT branch and the user-ending prefix reach the model', async t => {
  const put = await withFile(t);
  const archive = exportedConversation('项目讨论', [
    ['system', 'hidden-system'],
    ['user', '原问题'],
    ['assistant', '可见前答复'],
    ['user', '本轮问题'],
    ['assistant', '隐藏推理', {}, { channel: 'analysis' }],
    ['assistant', '原始目标答复'],
    ['user', '后续问题'],
    ['assistant', '后续回答'],
  ]);
  archive.mapping.abandoned = { parent: 'm3', message: {
    author: { role: 'assistant' }, content: { content_type: 'text', parts: ['未选分支'] },
  } };
  const file = await put('conversations-001.json', [archive, { nonsense: 1 }]);
  const replay = new Replay();
  const index = await replay.import([file]);
  assert.equal(index.imported, 1);
  assert.equal(index.skipped, 1);
  assert.equal(replay.index({ query: '不存在' }).total, 0);
  const payloads = [];
  const flags = [];
  const harness = new Harness({ fetcher: async (_, options) => {
    payloads.push(JSON.parse(options.body));
    return new Response('data: {"choices":[{"delta":{"content":"子房本轮答复"}}]}\n\n' +
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n', { headers: { 'content-type': 'text/event-stream' } });
  } });
  const output = await replay.run(pick, { harness, config, appVersion: '0.1.6', setRunning: flag => flags.push(flag) });
  assert.deepEqual(flags, [true, false]);
  assert.equal(output.reference, '原始目标答复');
  assert.deepEqual(payloads[0].messages.slice(1), [
    { role: 'user', content: '原问题' }, { role: 'assistant', content: '可见前答复' }, { role: 'user', content: '本轮问题' },
  ]);
  assert.equal(payloads[0].tools, undefined);
  assert.equal(output.runs[0].answer, '子房本轮答复');
  const report = replay.report(pick, '核对来源');
  const rerun = new Replay();
  await rerun.import([await put('replay.json', report)]);
  assert.equal(rerun.preview(pick).notes, '核对来源');
  assert.deepEqual(rerun.preview(pick).runs, report.runs);
  report.input.at(-1).text = '改过的题';
  await assert.rejects(rerun.import([await put('changed.json', report)]), /输入已改变/);
  assert.equal(rerun.preview(pick).question, '本轮问题');
});

test('attachment and tool dependencies are visible and cannot trigger replay', async t => {
  const put = await withFile(t);
  const archive = exportedConversation('文件工作', [
    ['user', '一条文字问题'], ['assistant', '前答复'],
    ['user', '查看这份表', { attachments: [{ id: 'file' }] }],
    ['tool', '工具读表的输出'], ['assistant', '有附件的回复'],
    ['user', '然后总结'], ['assistant', '读取了表格'],
  ]);
  const replay = new Replay();
  await replay.import([await put('conversations.json', [archive])]);
  assert.equal(replay.thread(pick).rounds[0].issue, '');
  assert.match(replay.preview(pick).issue, /附件/);
  assert.match(replay.preview({ ...pick, round: 2 }).issue, /附件/);
  assert.deepEqual(replay.preview(pick).input, []);
  assert.throws(() => replay.run(pick, { harness: {}, config }), /附件/);
});

test('office replay uses selected copies and saves a paired report beside the real artifact', { timeout: 20000 }, async t => {
  const put = await withFile(t);
  const archive = await put('conversations.json', [exportedConversation('合成会议', [
    ['user', '历史第一轮政策'], ['assistant', '保留历史政策'],
    ['user', '历史第二轮'], ['assistant', '确认'],
    ['user', '历史第三轮'], ['assistant', '确认'],
    ['user', '历史第四轮'], ['assistant', '确认'],
    ['user', '从会议原文生成 Word 纪要', { attachments: [{ id: 'original' }] }], ['assistant', '原成品对照'],
  ])]);
  const directory = path.dirname(archive);
  const original = path.join(directory, '会议原文.txt');
  await fs.writeFile(original, '试点定于周四。');
  const task = await stageReplayFiles(path.join(directory, 'replay-runs'), [original]);
  const replay = new Replay();
  t.signal.addEventListener('abort', () => { replay.stop()?.catch(() => {}); }, { once: true });
  await replay.import([archive]);
  const selection = { threadId: 'chat-1', round: 4 };
  assert.match(replay.preview(selection).issue, /附件/);
  assert.equal(replay.preview(selection).officeIssue, '');

  const actions = [
    ['office_read_text', { file: '会议原文.txt' }],
    ['office_create_word', { file: '纪要.docx', title: '试点纪要', body: '试点定于周四，见会议原文.txt 第 1 行。' }],
  ];
  let requests = 0;
  const harness = new Harness({ async fetcher(_, options) {
    const request = JSON.parse(options.body);
    assert.ok(request.tools.some(tool => tool.function.name === 'office_create_word'));
    assert.doesNotMatch(options.body, /原成品对照|exec_command/);
    if (requests === 0) {
      assert.deepEqual(request.messages.slice(1), replay.preview(selection).officeInput.map(({ role, text }) =>
        ({ role, content: text })));
    }
    if (requests === 1) assert.match(request.messages.at(-1).content, /试点定于周四/);
    const action = actions[requests++];
    const delta = action ? { role: 'assistant', tool_calls: [{ index: 0, id: 'office-' + requests, type: 'function',
      function: { name: action[0], arguments: JSON.stringify(action[1]) } }] } : { role: 'assistant', content: '已生成纪要。' };
    const event = (delta, finish_reason) => 'data: ' + JSON.stringify({
      id: 'office-replay-' + requests, object: 'chat.completion.chunk', model: request.model, created: 1,
      choices: [{ index: 0, delta, finish_reason }],
    }) + '\n\n';
    return new Response(event(delta, null) + event({}, action ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } });
  } });
  const result = await replay.run(selection, { harness, config, task, appVersion: '0.1.7' });
  assert.equal(result.reference, '原成品对照');
  assert.equal(requests, 3);
  assert.equal(result.runs[0].mode, 'task');
  assert.deepEqual(result.runs[0].artifacts, ['纪要.docx']);
  assert.deepEqual(result.revealableRuns, [true]);
  assert.equal(await fs.readFile(original, 'utf8'), '试点定于周四。');
  await assert.rejects(fs.stat(path.join(directory, '纪要.docx')), { code: 'ENOENT' });
  const file = replay.officeLocation(selection, 0);
  const report = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.deepEqual(report.runs[0].files, task.files);
  assert.match(report.runs[0].files[0].sha256, /^[a-f\d]{64}$/);
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  const docx = await fs.readFile(path.join(task.directory, report.runs[0].artifacts[0]));
  assert.equal(docx.subarray(0, 2).toString(), 'PK');
  const imported = new Replay();
  await imported.import([file]);
  assert.deepEqual(imported.preview(selection).runs, report.runs);
  assert.match(imported.preview(selection).issue, /附件/);
  assert.equal(imported.preview(selection).officeIssue, '');
  assert.match(imported.report(selection).contextIssue, /附件/);
  assert.equal(imported.officeLocation(selection, 0), undefined);
});

test('imports the Codex thread/read response and stops an in-flight request', async t => {
  const put = await withFile(t);
  const replay = new Replay();
  await replay.import([await put('codex.json', { result: { thread: { name: 'Codex 样例', turns: [
    { status: 'completed', items: [{ type: 'userMessage', content: [{ type: 'text', text: '用户的问题' }] },
      { type: 'reasoning', text: '不可见' }, { type: 'agentMessage', phase: 'commentary', text: '进度' },
      { type: 'agentMessage', phase: 'final_answer', text: 'Codex 对照答复' }] },
  ] } } })]);
  const selected = { ...pick, round: 0 };
  assert.equal(replay.index().entries[0].source, 'codex');
  assert.equal(replay.preview(selected).reference, 'Codex 对照答复');
  const harness = new Harness({ fetcher: (_, { signal }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }) });
  const result = replay.run(selected, { harness, config });
  assert.ok(replay.active);
  replay.stop();
  await assert.rejects(result, /回放已停止/);
  assert.equal(replay.active, null);
  assert.deepEqual(replay.preview(selected).runs, []);
});

test('the in-app batch writes each eligible pair and keeps targets out of the model requests', async t => {
  const os = require('node:os');
  const { ReplayBatch } = require('../src/replay-batch.cjs');
  const put = await withFile(t);
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'zifang-batch-test-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const replay = new Replay();
  await replay.import([await put('conversations.json', [
    exportedConversation('合成', [['user', '问候'], ['assistant', '原答复一'], ['user', '请简化'], ['assistant', '原答复二']]),
    exportedConversation('补材料', [
      ['user', '帮我读这个文件', { attachments: [{ id: 'example' }] }], ['assistant', '原始文件结果'],
    ], 'file'),
    exportedConversation('凭据标记测试', [
      ['user', '虚构凭据 sk-' + 'A'.repeat(25)], ['assistant', '示例应退出批量'],
    ], 'key'),
  ])]);
  const batch = new ReplayBatch();
  assert.deepEqual(batch.plan(replay), { conversations: 3, rounds: 4, eligible: 2, blocked: 1, redaction: 1 });
  const inputs = [];
  const flags = [];
  const harness = new Harness({ fetcher: async (_, options) => {
    inputs.push(JSON.parse(options.body).messages.slice(1).map(item => item.content));
    return new Response('data: {"choices":[{"delta":{"content":"子房结果"},"finish_reason":"stop"}]}\n\n',
      { headers: { 'content-type': 'text/event-stream' } });
  } });
  const report = await batch.run(replay, { directory: folder, harness, config, appVersion: '0.1.7',
    update() {}, setRunning(value) { flags.push(value); },
  });
  assert.equal(report.phase, 'finished');
  assert.equal(report.completed, 2);
  assert.deepEqual(flags, [true, false]);
  assert.deepEqual(inputs, [['问候'], ['问候', '原答复一', '请简化']]);
  const lines = (await fs.readFile(report.file, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(lines[0].kind, 'start');
  assert.equal(lines.at(-1).kind, 'end');
  for (const line of lines.filter(line => line.kind === 'case')) {
    assert.equal(line.run.answer, '子房结果');
    assert.equal(line.run.appVersion, '0.1.7');
    assert.equal(line.input.some(message => message.text === line.reference), false);
  }
  assert.equal((await fs.stat(report.file)).mode & 0o777, 0o600);
});
