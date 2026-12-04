'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { Migration, catalogEntries } = require('../src/migration.cjs');
const { readChatgptDesktop, snapshotChatgptDesktop } = require('../src/chatgpt-import.cjs');

const workspace = 'workspace-fixture';
const user = 'user-fixture';
const cloudProjectId = 'g-p-' + 'a'.repeat(32);
const taskId = '01234567-0123-4321-8123-0123456789ab';
const account = { account: { type: 'chatgpt', email: 'private@example.invalid' }, userId: user,
  workspaceRouting: { chatgptAccountId: workspace } };

function sidebarOwner(workspaceId, userId, projects) {
  return { 'settings-workspace-owner-v1': { [JSON.stringify([workspaceId, userId, 'local'])]: {} },
    'chatgpt-sidebar-state-v2': { [workspaceId]: { projects } } };
}

test('ChatGPT direct preview reads all returned projects and installed apps using only allowlisted metadata', async t => {
  const calls = [];
  async function call(method, params) {
    calls.push([method, params]);
    if (method === 'account/read') return account;
    if (method === 'project/list') return params.cursor ? {
      data: [{ id: 'local-b', name: 'Second local project', roots: [{ path: '/tmp/remaining' }] }], nextCursor: null,
    } : {
      data: [{ id: 'local-a', name: 'Local project', roots: [{ path: '/tmp/materials' }, { path: 'relative' },
        { path: '/tmp/secondary' }, { path: '/tmp/materials' }], metadata: { secret: 'not-for-migration' } }],
      nextCursor: 'page-two',
    };
    if (method === 'app/installed') return { apps: [
      { id: 'box', runtimeName: 'Box', enabled: true, callable: true, accountToken: 'not-for-migration' },
      { id: 'calendar-a', runtimeName: 'Calendar', enabled: false, callable: false },
      { id: 'calendar-b', runtimeName: 'Calendar', enabled: true, callable: false },
    ] };
    if (method === 'plugin/installed') return { marketplaces: [{ plugins: [
      { id: 'docs@tools', name: 'docs', installed: true, enabled: true, interface: { displayName: 'Documents', shortDescription: 'Create documents' },
        source: { path: '/tmp/not-for-migration' } },
      { id: 'suggested@tools', name: 'Suggested', installed: false },
    ] }] };
    assert.fail('Unexpected RPC method');
  }
  const { entries, notices } = await snapshotChatgptDesktop(call, async () => ({
    'electron-owner-atoms:current': sidebarOwner(workspace, user,
      [{ id: cloudProjectId, name: 'Cloud project', instructions: 'not-for-migration' }]),
    'electron-owner-atoms:other': sidebarOwner(workspace, 'another-user',
      [{ id: 'g-p-' + 'b'.repeat(32), name: 'Other workspace member' }]),
  }));
  assert.equal(notices.length, 1);
  assert.match(notices[0], /当前侧栏未缓存任务/u);
  assert.equal(entries.length, 7);
  assert.deepEqual(calls.filter(([method]) => method === 'project/list').map(([, params]) => params.cursor), [null, 'page-two']);
  assert.match(JSON.stringify(calls), /"refreshToken":false/u);
  const project = entries.find(item => item.title === 'Cloud project');
  assert.equal(project.chatgptProjectId, cloudProjectId);
  assert.equal(project.cwd, '');
  assert.equal(project.id, catalogEntries({ projects: [{ id: cloudProjectId, name: 'Original name' }] })[0].id);
  assert.deepEqual(entries.find(item => item.title === 'Local project').folders, ['/tmp/materials', '/tmp/secondary']);
  const apps = entries.filter(item => item.extensionType === 'app');
  assert.equal(apps.length, 3);
  assert.equal(new Set(apps.map(item => item.id)).size, 3);
  assert.ok(apps.some(item => item.sourceDisabled));
  assert.ok(apps.find(item => item.title === 'Box').sourceCallable);
  assert.ok(entries.some(item => item.extensionType === 'plugin' && item.title === 'Documents'));
  assert.doesNotMatch(JSON.stringify(entries), /not-for-migration|private@example|workspace-fixture|Other workspace member|Suggested/u);

  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'zifang-chatgpt-test-'));
  t.after(() => fs.rm(directory, { force: true, recursive: true }));
  const migration = new Migration(path.join(directory, 'migration.json'));
  const first = migration.preview(entries);
  assert.deepEqual(migration.index(), []);
  await migration.commit({ draftId: first.id, ids: [project.id, apps[0].id] });
  const second = migration.preview(entries);
  await migration.commit({ draftId: second.id, ids: [project.id, apps[0].id] });
  const loaded = new Migration(migration.file);
  await loaded.load();
  assert.equal(loaded.index().length, 2);
  assert.equal(loaded.dashboard().history[0].source, '本机 ChatGPT');
  assert.deepEqual(loaded.dashboard().sources, []);
});

test('ChatGPT direct import deduplicates scoped task titles, pairs them with projects, and upgrades them from export', async t => {
  const sidebarTask = { id: taskId, title: '合成办公任务', isTask: true, projectId: cloudProjectId,
    messages: [{ text: 'must-not-copy' }], credentials: 'must-not-copy' };
  const owner = sidebarOwner(workspace, user, [{ id: cloudProjectId, name: '合成项目' }]);
  owner['chatgpt-sidebar-state-v1'] = {
    [workspace]: { tasks: [{ items: [sidebarTask,
      { ...sidebarTask, id: '01234567-0123-4321-8123-111111111111', isTask: false },
      { ...sidebarTask, id: 'bad/url' }] }], flatTasks: [{ items: [sidebarTask] }] },
    'different-workspace': { tasks: [{ items: [{ ...sidebarTask, id: '01234567-0123-4321-8123-222222222222', title: 'wrong-workspace' }] }] },
  };
  const { entries, notices } = await snapshotChatgptDesktop(async method => {
    if (method === 'account/read') return account;
    if (method === 'project/list') return { data: [] };
    if (method === 'app/installed') return { apps: [] };
    if (method === 'plugin/installed') return { marketplaces: [] };
    assert.fail('Unexpected RPC method');
  }, async () => ({ 'electron-owner-atoms:current': owner }));
  assert.match(notices[0], /完整会话/u);
  assert.equal(entries.length, 2);
  const task = entries.find(e => e.kind === 'task');
  assert.equal(task.projectId, entries.find(e => e.kind === 'project').id);
  assert.equal(task.chatgptConversationId, taskId);
  assert.equal(task.chatgptSidebarTask, true);
  assert.deepEqual(task.messages, []);
  assert.doesNotMatch(JSON.stringify(entries), /must-not-copy|wrong-workspace/u);

  const exported = catalogEntries([{ id: taskId, title: sidebarTask.title, current_node: 'u', mapping: {
    u: { parent: null, message: { author: { role: 'user' }, content: { content_type: 'text', parts: ['合成正文'] } } },
  } }]).find(e => e.kind === 'task');
  assert.equal(exported.id, task.id);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zifang-chatgpt-upgrade-'));
  t.after(() => fs.rm(dir, { force: true, recursive: true }));
  const migration = new Migration(path.join(dir, 'migration.json'));
  for (const batch of [entries, [exported], entries]) {
    const draft = migration.preview(batch);
    await migration.commit({ draftId: draft.id, ids: draft.entries.map(item => item.id) });
  }
  const loaded = new Migration(migration.file);
  await loaded.load();
  assert.equal(loaded.index().length, 2);
  assert.equal(loaded.item(task.id).messages[0].text, '合成正文');
  assert.equal(loaded.item(task.id).projectId, task.projectId);
  assert.notEqual(loaded.item(task.id).chatgptSidebarTask, true);
});

test('missing or ambiguous ChatGPT scope leaves local app imports available', async () => {
  let accountResult = { account: { type: 'apiKey' } };
  const query = async method => {
    if (method === 'account/read') return accountResult;
    if (method === 'project/list') throw Error('Unavailable project method');
    if (method === 'app/installed') return { apps: [{ id: 'app', runtimeName: 'An app', enabled: true }] };
    if (method === 'plugin/installed') return { marketplaces: [] };
    assert.fail('Unexpected RPC method');
  };
  const noScope = await snapshotChatgptDesktop(query, async () => assert.fail('Unexpected cache read'));
  assert.equal(noScope.notices.length, 2);
  assert.deepEqual(noScope.entries.map(item => item.title), ['An app']);

  accountResult = account;
  const wrongOwner = await snapshotChatgptDesktop(query, async () => ({
    'electron-owner-atoms:other': sidebarOwner(workspace, 'someone-else', [{ id: cloudProjectId, name: 'Private project' }]),
  }));
  assert.deepEqual(wrongOwner.entries.map(item => item.title), ['An app']);
  const scoped = sidebarOwner(workspace, user, [{ id: cloudProjectId, name: 'Private project' }]);
  const ambiguous = await snapshotChatgptDesktop(query, async () => ({
    'electron-owner-atoms:old': scoped, 'electron-owner-atoms:new': scoped,
  }));
  assert.equal(ambiguous.notices.length, 2);
  assert.deepEqual(ambiguous.entries.map(item => item.title), ['An app']);

  scoped['settings-workspace-owner-v1'][JSON.stringify([workspace, 'someone-else', 'local'])] = {};
  const shared = await snapshotChatgptDesktop(query, async () => ({ 'electron-owner-atoms:current': scoped }));
  assert.equal(shared.notices.length, 2);
  assert.deepEqual(shared.entries.map(item => item.title), ['An app']);
});

test('a failing task-index page preserves independently readable local and cloud projects', async () => {
  const { entries, notices } = await readChatgptDesktop(async method => {
    if (method === 'account/read') return account;
    if (method === 'project/list') return { data: [{ id: taskId, name: 'Local project' }] };
    if (method === 'thread/list') throw Error('Task paging unavailable');
    if (method === 'app/installed') return { apps: [] };
    if (method === 'plugin/installed') return { marketplaces: [] };
    assert.fail('Unexpected RPC method');
  }, async () => ({ 'electron-owner-atoms:current': sidebarOwner(workspace, user,
    [{ id: cloudProjectId, name: 'Cloud project' }]) }), '/Users/test/.codex');
  assert.deepEqual(entries.map(item => item.title), ['Local project', 'Cloud project']);
  assert.ok(notices.some(note => note.includes('已保留独立读取到的项目')));
});
