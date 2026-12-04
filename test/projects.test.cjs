'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs/promises');
const path = require('node:path');
const { Runtime } = require('../src/runtime.cjs');
const { Migration, catalogEntries, projectEntries } = require('../src/migration.cjs');
const { addFiles } = require('../src/attachments.cjs');

const cloudProject = 'g-p-' + 'a'.repeat(32);
const cloudChat = '01234567-0123-4567-89ab-0123456789ab';

async function fixture(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'zifang-project-test-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const catalog = new Migration(path.join(home, 'migration.json'));
  async function importAll(entries) {
    const draft = catalog.preview(entries);
    await catalog.commit({ draftId: draft.id, ids: draft.entries.map(item => item.id) });
  }
  return { home, catalog, importAll };
}

test('a cloud project stays usable after a title-only refresh and a linked archive import', async t => {
  const { home, catalog, importAll } = await fixture(t);
  const cache = catalogEntries({
    projects: [{ id: cloudProject, name: '来源项目', desktopSidebar: true }],
    tasks: [{ id: cloudChat, title: '原会话标题', chatgptSidebarTask: true, desktopSidebar: true }],
  }, { source: '本机 ChatGPT' });
  await importAll(cache);
  const project = catalog.index().find(item => item.kind === 'project');
  await catalog.changeProject(project.id, { title: '本机项目名称', instructions: '先写结论' });

  const archived = catalogEntries([{ id: cloudChat, title: '归档会话', gizmo_id: cloudProject, current_node: 'user', mapping: {
    user: { parent: null, message: { author: { role: 'user' }, content: { content_type: 'text', parts: ['合成正文'] } } },
  } }]);
  await importAll(projectEntries(archived));
  await importAll(cache);
  const loaded = new Migration(path.join(home, 'migration.json'));
  await loaded.load();
  assert.equal(loaded.index().find(item => item.kind === 'project').title, '本机项目名称');
  assert.equal(loaded.project(project.id).projectOptions.instructions, '先写结论');
  const task = loaded.index().find(item => item.kind === 'task');
  assert.equal(task.projectId, project.id);
  assert.equal(task.messageCount, 1);
  assert.equal(task.chatgptSidebarTask, false);
});

test('project chats use their own instructions and project office files are copied with membership', async t => {
  const { home, catalog } = await fixture(t);
  const project = await catalog.createProject('收购尽调');
  await catalog.changeProject(project.id, { title: '项目甲', instructions: '项目指令：先核对数据来源' });
  const seen = [];
  const runtime = new Runtime({
    file: path.join(home, 'state.json'),
    findProject: id => catalog.project(id),
    preferences: { context: () => ({ instructions: '全局指令' }), state: { preferences: { tools: {} } } },
    fetcher: async (_url, options) => {
      seen.push(JSON.parse(options.body).messages[0].content);
      const frame = value => 'data: ' + JSON.stringify(value) + '\n\n';
      return new Response(frame({ choices: [{ delta: { content: '合成答复' }, finish_reason: 'stop' }] }) + 'data: [DONE]\n\n');
    },
  });
  runtime.saveSettings({ provider: 'custom', model: 'mock-chat', baseUrl: 'https://example.invalid/v1' });
  const chat = runtime.createSession({ mode: 'chat' }, { projectId: project.id }).activeSessionId;
  runtime.sendMessage({ sessionId: chat, text: '汇总采购事宜' });
  await runtime.runs.get(chat).done;
  assert.match(seen[0], /项目指令：先核对数据来源/u);
  assert.doesNotMatch(seen[0], /全局指令/u);
  runtime.moveSessionProject({ id: chat, projectId: null });
  runtime.sendMessage({ sessionId: chat, text: '继续聊天' });
  await runtime.runs.get(chat).done;
  assert.match(seen[1], /全局指令/u);
  assert.doesNotMatch(seen[1], /项目指令/u);
  assert.throws(() => runtime.moveSessionProject({ id: chat, projectId: 'missing' }), /找不到项目/u);

  const material = path.join(home, '案例.txt');
  await fs.writeFile(material, '原始资料');
  const task = await addFiles(runtime, path.join(home, 'task-files'), undefined, [material], { projectId: project.id });
  const session = runtime.session(task.activeSessionId);
  assert.equal(session.projectId, project.id);
  assert.equal(session.mode, 'task');
  assert.equal(await fs.readFile(path.join(session.workspace, '案例.txt'), 'utf8'), '原始资料');
  assert.notEqual(session.workspace, home);
  assert.equal(runtime.executionPreferences(session).personal.instructions, '项目指令：先核对数据来源');
  await assert.rejects(addFiles(runtime, path.join(home, 'task-files'), undefined,
    [path.join(home, 'missing.txt')], { projectId: project.id }));
  assert.equal(runtime.state.sessions.length, 2);
});
