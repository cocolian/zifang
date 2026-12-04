'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Runtime } = require('../src/runtime.cjs');
const { addFiles, detachFile } = require('../src/attachments.cjs');

async function fixture(t) {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'zifang-workspace-ui-')));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const runtime = new Runtime({ file: path.join(directory, 'state.json') });
  return { directory, runtime };
}

test('session name, pin, and archive persist and archived sessions cannot execute', async t => {
  const { runtime } = await fixture(t);
  const oldId = runtime.createSession({ mode: 'chat' }).activeSessionId;
  const currentId = runtime.createSession({ mode: 'chat' }).activeSessionId;
  const next = runtime.updateSession({ id: currentId, title: '  客户回访  ', pinned: true, archived: true });
  assert.equal(next.activeSessionId, oldId);
  const restored = new Runtime({ file: runtime.file });
  const session = restored.session(currentId);
  assert.equal(session.title, '客户回访');
  assert.equal(session.pinned, true);
  assert.equal(session.archived, true);
  assert.throws(() => restored.sendMessage({ sessionId: currentId, text: '继续' }), /恢复/);
  restored.updateSession({ id: currentId, archived: false });
  assert.equal(restored.selectSession({ id: currentId }).activeSessionId, currentId);
  assert.equal(restored.deleteSession({ id: currentId }).activeSessionId, oldId);
});

test('attachments are local copies and partial additions roll back without touching existing material', async t => {
  const { directory, runtime } = await fixture(t);
  const storage = path.join(directory, 'attachments');
  const source = path.join(directory, 'materials');
  await fs.mkdir(source);
  const brief = path.join(source, '纪要.txt');
  const budget = path.join(source, '项目.csv');
  await fs.writeFile(brief, '原始会议记录');
  await fs.writeFile(budget, '事项,预算');
  const state = await addFiles(runtime, storage, undefined, [brief]);
  const id = state.activeSessionId;
  const saved = runtime.session(id);
  assert.equal(saved.mode, 'task');
  assert.equal(saved.workspaceKind, 'attachments');
  assert.deepEqual(saved.attachments, ['纪要.txt']);
  assert.equal(await fs.readFile(path.join(saved.workspace, '纪要.txt'), 'utf8'), '原始会议记录');

  await assert.rejects(addFiles(runtime, storage, id, [budget, brief]), /已有同名文件/);
  assert.deepEqual(runtime.session(id).attachments, ['纪要.txt']);
  assert.deepEqual(await fs.readdir(saved.workspace), ['纪要.txt']);
  await detachFile(runtime, storage, id, '纪要.txt');
  assert.deepEqual(runtime.session(id).attachments, []);
  assert.deepEqual(await fs.readdir(saved.workspace), []);
  assert.equal(await fs.readFile(brief, 'utf8'), '原始会议记录');
});
