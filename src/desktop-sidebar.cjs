'use strict';

const path = require('node:path');
const rows = value => Array.isArray(value) ? value : [];
const object = value => value && typeof value === 'object' && !Array.isArray(value) ? value : {};
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(value);
const cloudId = value => typeof value === 'string' && /^g-p-[a-f0-9]{32}$/iu.test(value);
const dated = value => typeof value === 'number' ? (value < 1e11 ? value * 1000 : value) :
  typeof value === 'string' ? Date.parse(value) : 0;
const text = value => typeof value === 'string' && value.trim() ? value.trim() : '';
const oneOf = (map, keys) => keys.map(key => map.get(key)).find(Boolean);

function sidebarOwner(state, account) {
  const workspace = account?.workspaceRouting?.chatgptAccountId;
  const user = account?.userId;
  if (account?.account?.type !== 'chatgpt' || typeof workspace !== 'string' || !workspace ||
      typeof user !== 'string' || !user) return null;
  const key = JSON.stringify([workspace, user, 'local']);
  const prefix = '[' + JSON.stringify(workspace) + ',';
  const matches = Object.entries(object(state)).filter(([name, value]) => name.startsWith('electron-owner-atoms:') &&
    Object.hasOwn(object(value?.['settings-workspace-owner-v1']), key));
  if (matches.length !== 1) return null;
  const owner = matches[0][1];
  if (Object.keys(owner['settings-workspace-owner-v1']).some(other => other !== key &&
      other.startsWith(prefix) && other.endsWith(',"local"]'))) return null;
  return { owner, workspace, user };
}

async function paged(call, method, params, max, take) {
  const ids = new Set();
  const output = [];
  let cursor = null;
  for (let page = 0; page < 50; page++) {
    const response = await call(method, { ...params, cursor, limit: 100 });
    if (!Array.isArray(response?.data)) throw Error('来源未返回有效的项目或任务列表');
    for (const row of response.data) if (take(row)) output.push(row);
    cursor = response.nextCursor;
    if (output.length > max || (cursor && output.length === max)) {
      throw Error('来源列表超出安全导入范围，未用不完整结果覆盖侧栏');
    }
    if (!cursor) return output;
    if (typeof cursor !== 'string' || ids.has(cursor)) throw Error('来源列表分页无效');
    ids.add(cursor);
  }
  throw Error('来源分页超过上限，未使用不完整的结果');
}

function normalizeSidebar({ state, account, codexHome, projects, threads }) {
  const local = object(state?.['local-projects']);
  const mapping = object(state?.['app-server-project-id-by-legacy-project-id-by-host']?.['local:' + codexHome]);
  const scope = sidebarOwner(state, account);
  const current = scope?.owner?.['chatgpt-sidebar-state-v2']?.[scope.workspace];
  const legacy = scope?.owner?.['chatgpt-sidebar-state-v1']?.[scope.workspace];
  const cache = rows(current?.projects ?? legacy?.projects);
  const aliases = new Map();
  const items = new Map();
  const keys = new Map();
  const rootMap = new Map();
  const canonical = id => aliases.get(id);
  const aliasesFor = id => keys.get(id) || new Set([id]);
  const bind = (id, key) => {
    if (!key) return;
    aliases.set(key, id);
    if (!keys.has(id)) keys.set(id, new Set());
    keys.get(id).add(key);
  };
  for (const hit of cache.filter(p => cloudId(p?.id) && text(p.name))) {
    items.set(hit.id, { id: hit.id, name: hit.name, desktopSidebar: true });
    bind(hit.id, hit.id);
  }
  const legacyByApi = new Map(Object.values(local).filter(p => uuid(p?.id) && uuid(mapping[p.id])).map(p => [mapping[p.id], p]));
  for (const project of projects) {
    if (!uuid(project?.id) || !text(project.name)) continue;
    const prior = legacyByApi.get(project.id) || local[project.id];
    const backing = prior?.chatGptBacking;
    const linked = scope && backing?.accountId === scope.workspace && backing?.userId === scope.user &&
      cloudId(backing?.projectId) ? backing.projectId : '';
    const id = linked || project.id;
    const rootPaths = [...new Set([...rows(project.roots).map(root => root?.path), ...rows(prior?.rootPaths)]
      .filter(value => typeof value === 'string' && path.isAbsolute(value) && value !== path.sep).map(value => path.resolve(value)))];
    items.set(id, { id, name: items.get(id)?.name || project.name, folders: rootPaths, desktopSidebar: true });
    for (const alias of [id, project.id, uuid(prior?.id) ? prior.id : null]) bind(id, alias);
    for (const folder of rootPaths) {
      if (!rootMap.has(folder)) rootMap.set(folder, new Set());
      rootMap.get(folder).add(id);
    }
  }
  const projectOrder = [...new Set([...rows(scope?.owner?.['unified-sidebar-project-order-v1'])
    .map(key => typeof key === 'string' ? key.replace(/^(?:codex|chatgpt):/u, '') : ''), ...rows(state?.['project-order'])]
    .map(canonical).filter(Boolean))];
  const ordered = [...projectOrder, ...[...items.keys()].filter(id => !projectOrder.includes(id))];
  const projectless = new Set(rows(state?.['projectless-thread-ids']));
  const assignments = object(state?.['thread-project-assignments']);
  const hosts = object(state?.['thread-project-membership-host-ids']);
  const taskOrders = object(state?.['sidebar-project-thread-orders']);
  const ranks = new Map(ordered.map(id => {
    const list = oneOf(new Map(Object.entries(taskOrders)), [id, ...aliasesFor(id)].flatMap(key => [key, 'codex:' + key, 'chatgpt:' + key]));
    return [id, new Map(rows(list?.threadIds).map((thread, i) => [thread, i]))];
  }));
  function rootProject(cwd) {
    if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return '';
    const candidate = path.resolve(cwd);
    const below = [...rootMap.keys()].filter(root => candidate === root || candidate.startsWith(root + path.sep))
      .sort((a, b) => b.length - a.length);
    const ids = rootMap.get(below[0]);
    return ids?.size === 1 ? [...ids][0] : '';
  }
  const tasks = new Map();
  // Cloud cache is optional: never guess cloud membership from names or take stale records from another workspace.
  const cacheFields = ['flatTasks', 'tasks', 'flatConversations', 'conversations', 'pinnedConversations'];
  for (const field of cacheFields) for (const page of rows(current?.[field] ?? legacy?.[field])) {
    for (const item of Array.isArray(page?.items) ? page.items : [page]) {
      const id = item?.id;
      const projectId = canonical(item?.projectId);
      if (!uuid(id) || !text(item.title) || tasks.has(id) || (!item.isTask && !projectId)) continue;
      tasks.set(id, { id, title: item.title, projectId, recency: dated(item.updatedAt),
        chatgptSidebarTask: true, desktopSidebar: true });
    }
  }
  for (const thread of threads) {
    if (!uuid(thread?.id) || thread.ephemeral || thread.archived || thread.parentThreadId ||
        thread.attachedToThreadId || thread.agentRole || !text(thread.name || thread.title || thread.preview)) continue;
    const assignment = assignments[thread.id];
    const owned = !hosts[thread.id] || hosts[thread.id] === 'local';
    const explicit = owned && assignment?.projectKind === 'local' ? assignment.projectId : '';
    const cloudTask = tasks.get(thread.id);
    const projectId = projectless.has(thread.id) ? undefined :
      (explicit || thread.projectId) ? (canonical(explicit) || canonical(thread.projectId)) :
        (cloudTask?.projectId || rootProject(thread.cwd) || undefined);
    tasks.set(thread.id, { id: thread.id, title: thread.name || thread.title || thread.preview,
      preview: text(thread.preview), cwd: thread.cwd, projectId, desktopSidebar: true,
      recency: dated(thread.recencyAt || thread.updatedAt || thread.createdAt) });
  }
  const bucket = task => task.projectId || '';
  const rank = task => ranks.get(bucket(task))?.get(task.id) ?? Infinity;
  const sorted = [...tasks.values()].sort((a, b) => (rank(a) - rank(b)) ||
    ((b.recency || 0) - (a.recency || 0)) || a.id.localeCompare(b.id));
  const counts = new Map();
  return {
    projects: ordered.map((id, desktopProjectOrder) => ({ ...items.get(id), desktopProjectOrder })),
    tasks: sorted.map(item => {
      const key = bucket(item);
      const desktopTaskOrder = counts.get(key) || 0;
      counts.set(key, desktopTaskOrder + 1);
      return { ...item, desktopTaskOrder };
    }),
    hasCloudTaskCache: cacheFields.some(field => Array.isArray(current?.[field] ?? legacy?.[field])),
  };
}

async function readDesktopSidebar(call, readState, codexHome) {
  const [projects, threads, account, state] = await Promise.all([
    paged(call, 'project/list', {}, 500, p => uuid(p?.id)),
    paged(call, 'thread/list', { archived: false, useStateDbOnly: true, modelProviders: [], sourceKinds: ['cli', 'vscode', 'appServer', 'exec'] }, 3000, t => uuid(t?.id)),
    call('account/read', { refreshToken: false }).catch(() => null),
    readState().catch(() => ({})),
  ]);
  return normalizeSidebar({ state, account, codexHome, projects, threads });
}
module.exports = { normalizeSidebar, readDesktopSidebar };
