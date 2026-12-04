'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeSidebar, readDesktopSidebar } = require('../src/desktop-sidebar.cjs');
const id = n => '01234567-89ab-4000-8000-' + String(n).padStart(12, '0');
const cloud = 'g-p-' + 'a'.repeat(32);
const another = 'g-p-' + 'b'.repeat(32);
const home = '/Users/test/.codex';
const account = { account: { type: 'chatgpt' }, userId: 'owner', workspaceRouting: { chatgptAccountId: 'workspace' } };
const key = JSON.stringify(['workspace','owner','local']);
const explicit = (projectId) => ({ projectId, projectKind: 'local' });
function fixture() {
  const owner = {
    'settings-workspace-owner-v1': { [key]: {} },
    'chatgpt-sidebar-state-v2': { workspace: { projects: [{ id: cloud, name: '原始云项目名' }, { id: another, name: '只有远端' }] } },
    'chatgpt-sidebar-state-v1': { workspace: { tasks: [{ items: [
      { id: id(20), title: '云端任务', projectId: cloud, isTask: true },
      { id: id(20), title: '重复任务', projectId: cloud, isTask: true },
    ] }] }, otherWorkspace: { tasks: [{ items: [{ id: id(33), title: '不在当前账号', isTask: true }] }] } },
    'unified-sidebar-project-order-v1': ['codex:' + id(1), 'chatgpt:' + another, 'chatgpt:' + cloud],
  };
  const state = {
    'electron-owner-atoms:fixture': owner,
    'local-projects': {
      [id(1)]: { id: id(1), name: '京Me', rootPaths: ['/Users/test/京Me'] },
      [id(2)]: { id: id(2), name: '旧本机同一项目', rootPaths: ['/Users/test/京办'],
        chatGptBacking: { accountId: 'workspace', userId: 'owner', projectId: cloud } },
    },
    'app-server-project-id-by-legacy-project-id-by-host': { ['local:' + home]: { [id(1)]: id(3), [id(2)]: id(4) } },
    'thread-project-assignments': { [id(10)]: explicit(id(1)), [id(11)]: explicit(id(1)) },
    'sidebar-project-thread-orders': { [id(1)]: { threadIds: [id(10), id(11)] } },
    'projectless-thread-ids': [id(13)],
  };
  const projects = [
    { id: id(4), name: '目录不应覆盖项目名', roots: [{ path: '/Users/test/京办' }] },
    { id: id(3), name: '京Me', roots: [{ path: '/Users/test/京Me' }] },
  ];
  const threads = [
    { id: id(11), name: '较新的任务', recencyAt: 10, cwd: '/Users/test/京办' },
    { id: id(10), name: '手动排在前面', recencyAt: 5, cwd: '/Users/test/京办' },
    { id: id(12), name: '目录匹配有项目', recencyAt: 2, cwd: '/Users/test/京办/文档' },
    { id: id(13), name: '明确不归项目', cwd: '/Users/test/京办' },
    { id: id(14), name: '归属未知', projectId: id(99), cwd: '/Users/test/京办' },
    { id: id(15), name: '系统子任务', parentThreadId: id(10) },
    { id: id(16), name: '已归档', archived: true },
    { id: id(17), name: '目录前缀不等于归属', cwd: '/Users/test/京办替代' },
    { id: id(18), name: '同名任务', projectId: id(3) },
    { id: id(19), name: '同名任务', projectId: id(4) },
  ];
  return { state, account, codexHome: home, projects, threads, owner };
}
test('unified ordering resolves API and legacy IDs and folds a cloud-backed local project into its original project', () => {
  const result = normalizeSidebar(fixture());
  assert.deepEqual(result.projects.map(p => [p.id, p.name]), [[id(3), '京Me'], [another, '只有远端'], [cloud, '原始云项目名']]);
  assert.deepEqual(result.projects.map(p => p.desktopProjectOrder), [0,1,2]);
  assert.deepEqual(result.projects[2].folders, ['/Users/test/京办']);
});
test('retains explicit task membership, source order and unambiguous roots; never groups a projectless or unknown assignment', () => {
  const result = normalizeSidebar(fixture());
  const byId = Object.fromEntries(result.tasks.map(t => [t.id,t]));
  assert.equal(byId[id(10)].projectId, id(3));
  assert.equal(byId[id(10)].desktopTaskOrder, 0);
  assert.equal(byId[id(11)].desktopTaskOrder, 1);
  assert.equal(byId[id(12)].projectId, cloud);
  assert.equal(byId[id(13)].projectId, undefined);
  assert.equal(byId[id(14)].projectId, undefined);
  assert.equal(byId[id(17)].projectId, undefined);
  assert.equal(byId[id(15)], undefined);
  assert.equal(byId[id(16)], undefined);
  assert.equal(result.tasks.filter(t => t.title === '同名任务').length, 2);
});
test('deduplicates cached titles by id for current workspace, but a mismatched owner cannot import or link cached cloud resources', () => {
  const f = fixture();
  const linked = normalizeSidebar(f);
  assert.equal(linked.tasks.filter(t => t.id === id(20)).length, 1);
  assert.equal(linked.tasks.find(t => t.id === id(20)).chatgptSidebarTask, true);
  assert.ok(!linked.tasks.some(t => t.id === id(33)));
  f.account = { ...account, userId: 'someone-else' };
  const ns = normalizeSidebar(f);
  assert.ok(ns.projects.every(p => p.id !== cloud && p.id !== another));
  assert.ok(ns.tasks.every(t => !t.chatgptSidebarTask));
  assert.ok(ns.projects.some(p => p.id === id(4)));
});
test('does not guess when distinct project IDs share the most specific working directory', () => {
  const f = fixture();
  f.projects.push({id: id(40), name: '另一项目', roots: [{path: '/Users/test/京办'}]});
  assert.equal(normalizeSidebar(f).tasks.find(t => t.id === id(12)).projectId, undefined);
});
test('desktop RPC follows cursors for projects and active threads and detects repeated cursor', async () => {
  const f = fixture(), methods = [];
  const call = async (method, params) => {
    methods.push([method, params]);
    if (method === 'account/read') return account;
    const source = method === 'project/list' ? f.projects : f.threads;
    return params.cursor ? {data:source.slice(1)} : {data:source.slice(0,1),nextCursor:'next'};
  };
  const result = await readDesktopSidebar(call,async()=>f.state,home);
  assert.equal(result.projects.length,3);
  assert.equal(result.tasks.length,9);
  assert.ok(methods.filter(([m]) => m==='thread/list').every(([,p])=>p.archived===false));
  assert.ok(methods.filter(([m]) => m==='thread/list').every(([,p])=>
    p.useStateDbOnly && p.modelProviders.length === 0 && p.sourceKinds.join(',') === 'cli,vscode,appServer,exec'));
  await assert.rejects(readDesktopSidebar(async m=>m==='account/read'?account:{data:[],nextCursor:'loop'},async()=>f.state,home),/分页无效/u);
});
