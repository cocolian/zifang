'use strict';

const path = require('node:path');
const os = require('node:os');
const { ClientPreferences, tools } = require('./client-preferences.cjs');
const { ModelProfiles } = require('./model-profiles.cjs');
const { LocalBridge } = require('./local-bridge.cjs');
const { Worktrees } = require('./worktrees.cjs');
const { labels, readSource } = require('./migration-sources.cjs');
const { projectEntries } = require('./migration.cjs');
const { discoverChatgptDesktop } = require('./chatgpt-import.cjs');
const { version } = require('../package.json');

function settingsServices({ profile, electron, window, runtime, migration, changeResources, startTask, updatePower, canChangeModel }) {
  const preferences = new ClientPreferences(path.join(profile, 'client-preferences.json'));
  const models = new ModelProfiles(path.join(profile, 'model-profiles.enc'), electron.safeStorage);
  const worktrees = new Worktrees(profile, preferences, directory =>
    runtime().state.sessions.some(session => session.workspace === directory));
  const bridge = new LocalBridge({
    async startRun(text) {
      const host = runtime();
      if (host.runs.size) throw Error('子房正在运行其他任务');
      const { mode, modelProfile, workspace } = preferences.state.preferences.bridge;
      const created = host.createSession({ mode }, { modelProfile, select: false }).sessions[0];
      let result;
      if (mode === 'task') {
        if (!workspace) throw Error('请先选桥接办公目录');
        host.setWorkspace(created.id, workspace);
        result = await startTask({ sessionId: created.id, text });
      } else result = host.sendMessage({ sessionId: created.id, text });
      if (!result) throw Error('本机操作未获确认');
      return { id: created.id, done: host.runs.get(created.id)?.done };
    },
    readRun(id) {
      const session = runtime().state.sessions.find(session => session.id === id);
      if (!session) return { status: 'removed' };
      return { status: session.status, answer: session.messages.findLast(message => message.role === 'assistant')?.text || '' };
    },
    notify(status) {
      if (preferences.state.preferences.bridge.notify && status === 'completed') {
        desktopNotification('桥接任务已完成', '在子房中查看结果。');
      }
    },
  });

  function desktopNotification(title, body, select) {
    if (!electron.Notification.isSupported()) return;
    const notification = new electron.Notification({ title, body });
    notification.on('click', () => {
      if (select) runtime().selectSession({ id: select });
      window()?.show();
      if (select) window()?.webContents.send('zifang:event', { type: 'show-session', sessionId: select });
    });
    notification.show();
  }

  let syncing = false;
  let syncStatus = '';
  async function refresh(force) {
    if (syncing) {
      if (force) throw Error('正在同步');
      return;
    }
    syncing = true;
    let count = 0;
    const failures = [];
    try {
      for (const source of migration().sources(force)) {
        try { count += await migration().applySync(source.id, await readSource(source), force); }
        catch { failures.push(source.label); }
      }
    } finally { syncing = false; }
    syncStatus = failures.length ? '无法读取 ' + failures.join('、') : count ? '已同步 ' + count + ' 项' : '没有新增或变更';
    if (count || (force && failures.length)) window()?.webContents.send('zifang:event', { type: 'migration-change' });
    return { count, message: syncStatus };
  }

  async function confirm(message, detail, action = '确认') {
    const answer = await electron.dialog.showMessageBox(window(), { type: 'question', message, detail,
      buttons: [action, '取消'], defaultId: 1, cancelId: 1, noLink: true });
    return answer.response === 0;
  }

  function snapshot() {
    const state = preferences.state;
    return { ...state, error: preferences.error, version, tools, username: os.userInfo().username,
      profiles: models.index(), profileError: models.error, bridge: bridge.status(),
      defaultWorktreeRoot: worktrees.defaultRoot };
  }

  async function previewSource(type, projectsOnly) {
    if (type === 'chatgpt-desktop') {
      const { entries, notices } = await discoverChatgptDesktop();
      const items = projectsOnly ? projectEntries(entries) : entries;
      if (!items.length) throw Error([projectsOnly ? '本机 ChatGPT 没有可读取的项目。可使用 ChatGPT 导出。' :
        '本机 ChatGPT 没有可预览的项目、任务或应用。', ...notices].join(' '));
      return { ...migration().preview(items), notices, snapshot: true, projectsOnly };
    }
    if (!['codex', 'claude'].includes(type)) throw Error('请选择可读取的本机来源');
    const source = { type, label: labels[type] };
    return migration().preview(await readSource(source), source);
  }

  async function applyImported(id) {
    const item = migration().item(id);
    if (item.kind === 'instruction') {
      preferences.update({ instructions: item.body });
    } else if (item.kind === 'settings') {
      if (item.model && item.baseUrl) {
        canChangeModel();
        const pending = { provider: 'custom', baseUrl: item.baseUrl, model: item.model };
        if (!await confirm('应用导入的模型设置？', pending.model + ' · ' + pending.baseUrl, '应用')) return null;
        await runtime().saveSettings(pending);
      }
      if (item.theme) preferences.update({ appearance: { mode: item.theme } });
    } else throw Error('此设置不能直接应用');
    return snapshot();
  }

  const handlers = {
    clientSettings: snapshot,
    updateClientSettings: patch => changeResources(async () => {
      if (patch?.bridge?.modelProfile) models.find(patch.bridge.modelProfile);
      preferences.update(patch);
      updatePower();
      runtime().publish();
      return snapshot();
    }),
    clearClientMemory: ({ id } = {}) => changeResources(async () => {
      if (!await confirm(id ? '删除这条记忆？' : '删除全部本地记忆？', '删除后，新会话将不再使用这些记忆。', '删除')) return null;
      preferences.clearMemory(id);
      return snapshot();
    }),
    clearModelKeys: () => changeResources(async () => {
      canChangeModel();
      if (!await confirm('清除当前模型的访问凭据？', '将清除当前对话模型和图片模型在本机保存的密钥。', '清除')) return null;
      await runtime().saveSettings({ clearApiKey: true, clearImageApiKey: true });
      return snapshot();
    }),
    migrationDashboard: () => ({ ...migration().dashboard(), syncStatus }),
    discoverMigrationSource: ({ type, projectsOnly } = {}) => changeResources(() => previewSource(type, projectsOnly === true)),
    updateMigrationSync: args => changeResources(async () => {
      await migration().syncPreferences(args);
      return handlers.migrationDashboard();
    }),
    removeMigrationSource: ({ id } = {}) => changeResources(async () => {
      await migration().forgetSource(id);
      return handlers.migrationDashboard();
    }),
    refreshMigration: () => refresh(true),
    inspectMigrationItem: ({ id } = {}) => {
      const item = migration().item(id);
      if (!['skill', 'instruction', 'settings'].includes(item.kind)) throw Error('此资源没有设置预览');
      const { body, title, model, baseUrl, theme } = item;
      return { body, title, model, baseUrl, theme };
    },
    applyMigratedSetting: ({ id } = {}) => changeResources(() => applyImported(id)),
    updateMigratedTool: ({ id, enabled } = {}) => changeResources(async () => {
      if (typeof enabled !== 'boolean') throw Error('无效的开关值');
      const item = migration().item(id);
      if (item.kind === 'skill') {
        if (enabled && !await confirm('在办公任务中加载此技能？', item.title + ' · ' + item.source +
          '\n技能说明会作为参考提供给当前模型。', '启用')) return null;
        return migration().update(id, { enabled });
      }
      if (!['mcp', 'cli'].includes(item.kind) || item.sourceDisabled || item.missingConfig) throw Error('请先配置此工具');
      return migration().update(id, { userDisabled: !enabled });
    }),
    reviewMigrationHook: ({ id, reviewed } = {}) => changeResources(async () => {
      const item = migration().item(id, 'hook');
      if (reviewed !== true) throw Error('请输入审核结果');
      if (!await confirm('将此钩子标为已审核？', item.title + '\n' + (item.detail || '该定义需要在来源应用中检查。'), '确认')) return null;
      return migration().update(id, { reviewed: true });
    }),
    saveModelProfile: input => changeResources(async () => { await models.save(input); return snapshot(); }),
    importModelProfiles: ({ text } = {}) => changeResources(async () => { await models.importJson(text); return snapshot(); }),
    removeModelProfile: ({ id } = {}) => changeResources(async () => {
      if (runtime().state.sessions.some(session => session.modelProfile === id)) throw Error('已有会话在使用此模型');
      if (!await confirm('删除保存的模型？', models.find(id).name, '删除')) return null;
      await models.remove(id);
      if (preferences.state.preferences.bridge.modelProfile === id) preferences.update({ bridge: { modelProfile: '' } });
      return snapshot();
    }),
    useModelProfile: ({ id } = {}) => changeResources(async () => {
      canChangeModel();
      const { provider, baseUrl, model, apiKey } = models.find(id);
      await runtime().saveSettings({ provider, baseUrl, model, apiKey, clearApiKey: !apiKey });
      return snapshot();
    }),
    listProfileModels: ({ id } = {}) => changeResources(() => models.listModels(id)),
    chooseSettingsFolder: ({ purpose } = {}) => changeResources(async () => {
      if (!['bridge', 'worktrees'].includes(purpose)) throw Error('请选择设置项');
      const found = await electron.dialog.showOpenDialog(window(), { title: '选择本机目录', properties: ['openDirectory', 'createDirectory'] });
      if (found.canceled) return null;
      const key = purpose === 'bridge' ? 'workspace' : 'root';
      preferences.update({ [purpose]: { [key]: found.filePaths[0] } });
      return snapshot();
    }),
    changeLocalBridge: ({ start } = {}) => changeResources(async () => {
      if (start === true) await bridge.start();
      else if (start === false) bridge.stop();
      else throw Error('请选择桥接操作');
      return snapshot();
    }),
    copyBridgeToken: () => { electron.clipboard.writeText(bridge.secret()); },
    createManagedWorktree: () => changeResources(async () => {
      const picked = await electron.dialog.showOpenDialog(window(), { title: '选择 Git 仓库', properties: ['openDirectory'] });
      if (picked.canceled) return null;
      const location = picked.filePaths[0];
      const detail = location + (preferences.state.preferences.worktrees.fetch ? '\n创建前将从仓库配置的上游获取更新。' : '');
      if (!await confirm('创建独立工作树？', detail, '创建')) return null;
      await worktrees.create(location);
      return snapshot();
    }),
    removeManagedWorktree: ({ id } = {}) => changeResources(async () => {
      if (!await confirm('移除此受管工作树？', worktrees.item(id).directory, '移除')) return null;
      await worktrees.remove(id);
      return snapshot();
    }),
    openManagedWorktree: ({ id } = {}) => changeResources(() => runtime().setWorkspace(undefined, worktrees.item(id).directory)),
    revealManagedWorktree: ({ id } = {}) => electron.shell.showItemInFolder(worktrees.item(id).directory),
  };

  let timer;
  return {
    handlers, preferences, models,
    async ready() {
      await models.load();
      if (preferences.state.preferences.bridge.autoStart) await bridge.start().catch(() => {});
      timer = setInterval(() => {
        try { if (migration().sources().length) void refresh(false).catch(() => {}); } catch { /* The import panel reports catalog errors. */ }
      }, 60000);
      timer.unref();
    },
    finished(event) {
      if (!preferences.state.preferences.desktopNotifications || event.status !== 'completed') return;
      if (runtime().state.activeSessionId === event.sessionId && window()?.isFocused()) return;
      desktopNotification('子房任务已完成', '点击查看本次会话。', event.sessionId);
    },
    close() { clearInterval(timer); bridge.stop(); },
  };
}

module.exports = { settingsServices };
