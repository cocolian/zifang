'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const test = require('node:test');
const { runOffice } = require('../src/office-engine.cjs');
const { compactOfficeContext } = require('../src/office/context.cjs');

function exchange(id, result) {
  return [
    { role: 'assistant', tool_calls: [{ id, type: 'function', function: { name: 'office_read_text', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: id, content: JSON.stringify(result) },
  ];
}

test('office compression is pressure-triggered, keeps user requests and tool protocol, and preserves provenance', () => {
  const goal = { role: 'user', content: '只根据原文说明批准数量，不生成成品。' };
  const first = exchange('first', { file: '资料/原文.md', unit: '行', next: 5,
    items: [{ number: 1, locator: '行 1', text: '批准数量为 73。' + '测试'.repeat(6000) }] });
  const last = exchange('last', { file: '最后.md', items: [{ locator: '行 2', text: '近期证据' }] });
  assert.equal(compactOfficeContext([goal, ...last]), null);
  const all = [goal, ...first, ...last];
  const saved = structuredClone(all);
  const compacted = compactOfficeContext(all, 3000, 2600);
  assert.equal(compacted.omitted, 1);
  assert.deepEqual(compacted.messages.slice(1), [goal, ...last]);
  assert.match(compacted.messages[0].content, /资料\/原文\.md.*行 1.*批准数量为 73/s);
  assert.ok(Buffer.byteLength(JSON.stringify(compacted.messages)) < 2600);
  assert.deepEqual(all, saved);
});

function stream(model, number, delta, finish) {
  const frame = (delta, finish_reason) => 'data: ' + JSON.stringify({
    id: 'context-' + number, model, object: 'chat.completion.chunk', created: 1,
    choices: [{ index: 0, delta, finish_reason }],
  }) + '\n\n';
  return new Response(frame(delta, null) + frame({}, finish) + 'data: [DONE]\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  });
}

test('real embedded office task compresses past reads and shares a 60-request cap with planning',
  { timeout: 55000 }, async t => {
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zifang-context-test-')));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    fs.writeFileSync(path.join(directory, '批准.md'), '证据编号 ZXF-73，批准数量 73 台。');
    fs.writeFileSync(path.join(directory, '背景.md'), Array.from({ length: 116 }, (_, i) =>
      '第 ' + i + ' 行工作说明，' + '整理材料。'.repeat(420)).join('\n'));
    const user = '对照批准文件与背景材料，只给阶段结果，不创建文件。';
    const log = [];
    let requests = 0;
    let sawCompressed = false;
    const answer = await runOffice({
      directory, materialCount: 2, signal: new AbortController().signal, report: entry => log.push(entry),
      artifact: () => assert.fail('must not save'), request: {
        url: 'https://fixture.invalid/chat/completions', headers: { authorization: 'Bearer mock-only' },
        body: { model: 'fixture', stream: true, messages: [{ role: 'user', content: user }] },
      },
      async fetcher(url, options) {
        assert.equal(url, 'https://fixture.invalid/chat/completions');
        assert.equal(options.redirect, 'error');
        const body = JSON.parse(options.body);
        assert.ok(body.messages.some(m => m.role === 'user' && m.content === user));
        requests++;
        assert.ok(requests <= 60);
        if (requests === 1) {
          assert.equal(body.tools, undefined);
          return stream(body.model, requests, { content: JSON.stringify({
            inspect: ['读取材料'], deliver: ['书面结论'], verify: ['核对证据'],
          }) }, 'stop');
        }
        if (body.messages.some(m => m.role === 'user' && m.content.startsWith('以下 JSON 是本轮较早工具回执'))) {
          sawCompressed = true;
          assert.ok(Buffer.byteLength(JSON.stringify(body.messages)) < 56000);
        }
        if (requests === 60) {
          assert.equal(body.tools, undefined);
          assert.equal(body.tool_choice, undefined);
          assert.ok(sawCompressed);
          assert.match(body.messages[0].content, /最后一次/);
          // The approval file is retained as a distinct source despite a long
          // run of repeated context from the background document.
          assert.match(JSON.stringify(body.messages), /批准\.md/);
          assert.match(JSON.stringify(body.messages), /ZXF-73/);
          return stream(body.model, requests, { role: 'assistant', content: '阶段结论：批准 73 台（批准.md，行 1），背景材料未全部核实。' }, 'stop');
        }
        assert.ok(body.tools.some(t => t.function.name === 'office_read_text'));
        const args = requests === 2 ? { file: '批准.md', count: 1 } :
          { file: '背景.md', count: 6, start: (requests - 3) % 6 + 1 };
        return stream(body.model, requests, { role: 'assistant', tool_calls: [{
          index: 0, id: 'read-' + requests, type: 'function',
          function: { name: 'office_read_text', arguments: JSON.stringify(args) },
        }] }, 'tool_calls');
      },
    }).catch(error => { throw Error('after ' + requests + ' fixture requests / ' + log.length + ' events: ' + error.message, { cause: error }); });
    assert.equal(requests, 60);
    assert.match(answer, /已达到模型请求上限.*批准 73 台/s);
    assert.equal(log.filter(e => e.startsWith('已压缩')).length, 1);
    assert.equal(fs.readdirSync(directory).length, 2);
  });

test('a failed reserved final request keeps the local progress checkpoint without exceeding budget',
  { timeout: 15000 }, async () => {
    const { runToolSession } = require('../src/tool-session.cjs');
    let requests = 0;
    let executed = 0;
    const result = await runToolSession({
      id: 'office', title: '办公任务', modelId: 'workspace-model', system: '只处理合成文件。',
      inputTypes: ['text'], officeBudget: true, maxCalls: 2, timeout: 10000, timeoutMessage: '超时',
      signal: new AbortController().signal,
      request: { url: 'https://fixture.invalid/chat/completions', headers: {},
        body: { model: 'fixture', stream: true, messages: [{ role: 'user', content: '合成任务' }] } },
      async createTools() { return {
        tools: [{ name: 'office_read_test', description: '只读合成样例', input: { type: 'object', properties: {} },
          async execute() { executed++; return { content: '{"file":"样例.md","unit":"行"}' }; } }],
        budgetFallback() { return '本机状态：样例.md 已读取，尚未保存成品'; },
      }; },
      async fetcher(_url, { body }) {
        const payload = JSON.parse(body);
        if (++requests === 2) {
          assert.equal(payload.tools, undefined);
          return new Response('synthetic failure', { status: 503 });
        }
        assert.equal(requests, 1);
        return stream(payload.model, requests, { role: 'assistant', tool_calls: [{
          index: 0, id: 'synthetic-1', type: 'function',
          function: { name: 'office_read_test', arguments: '{}' },
        }] }, 'tool_calls');
      },
    });
    assert.equal(result, '本机状态：样例.md 已读取，尚未保存成品');
    assert.equal(requests, 2);
    assert.equal(executed, 1);
  });
