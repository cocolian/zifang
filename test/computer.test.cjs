'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Runtime } = require('../src/runtime.cjs');
const { createComputerTool } = require('../src/computer.cjs');

const uri = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAoHBwgHBgoICAgLCgoLDhgQDg0NDh0VFhEYIx8lJCIfIiEmKzcvJik0KSEiMEExNDk7Pj4+JS5ESUM8SDc9Pjv/2wBDAQoLCw4NDhwQEBw7KCIoOzs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozv/wAARCAAYACADASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFgEBAQEAAAAAAAAAAAAAAAAAAAIE/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AhwEMIAAAAAD/2Q==';
const screenshot = { uri, size: { width: 32, height: 24 }, display: 1, width: 320, height: 240, foreground: 2 };

function fresh(t, fetcher) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'zifang-computer-test-'));
  t.after(() => fs.rmSync(directory, { force: true, recursive: true }));
  const runtime = new Runtime({ file: path.join(directory, 'state.json'), fetcher });
  runtime.saveSettings({ model: 'fake-vision', baseUrl: 'https://model.example', apiKey: 'fake-credential' });
  const { id } = runtime.createSession({ mode: 'computer' }).sessions[0];
  return { runtime, id };
}

test('computer turns are admitted with a separate consent and the confirmed model settings', t => {
  const { runtime, id } = fresh(t, () => { throw Error('unexpected model request'); });
  const user = { sessionId: id, text: '查看当前页面' };
  assert.throws(() => runtime.sendMessage(user), /确认本次授权/);
  const settings = runtime.prepareComputer(user);
  runtime.saveSettings({ model: 'another-model' });
  assert.throws(() => runtime.startComputer(user, {}, settings), /授权已失效/);
  assert.equal(runtime.runs.size, 0);
  assert.equal(runtime.session(id).messages.length, 0);
});

test('computer actions require the latest frame and stop immediately on abort', async () => {
  const controller = new AbortController();
  let inputs = 0;
  const desktop = { capture: async () => screenshot, input: async () => { inputs++; } };
  const tool = createComputerTool(desktop, controller.signal, () => {});
  const click = { action: 'click', frame: 1, x: 500, y: 500 };
  assert.match((await tool.execute(click)).content, /获取新的截图/);
  assert.equal(inputs, 0);
  await tool.execute({ action: 'screenshot' });
  assert.match((await tool.execute(click)).content[0].text, /截图 2/);
  assert.match((await tool.execute(click)).content, /获取新的截图/);
  controller.abort();
  await assert.rejects(() => tool.execute({ ...click, frame: 2 }), { name: 'AbortError' });
  assert.equal(inputs, 1);
});

test('real embedded OpenCode passes a screenshot into the model and executes its tool call', { timeout: 20000 }, async t => {
  let requests = 0;
  const expectClick = { action: 'click', x: 412, y: 320, button: 'left', count: 1 };
  const expectType = { action: 'type', text: '测试文字' };
  const operations = [];
  const desktop = {
    capture: async () => screenshot,
    async input(action, frame) {
      assert.equal(frame.foreground, 2);
      operations.push(action);
    },
  };
  const { id, runtime } = fresh(t, async (url, options) => {
    const request = JSON.parse(options.body);
    assert.equal(url, 'https://model.example/chat/completions');
    assert.equal(options.headers.authorization, 'Bearer fake-credential');
    assert.equal(options.redirect, 'error');
    assert.equal(request.model, 'fake-vision');
    assert.deepEqual(request.tools.map(tool => tool.function.name), ['computer']);
    if (requests > 0) {
      assert.ok(request.messages.some(message => message.role === 'user' && Array.isArray(message.content) &&
        message.content.some(part => part.type === 'image_url' && part.image_url.url.startsWith('data:image/jpeg;base64,'))));
    }
    const next = [
      { action: 'screenshot' }, { ...expectClick, frame: 1 }, { ...expectType, frame: 2 },
    ][requests++];
    const delta = next
      ? { role: 'assistant', tool_calls: [{ index: 0, id: 'tool-' + requests, type: 'function',
        function: { name: 'computer', arguments: JSON.stringify(next) } }] }
      : { role: 'assistant', content: '已完成测试输入。' };
    const event = (value, finish_reason) => 'data: ' + JSON.stringify({
      id: 'response-' + requests, object: 'chat.completion.chunk', model: request.model, created: 1,
      choices: [{ index: 0, delta: value, finish_reason }],
    }) + '\n\n';
    return new Response(event(delta, null) + event({}, next ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } });
  });
  const data = { sessionId: id, text: '在空白文稿中输入测试文字' };
  runtime.startComputer(data, desktop, runtime.prepareComputer(data));
  await runtime.runs.get(id).done;
  const session = runtime.session(id);
  assert.equal(session.status, 'completed', JSON.stringify(session.events));
  assert.equal(session.messages.at(-1).text, '已完成测试输入。');
  assert.deepEqual(operations, [expectClick, expectType]);
  assert.equal(requests, 4);
  assert.doesNotMatch(fs.readFileSync(runtime.file, 'utf8'), /data:image|fake-credential/);
});
