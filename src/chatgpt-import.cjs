'use strict';

const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { withCodex, sidebarEntries } = require('./codex-import.cjs');
const { readDesktopSidebar } = require('./desktop-sidebar.cjs');
const { catalogEntries, readFile, isChatgptProjectId, isChatgptConversationId } = require('./migration.cjs');

const chatgptDesktopSource = '本机 ChatGPT';
const rows = value => Array.isArray(value) ? value : [];
const scopeKey = value => typeof value === 'string' && /^[A-Za-z0-9_-]{6,160}$/u.test(value);
const resourceId = value => typeof value === 'string' && /^[\w.@:/-]{1,180}$/u.test(value);

async function installedClient() {
  const suffix = 'ChatGPT.app/Contents/Resources/codex-cli/bin/codex';
  for (const root of ['/Applications', path.join(os.homedir(), 'Applications')]) {
    const candidate = path.join(root, suffix);
    try {
      await fs.access(candidate, constants.X_OK);
      if ((await fs.stat(candidate)).isFile()) return candidate;
    } catch { /* Try the other standard applications directory. */ }
  }
  throw Error('找不到支持直读的 ChatGPT 桌面客户端，请更新客户端后重试。');
}

async function cloudSidebar(account, readState) {
  const workspace = account?.workspaceRouting?.chatgptAccountId;
  const user = account?.userId;
  if (account?.account?.type !== 'chatgpt' || !scopeKey(workspace) || !scopeKey(user)) {
    throw Error('客户端未返回当前 ChatGPT 工作区');
  }
  const ownerKey = JSON.stringify([workspace, user, 'local']);
  const state = await readState();
  const owners = Object.entries(state || {}).filter(([key, value]) => key.startsWith('electron-owner-atoms:') &&
    !!value?.['settings-workspace-owner-v1'] && Object.hasOwn(value['settings-workspace-owner-v1'], ownerKey));
  if (owners.length !== 1) throw Error('没有能确认归属的 ChatGPT 项目索引');
  const owner = owners[0][1];
  const workspacePrefix = '[' + JSON.stringify(workspace) + ',';
  const hasAnotherLocalUser = Object.keys(owner['settings-workspace-owner-v1']).some(key =>
    key !== ownerKey && key.startsWith(workspacePrefix) && key.endsWith(',"local"]'));
  if (hasAnotherLocalUser) throw Error('当前工作区的本机项目索引归属不明确');
  const current = owner['chatgpt-sidebar-state-v2']?.[workspace];
  const legacy = owner['chatgpt-sidebar-state-v1']?.[workspace];
  const projects = current?.projects ?? legacy?.projects;
  if (!Array.isArray(projects)) throw Error('当前 ChatGPT 工作区尚未保存项目索引');
  const cachedTasks = [current?.flatTasks ?? legacy?.flatTasks, current?.tasks ?? legacy?.tasks];
  const tasks = new Map();
  for (const page of cachedTasks.flatMap(rows).slice(0, 100)) {
    for (const item of rows(page?.items).slice(0, 100)) {
      if (item?.isTask !== true || !isChatgptConversationId(item.id) || typeof item.title !== 'string' ||
        !item.title.trim() || tasks.has(item.id) || tasks.size >= 3000) continue;
      tasks.set(item.id, { id: item.id, title: item.title, updatedAt: item.updatedAt, chatgptSidebarTask: true,
        projectId: isChatgptProjectId(item.projectId) ? item.projectId : undefined });
    }
  }
  return { projects: projects.filter(item => isChatgptProjectId(item?.id) && typeof item.name === 'string')
    .map(({ id, name }) => ({ id, name })), tasks: [...tasks.values()], hasTaskIndex: cachedTasks.some(Array.isArray) };
}

async function localProjects(call) {
  const output = [];
  const visited = new Set();
  let cursor = null;
  do {
    const page = await call('project/list', { cursor, limit: 100 });
    if (!Array.isArray(page?.data)) throw Error('客户端未返回本地项目列表');
    output.push(...page.data);
    cursor = page.nextCursor;
    if (cursor && (typeof cursor !== 'string' || visited.has(cursor))) throw Error('客户端项目分页无效');
    visited.add(cursor);
    if (output.length > 5000 || visited.size > 50) throw Error('客户端项目列表超出导入范围');
  } while (cursor);
  return output.filter(row => resourceId(row?.id) && typeof row.name === 'string').map(({ id, name, roots }) =>
    ({ id, name, folders: rows(roots).map(root => root?.path) }));
}

async function installedApps(call) {
  const result = await call('app/installed', { forceRefresh: false });
  if (!Array.isArray(result?.apps)) throw Error('客户端未返回应用列表');
  return result.apps.filter(row => resourceId(row?.id)).map(row => ({
    id: 'app:' + row.id, name: row.runtimeName || row.id, extensionType: 'app',
    enabled: row.enabled === true, sourceCallable: row.callable === true,
  }));
}

async function installedPlugins(call) {
  const result = await call('plugin/installed', {});
  if (!Array.isArray(result?.marketplaces)) throw Error('客户端未返回已安装的插件');
  return result.marketplaces.flatMap(market => rows(market?.plugins))
    .filter(row => row?.installed === true && resourceId(row.id))
    .map(row => ({ id: 'plugin:' + row.id, name: row.interface?.displayName || row.name || row.id,
      description: row.interface?.shortDescription, extensionType: 'plugin', enabled: row.enabled === true }));
}

async function snapshotChatgptDesktop(call, readState) {
  const tasks = [
    ['本地目录项目暂不可读，请更新 ChatGPT 桌面客户端。', localProjects(call)],
    ['在 ChatGPT 打开当前工作区的项目列表后可重试读取云端项目。', (async () => {
      const account = await call('account/read', { refreshToken: false });
      return cloudSidebar(account, readState);
    })()],
    ['客户端应用清单暂不可读。', installedApps(call)],
    ['客户端已安装插件清单暂不可读。', installedPlugins(call)],
  ];
  const resolved = await Promise.allSettled(tasks.map(([, promise]) => promise));
  const data = resolved.map(result => result.status === 'fulfilled' ? result.value : []);
  const notices = tasks.flatMap(([message], index) => resolved[index].status === 'rejected' ? [message] : []);
  const sidebar = data[1];
  if (resolved[1].status === 'fulfilled') notices.push(sidebar.hasTaskIndex ?
    '直接读取仅含本机侧栏缓存的任务标题。完整会话请使用 ChatGPT 导出文件。' :
    '当前侧栏未缓存任务。可在 ChatGPT 中打开任务列表后重试，或选择导出文件。');
  return { entries: catalogEntries({ projects: [...data[0], ...(sidebar.projects || [])],
    tasks: sidebar.tasks, plugins: [...data[2], ...data[3]] }, { source: chatgptDesktopSource }), notices };
}

async function readChatgptDesktop(call, readState, home) {
  const [previous, layout] = await Promise.all([
    snapshotChatgptDesktop(call, readState),
    readDesktopSidebar(call, readState, home).catch(() => null),
  ]);
  if (!layout) return {
    entries: previous.entries,
    notices: [...previous.notices, '任务索引暂不可读，已保留独立读取到的项目。'],
  };
  const entries = sidebarEntries(layout).map(item => item.kind === 'project' && item.chatgptProjectId ?
    { ...item, source: chatgptDesktopSource } : item);
  const notices = previous.notices.filter(note => !note.includes('本地目录项目') && !note.includes('侧栏'));
  if (entries.some(item => item.chatgptProjectId || item.chatgptConversationId)) {
    notices.push('云端项目可带入本机索引中的会话标题。正文可用 ChatGPT 导出补齐。');
  }
  return { entries: [...entries, ...previous.entries.filter(item => item.kind === 'extension')], notices };
}

async function discoverChatgptDesktop() {
  const executable = await installedClient();
  const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const file = path.join(home, '.codex-global-state.json');
  let state;
  const readState = () => state ??= readFile(file, 96 * 1024 * 1024).then(bytes => JSON.parse(bytes.toString('utf8')));
  return withCodex(call => readChatgptDesktop(call, readState, home), { executable, experimentalApi: true });
}

module.exports = { chatgptDesktopSource, discoverChatgptDesktop, readChatgptDesktop, snapshotChatgptDesktop };
