'use strict';

const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { parse } = require('smol-toml');
const { unpack } = require('./office/ooxml.cjs');
const { readVisibleConversation } = require('./replay.cjs');
const { serviceUrl } = require('./model-settings.cjs');

const schema = 'zifang-migration/v1';
const maxBytes = 96 * 1024 * 1024;
const kinds = ['settings', 'instruction', 'skill', 'extension', 'mcp', 'cli', 'project', 'task', 'schedule', 'hook'];
const scopes = ['user', 'project', 'system'];
const managed = new Set(['system', 'mdm', 'enterpriseManaged', 'legacyManagedConfigTomlFromFile', 'legacyManagedConfigTomlFromMdm']);
const variable = /^[A-Za-z_][A-Za-z\d_]{0,127}$/u;
const secretOption = /^--?(?:api[-_]?key|access[-_]?token|token|password|client[-_]?secret|authorization)(?:=|$)/iu;
const secretValue = /(?:^Bearer\s|\bsk-(?:proj-)?[A-Za-z0-9_-]{16,}|\bgh[pousr]_[A-Za-z0-9_]{16,}|\bxox[baprs]-[A-Za-z0-9-]{12,})/iu;
const record = value => value && typeof value === 'object' && !Array.isArray(value) ? value : {};
const list = value => Array.isArray(value) ? value : [];
const text = (value, max = 160) => typeof value === 'string' ? value.replace(/\u0000/gu, '').trim().slice(0, max) : '';
const digest = value => createHash('sha256').update(value).digest('hex').slice(0, 24);
const identity = (...parts) => digest(JSON.stringify(parts));
const isChatgptProjectId = value => typeof value === 'string' && /^g-p-[a-f0-9]{32}$/iu.test(value);

const isChatgptConversationId = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(value);

function sourceScope(origin, fallback) {
  const type = origin?.name?.type || origin?.type;
  return managed.has(type) ? 'system' : type === 'project' ? 'project' : type === 'user' ? 'user' : fallback;
}

function dateText(value) {
  if (typeof value !== 'number') return text(value, 80);
  const date = new Date(value < 10 ** 11 ? value * 1000 : value);
  return Number.isFinite(+date) ? date.toISOString() : '';
}

function named(value) {
  return Array.isArray(value) ? value.map(item => [item?.name || item?.title || item?.id, item]) : Object.entries(record(value));
}

function references(...candidates) {
  return [...new Set(candidates.flatMap(item => Array.isArray(item) ? item : Object.keys(record(item)))
    .filter(name => typeof name === 'string' && variable.test(name)))].slice(0, 48);
}

function transportEntry(kind, name, input, scope, source) {
  const value = record(input);
  const title = text(name);
  if (!title) return null;
  const candidate = text(value.command, 1024);
  const command = secretValue.test(candidate) ? '' : candidate;
  let url = '';
  try { if (value.url) url = serviceUrl(value.url); } catch { /* Keep the unavailable entry visible. */ }
  let redactNext = false;
  let needsSetup = !!candidate && !command;
  const args = list(value.args).slice(0, 64).map(arg => {
    if (redactNext || typeof arg !== 'string' || arg.length > 4096 || arg.includes('\u0000') || secretValue.test(arg)) {
      redactNext = false;
      needsSetup = true;
      return '[需要配置]';
    }
    if (secretOption.test(arg)) {
      needsSetup = true;
      redactNext = !arg.includes('=');
      return redactNext ? arg : arg.split('=')[0] + '=[需要配置]';
    }
    return arg;
  });
  needsSetup ||= list(value.args).length > args.length;
  const headers = Object.entries(record(value.env_http_headers)).filter(([name, variableName]) =>
    /^[A-Za-z0-9-]{1,80}$/u.test(name) && typeof variableName === 'string' && variable.test(variableName));
  const bearer = typeof value.bearer_token_env_var === 'string' && variable.test(value.bearer_token_env_var) ? value.bearer_token_env_var : '';
  const requiredEnv = references(value.env_vars, value.env, headers.map(([, ref]) => ref), bearer ? [bearer] : []);
  const transport = command ? 'stdio' : url ? (value.type === 'sse' ? 'sse' : 'http') : kind === 'mcp' ? 'hosted' : 'missing';
  const missingConfig = needsSetup || !!(value.oauth || value.authorization ||
    (Object.keys(record(value.http_headers || value.headers)).some(key => !headers.some(([known]) => key === known)))) ||
    !!(value.url && !url) || transport === 'hosted' || transport === 'missing';
  return {
    id: identity(kind, scope, title, command, url), kind, title, scope, source,
    command, args, url, transport, cwd: text(value.cwd, 4096), requiredEnv, headers, bearer,
    enabledTools: Array.isArray(value.enabled_tools) ? value.enabled_tools.filter(key => typeof key === 'string').slice(0, 128) : null,
    disabledTools: list(value.disabled_tools).filter(key => typeof key === 'string').slice(0, 128),
    sourceDisabled: value.enabled === false || !!value.disabledReason,
    missingConfig,
  };
}

function mergeEntries(entries) {
  const merged = new Map();
  for (const item of entries) {
    const previous = merged.get(item.id);
    if (item.kind === 'project' && item.provisional && previous && !previous.provisional) continue;
    if (item.kind === 'project' && previous?.desktopSidebar && !item.desktopSidebar) {
      // Archive exports may supply additional details, but do not replace verified sidebar names or order.
      merged.set(item.id, { ...item, ...previous, cwd: previous.cwd || item.cwd, folders: previous.folders || item.folders });
      continue;
    }
    if (item.kind === 'task' && previous) {
      const richer = previous.messages?.length > item.messages?.length ||
        (item.chatgptSidebarTask && !item.desktopSidebar) ? previous : item;
      const currentLayout = item.desktopSidebar ? item : previous.desktopSidebar ? previous : null;
      merged.set(item.id, { ...richer,
        ...(currentLayout && { desktopSidebar: true, desktopTaskOrder: currentLayout.desktopTaskOrder,
          title: currentLayout.title, cwd: currentLayout.cwd,
          source: currentLayout.source === '本机 Codex' ? currentLayout.source : richer.source,
          sourceThreadId: currentLayout.sourceThreadId,
          chatgptSidebarTask: !!currentLayout.chatgptSidebarTask && !richer.messages?.length }),
        projectId: currentLayout && !currentLayout.chatgptSidebarTask ? currentLayout.projectId :
          currentLayout?.projectId || richer.projectId || item.projectId || previous.projectId,
        chatgptConversationId: richer.chatgptConversationId || item.chatgptConversationId || previous.chatgptConversationId,
        sourceUpdatedAt: Math.max(item.sourceUpdatedAt || 0, previous.sourceUpdatedAt || 0) || undefined });
    } else merged.set(item.id, item);
  }
  return [...merged.values()];
}

function catalogEntries(document, { scope = 'user', source = '导入文件' } = {}) {
  const data = record(document?.result ?? document);
  const cfg = record(data.config || data);
  const entries = [];
  const projects = new Map();
  const add = item => { if (item) entries.push(item); };
  for (const [name, transport] of named(cfg.mcp_servers || cfg.mcpServers || cfg.mcp)) {
    const origin = Object.entries(record(data.origins)).find(([key]) => key === 'mcp_servers.' + name || key.startsWith('mcp_servers.' + name + '.'))?.[1];
    const supplyingLayer = list(data.layers).find(layer => Object.hasOwn(record(layer?.config?.mcp_servers), name) &&
      !layer.disabledReason && JSON.stringify(layer.config.mcp_servers[name]) === JSON.stringify(transport));
    add(transportEntry('mcp', name, transport, sourceScope(origin || supplyingLayer, scope), source));
  }
  for (const [name, tool] of named(cfg.cli || cfg.cli_commands)) add(transportEntry('cli', name, tool, scopes.includes(tool?.scope) ? tool.scope : scope, source));
  for (const [name, app] of Object.entries(record(cfg.apps))) {
    if (!name.startsWith('_') && !entries.some(entry => entry.kind === 'mcp' && entry.title === name)) {
      add(transportEntry('mcp', name, app, scope, source));
    }
  }
  const preferences = record(data.settings || cfg.settings);
  const theme = ['light', 'dark', 'system'].includes(preferences.theme || cfg.theme) ? (preferences.theme || cfg.theme) : '';
  let baseUrl = '';
  if (preferences.baseUrl) {
    try { baseUrl = serviceUrl(preferences.baseUrl); } catch { /* The target requires a usable address. */ }
  }
  const model = text(preferences.model || cfg.model, 200);
  if (theme || model || baseUrl) {
    add({ id: identity('settings', source, scope), kind: 'settings', source, scope, title: '设置',
      theme, model: secretValue.test(model) ? '' : model, baseUrl });
  }
  for (const [name, value] of named(data.instructions || cfg.instructions || (typeof cfg.customInstructions === 'string' && { '自定义指令': cfg.customInstructions }))) {
    const body = text(typeof value === 'string' ? value : value?.text, 12000);
    if (body && !secretValue.test(body)) add({ id: identity('instruction', source, name), kind: 'instruction', source, scope, title: text(name), body });
  }
  for (const [name, item] of named(data.skills || cfg.skills)) {
    const body = text(item?.text || item?.body, 12000);
    if (body && !secretValue.test(body)) add({ id: identity('skill', source, name), kind: 'skill', source, scope, title: text(name), body,
      description: text(item?.description, 240) });
  }
  for (const [name, plugin] of named(cfg.enabledPlugins || data.plugins || cfg.plugins)) {
    const title = text(name);
    if (!title) continue;
    const extensionType = ['app', 'plugin'].includes(plugin?.extensionType) ? plugin.extensionType : undefined;
    add({ id: identity('extension', source, (extensionType && text(plugin?.id, 192)) || name), kind: 'extension', scope, source, title,
      description: text(plugin?.description, 240), sourceDisabled: plugin === false || plugin?.enabled === false,
      ...(extensionType && { extensionType }),
      ...(typeof plugin?.sourceCallable === 'boolean' && { sourceCallable: plugin.sourceCallable }) });
  }
  for (const [event, rows] of Object.entries(record(cfg.hooks))) {
    for (const row of list(rows).flatMap(group => Array.isArray(group?.hooks) ?
      group.hooks.map(hook => ({ ...hook, matcher: group.matcher })) : [group]).slice(0, 100)) {
      if (!row || typeof row !== 'object') continue;
      const raw = text(row.command || row.url || row.prompt, 1024);
      const detail = !raw || secretValue.test(raw) || /(?:token|password|secret|api[_-]?key)\s*=/iu.test(raw) ? '' : raw;
      const entry = detail === raw && Array.isArray(row.args) ? transportEntry('hook', event, row, scope, source) : null;
      add({ ...entry, id: identity('hook', source, scope, event, raw, row.args, row.matcher), kind: 'hook', source, scope,
        title: text(event), hookType: text(row.type || (entry ? 'command' : '')), matcher: text(row.matcher), detail });
    }
  }
  function project(raw) {
    const folders = [...new Set(list(raw?.folders).filter(folder => typeof folder === 'string' && folder.length <= 4096 &&
      !folder.includes('\u0000') && path.isAbsolute(folder)))].slice(0, 100);
    const cwd = folders[0] || text(raw?.cwd || raw?.path || raw?.workspace, 4096);
    const title = text(raw?.title || raw?.name || raw?.label || (cwd && path.basename(cwd)));
    if (!title) return '';
    const ref = text(raw.id) || cwd || title;
    if (projects.has(ref)) return projects.get(ref);
    const id = identity('project', ref);
    projects.set(ref, id);
    add({ id, kind: 'project', title, cwd, scope: 'project', source, provisional: !!raw.provisional,
      ...(folders.length && { folders }), ...(isChatgptProjectId(ref) && { chatgptProjectId: ref }),
      ...(raw.desktopSidebar === true && { desktopSidebar: true,
        desktopProjectOrder: Number.isSafeInteger(raw.desktopProjectOrder) ? raw.desktopProjectOrder : undefined }) });
    return id;
  }
  for (const item of list(data.projects)) project(item);

  function task(raw) {
    const conversation = readVisibleConversation(raw);
    const thread = raw?.result?.thread || raw?.thread || raw;
    const projectRef = text(thread?.projectId || thread?.project_id || (String(thread?.gizmo_id || '').startsWith('g-p-') && thread.gizmo_id));
    const title = text(conversation?.title || thread?.title || thread?.name || thread?.preview);
    if (!title) return;
    const messages = (conversation ? conversation.turns.slice(-80).flatMap(turn => [
      { role: 'user', text: text(turn.question, 40000) }, { role: 'assistant', text: text(turn.reference, 60000) },
    ]) : list(thread?.messages).slice(-160).map(message => ({ role: message?.role, text: text(message?.text, 40000) })))
      .filter(message => ['user', 'assistant'].includes(message.role) && message.text);
    const prompt = text(thread?.prompt || thread?.preview || messages.findLast(message => message.role === 'user')?.text, 40000);
    const cwd = text(thread?.cwd, 4096);
    const projectId = projectRef ? project({ id: projectRef, title: thread.project_name || thread.projectName || projectRef,
      cwd, provisional: !thread.project_name && !thread.projectName }) :
      cwd && !thread?.desktopSidebar ? project({ cwd }) : '';
    const sidebarTask = source === '本机 ChatGPT' && thread?.chatgptSidebarTask === true && isChatgptConversationId(thread.id);
    const origin = sidebarTask ? 'chatgpt' : conversation?.source || source;
    const sourceId = conversation?.sourceId || thread?.id;
    const originalId = origin === 'chatgpt' && isChatgptConversationId(sourceId) ? sourceId : '';
    const updatedAt = Date.parse(dateText(thread?.recency || thread?.updatedAt || thread?.update_time));
    const identityOrigin = origin === '本机 Codex' && isChatgptConversationId(sourceId) ? 'codex' : origin;
    add({ id: identity('task', identityOrigin, sourceId || [title, prompt]), kind: 'task', title,
      projectId, cwd, prompt, source: sidebarTask ? source : origin, scope, messages,
      ...(Number.isFinite(updatedAt) && { sourceUpdatedAt: updatedAt }),
      ...(originalId && { chatgptConversationId: originalId }),
      ...(thread?.desktopSidebar === true && { desktopSidebar: true,
        desktopTaskOrder: Number.isSafeInteger(thread.desktopTaskOrder) ? thread.desktopTaskOrder : undefined }),
      ...(sidebarTask && { chatgptSidebarTask: true }),
      sourceThreadId: text(thread?.id),
      contextLimited: conversation?.turns.some(turn => !!turn.issue) || false, sourceStatus: text(thread?.status?.type || thread?.status) });
  }
  const conversations = Array.isArray(document) ? document : [
    ...list(data.conversations), ...list(data.tasks), ...list(data.threads), ...list(data.data),
    ...(document?.mapping || document?.thread || document?.result?.thread || document?.turns ? [document] : []),
  ];
  for (const item of conversations.slice(0, 3000)) task(item);
  const schedules = [...list(data.automations), ...list(data.scheduled_tasks), ...list(data.schedules)];
  if (data.rrule && data.prompt && (data.name || data.title)) schedules.push(data);
  for (const item of schedules) {
    const title = text(item?.name || item?.title);
    const prompt = text(item?.prompt || item?.instructions, 40000);
    if (!title || !prompt) continue;
    const settings = record(item.schedule);
    const rule = text(item.rrule || settings.rrule || item.cron || settings.cron || item.schedule, 1500);
    add({ id: identity('schedule', item.id || [title, prompt, rule]), kind: 'schedule', title, prompt,
      source, scope, rule, timeZone: text(item.timezone || item.timeZone || settings.timezone, 120),
      startsAt: dateText(item.startAt || item.nextRunAt || item.next_run_at || settings.startAt || settings.nextRunAt),
      sourceStatus: text(item.status), cwd: text(item.cwd || list(item.cwds)[0], 4096) });
  }
  return mergeEntries(entries);
}

async function readFile(file, max) {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || !stat.size || stat.size > max) throw Error('请选择不超出 96 MiB 的导入文件');
    const buffer = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) throw Error('导入期间文件发生变化');
      offset += bytesRead;
    }
    const after = await handle.stat();
    if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) throw Error('导入期间文件发生变化');
    return buffer;
  } finally { await handle.close(); }
}

function parseFile(name, bytes) {
  const input = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  try {
    if (name.toLowerCase().endsWith('.toml')) return parse(input);
    const value = JSON.parse(input);
    const family = path.basename(name).toLowerCase().replace(/\.json$/u, '');
    if (Array.isArray(value) && ['projects', 'scheduled_tasks', 'automations', 'instructions', 'skills', 'plugins'].includes(family)) {
      return { [family]: value };
    }
    if (value && typeof value === 'object' && !Array.isArray(value) && !Object.hasOwn(value, family) &&
        ['instructions', 'skills', 'plugins', 'settings'].includes(family)) {
      return { ...value, [family]: value };
    }
    return value;
  }
  catch { throw Error('无法读取导入配置 ' + path.basename(name)); }
}

async function loadFiles(files, options = {}) {
  if (!Array.isArray(files) || !files.length || files.length > 80) throw Error('请选择最多 80 个导入文件');
  let remaining = maxBytes;
  const items = [];
  for (const file of files) {
    const bytes = await readFile(file, remaining);
    remaining -= bytes.length;
    const name = path.basename(file);
    if (name.toLowerCase().endsWith('.zip')) {
      const parts = unpack(bytes, name => /(?:^|\/)(?:conversations(?:[-_]\d+)?|projects|scheduled_tasks|automations|migration|settings|instructions|skills|plugins)\.json$/iu.test(name));
      for (const [name, body] of Object.entries(parts)) items.push(...catalogEntries(parseFile(name, body), { ...options, source: options.source || '归档 · ' + path.basename(name) }));
    } else if (/\.(?:json|toml)$/iu.test(name)) items.push(...catalogEntries(parseFile(name, bytes), { ...options, source: options.source || name }));
  }
  return items;
}

function projectEntries(entries) {
  const projects = new Set(entries.filter(item => item.kind === 'project').map(item => item.id));
  return entries.filter(item => item.kind === 'project' || (item.kind === 'task' && projects.has(item.projectId)));
}

function itemSummary({ messages, body, ...item }) {
  return { ...item, title: item.projectOptions?.title || item.title, messageCount: messages?.length ?? 0 };
}

class Migration {
  #items = new Map();
  #draft;
  #queue = Promise.resolve();
  #history = [];
  #sources = [];
  #sync = { enabled: false, kinds: null };

  constructor(file) { this.file = file; }

  async load() {
    let data;
    try { data = JSON.parse(await fs.readFile(this.file, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    if (data.schema !== schema || !Array.isArray(data.items)) throw Error('无法读取迁移目录');
    this.#items = new Map(data.items.filter(item => kinds.includes(item.kind)).map(item => [item.id, item]));
    this.#history = list(data.history).slice(0, 30);
    this.#sources = list(data.sources).slice(0, 40);
    if (data.sync) this.#sync = { enabled: data.sync.enabled === true,
      kinds: Array.isArray(data.sync.kinds) ? data.sync.kinds.filter(kind => kinds.includes(kind)) : null };
  }

  index() { return [...this.#items.values()].map(itemSummary); }
  item(id, kind) {
    const item = this.#items.get(id);
    if (!item || (kind && item.kind !== kind)) throw Error('找不到所选迁移资源');
    return item;
  }

  project(id) {
    const item = this.#items.get(id);
    return item?.kind === 'project' ? item : undefined;
  }

  async createProject(title) {
    const id = randomUUID();
    const normalized = this.projectTitle(title);
    await this.persist(items => {
      items.set(id, { id, kind: 'project', scope: 'project', source: '本机子房', title: normalized, cwd: '' });
    });
    return itemSummary(this.item(id, 'project'));
  }

  projectTitle(value) {
    if (typeof value !== 'string' || value.trim().length > 120 || !text(value, 120)) {
      throw Error('项目名称须为 1–120 字符');
    }
    return text(value, 120);
  }

  async changeProject(id, changes) {
    const safe = { ...changes };
    if (Object.hasOwn(safe, 'title')) safe.title = this.projectTitle(safe.title);
    if (Object.hasOwn(safe, 'instructions')) {
      if (typeof safe.instructions !== 'string' || safe.instructions.length > 12000) {
        throw Error('项目指令最多 12000 字符');
      }
      safe.instructions = text(safe.instructions, 12000);
    }
    await this.persist(items => {
      const current = items.get(id);
      if (current?.kind !== 'project') throw Error('找不到项目');
      items.set(id, { ...current, projectOptions: { ...current.projectOptions, ...safe } });
    });
    return itemSummary(this.item(id, 'project'));
  }

  activeSkills() {
    return [...this.#items.values()].filter(item => item.kind === 'skill' && item.enabled && item.body).slice(0, 12)
      .map(item => ({ id: 'imported-' + item.id, name: item.title, description: item.description || item.title, content: item.body }));
  }

  dashboard() {
    return { history: this.#history, sync: this.#sync, sources: this.#sources.map(({ id, label }) => ({ id, label })) };
  }

  sources(force = false) { return force || this.#sync.enabled ? [...this.#sources] : []; }

  syncPreferences({ enabled, kinds: chosen } = {}) {
    if (typeof enabled !== 'boolean' || (chosen !== null && (!Array.isArray(chosen) ||
      !chosen.length || !chosen.every(kind => kinds.includes(kind))))) throw Error('请选择要同步的类别');
    return this.persist((_items, state) => { state.sync = { enabled, kinds: chosen && [...new Set(chosen)] }; });
  }

  forgetSource(id) {
    return this.persist((_items, state) => { state.sources = state.sources.filter(source => source.id !== id); });
  }

  preview(items, origin) {
    if (!items.length) throw Error('文件中没有可导入的工具、项目、任务或定时定义');
    if (items.length > 5000) throw Error('请将迁移材料分成较小的批次');
    const id = randomUUID();
    this.#draft = { id, entries: mergeEntries(items), origin };
    return { id, entries: this.#draft.entries.map(itemSummary) };
  }

  async persist(update) {
    const job = this.#queue.then(async () => {
      const items = new Map(this.#items);
      const next = { history: this.#history, sources: this.#sources, sync: this.#sync };
      if (update(items, next) === false) return;
      const output = JSON.stringify({ schema, items: [...items.values()], ...next });
      if (items.size > 5000 || Buffer.byteLength(output) > maxBytes) throw Error('迁移目录超过支持大小');
      const temp = this.file + '.' + randomUUID() + '.tmp';
      try {
        await fs.writeFile(temp, output, { mode: 0o600, flag: 'wx', flush: true });
        await fs.rename(temp, this.file);
        this.#items = items;
        this.#history = next.history;
        this.#sources = next.sources;
        this.#sync = next.sync;
      } finally { await fs.unlink(temp).catch(() => {}); }
    });
    this.#queue = job.catch(() => {});
    await job;
    return this.index();
  }

  storeEntries(items, entries) {
    const changed = [];
    for (const item of entries) {
      let previous = items.get(item.id);
      let migratedLegacy = false;
      if (item.kind === 'task' && ['本机 Codex', 'codex'].includes(item.source) &&
          isChatgptConversationId(item.sourceThreadId) && item.id === identity('task', 'codex', item.sourceThreadId)) {
        const legacyId = identity('task', '本机 Codex', item.sourceThreadId);
        const legacy = items.get(legacyId);
        if (legacy?.kind === 'task' && legacy.source === '本机 Codex' && legacy.sourceThreadId === item.sourceThreadId) {
          const normalized = { ...legacy, id: item.id };
          previous = previous ? mergeEntries([normalized, previous])[0] : normalized;
          items.delete(legacyId);
          migratedLegacy = true;
        }
      }
      let next = mergeEntries(previous ? [previous, item] : [item])[0];
      if (item.kind === 'project' && previous?.projectOptions) next = { ...next, projectOptions: previous.projectOptions };
      if (item.kind === 'schedule' && previous && ['rule', 'prompt', 'timeZone', 'startsAt'].every(key => previous[key] === item[key])) {
        next = { ...previous, ...item };
      }
      if (item.kind === 'skill' && previous?.body === item.body && previous.enabled) next = { ...next, enabled: true };
      if (item.kind === 'hook' && previous?.reviewed) next = { ...next, reviewed: true };
      if (['cli', 'mcp'].includes(item.kind) && previous?.userDisabled) next = { ...next, userDisabled: true };
      if (migratedLegacy || JSON.stringify(previous) !== JSON.stringify(next)) {
        items.set(item.id, next);
        changed.push(next);
      }
    }
    return changed;
  }

  addHistory(state, source, entries, automatic = false) {
    const groups = Object.create(null);
    for (const { kind, title } of entries) {
      const list = groups[kind] ??= { count: 0, titles: [] };
      list.count++;
      if (list.titles.length < 24) list.titles.push(title);
    }
    state.history = [{ id: randomUUID(), source, at: Date.now(), count: entries.length, groups, automatic }, ...state.history].slice(0, 30);
  }

  async commit({ draftId, ids } = {}) {
    const current = this.#draft;
    if (current?.id !== draftId || !Array.isArray(ids) || !ids.length) throw Error('请重新预览并选择要导入的资源');
    const selected = new Set(ids);
    const entries = current.entries.filter(item => selected.has(item.id));
    if (selected.size !== entries.length) throw Error('导入选择无效');
    const result = await this.persist((items, state) => {
      this.storeEntries(items, entries);
      const origin = current.origin;
      this.addHistory(state, origin?.label || entries[0].source, entries);
      if (origin) {
        const id = identity(origin.type, origin.files || [], origin.scope || '');
        const excluded = [...new Set(current.entries.filter(item => !selected.has(item.id)).map(item => item.id))];
        const existing = state.sources.find(source => source.id === id);
        const selectedKinds = [...new Set(entries.map(item => item.kind))];
        const all = current.entries.every(item => selected.has(item.id));
        const approvedKinds = all ? null : selectedKinds;
        state.sources = [{ ...origin, id, excluded, approvedKinds }, ...state.sources.filter(source => source !== existing)].slice(0, 40);
      }
    });
    if (this.#draft === current) this.#draft = null;
    return result;
  }

  async applySync(id, entries, force = false) {
    let count = 0;
    await this.persist((items, state) => {
      const source = state.sources.find(source => source.id === id);
      if (!source || (!state.sync.enabled && !force)) return false;
      const selected = mergeEntries(entries).filter(item =>
        (!state.sync.kinds || state.sync.kinds.includes(item.kind)) &&
        (!source.approvedKinds || source.approvedKinds.includes(item.kind)) &&
        !source.excluded.includes(item.id));
      const changed = this.storeEntries(items, selected);
      if (!changed.length) return false;
      this.addHistory(state, source.label, changed, true);
      count = changed.length;
    });
    return count;
  }

  update(id, changes) {
    return this.persist(items => {
      const old = items.get(id);
      if (!old) throw Error('找不到所选迁移资源');
      items.set(id, { ...old, ...changes });
    });
  }

  async claim(id, nextRun, changes) {
    let claimed = false;
    await this.persist(items => {
      const old = items.get(id);
      if (!old?.enabled || old.nextRun !== nextRun) return;
      items.set(id, { ...old, ...changes });
      claimed = true;
    });
    return claimed;
  }
}

module.exports = { catalogEntries, projectEntries, loadFiles, readFile, isChatgptProjectId, isChatgptConversationId, Migration };
