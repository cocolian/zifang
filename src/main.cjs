'use strict';

const electron = require('electron');
const { app, BrowserWindow, ipcMain, dialog, powerSaveBlocker, globalShortcut, shell, clipboard, safeStorage, nativeImage } = electron;
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { Runtime } = require('./runtime.cjs');
const { Replay } = require('./replay.cjs');
const { ReplayBatch } = require('./replay-batch.cjs');
const { ModelSettingsStore } = require('./model-settings.cjs');
const { imageRoute, checkPng, maxImageBytes } = require('./images.cjs');
const { planResearch } = require('./research.cjs');
const { researchForTurn } = require('./automatic-research.cjs');
const { Migration, catalogEntries, projectEntries } = require('./migration.cjs');
const { labels, readSource } = require('./migration-sources.cjs');
const { settingsServices } = require('./settings-main.cjs');
const { readCodexThread } = require('./codex-import.cjs');
const { runCli, runMcp } = require('./migration-tools.cjs');
const { MigrationScheduler } = require('./migration-schedule.cjs');
const { version } = require('../package.json');

const replays = new Replay();
const batches = new ReplayBatch();
let replayStartupError = '';
const { createDesktop, stopShortcut, stopShortcutLabel } = require('./computer.cjs');
const { officeName, extensions } = require('./office/workspace.cjs');
const { addFiles, detachFile, selectedNames, stageReplayFiles } = require('./attachments.cjs');

let win;
let runtime;
let settingsServicesHost;
let migration;
let migrationScheduler;
let migrationAbort;
let migrationError = '';
let desktop;
let blocker;
let closing = false;
let askingForComputer = false;
let askingForTask = false;
let changingResources = false;
let computerSession;

if (process.env.ZIFANG_SMOKE === '1') {
  app.setPath('userData', process.env.ZIFANG_SMOKE_USER_DATA ||
    fs.mkdtempSync(path.join(os.tmpdir(), 'zifang-desktop-smoke-')));
}

function updatePower() {
  const awake = settingsServicesHost?.preferences.state.preferences.keepAwake !== false;
  const busy = awake && (batches.active || replays.active || migrationAbort || runtime.runs.size > 0);
  if (busy && blocker === undefined) blocker = powerSaveBlocker.start('prevent-display-sleep');
  if (!busy && blocker !== undefined) {
    powerSaveBlocker.stop(blocker);
    blocker = undefined;
  }
}

function endComputer(sessionId, registered) {
  if (registered) globalShortcut.unregister(stopShortcut);
  if (computerSession === sessionId) computerSession = undefined;
  if (!closing && win && !win.isDestroyed()) {
    app.show();
    win.show();
  }
}

function stopComputer() {
  if (computerSession) void runtime.stop({ sessionId: computerSession }).catch(() => {});
}

async function startComputer({ sessionId, text }) {
  if (closing || changingResources || askingForTask || askingForComputer || computerSession) throw Error('已有电脑操作或授权请求');
  askingForComputer = true;
  let registered = false;
  let started = false;
  try {
    const input = { sessionId, text };
    const settings = runtime.prepareComputer(input);
    const status = await desktop.status();
    if (!status.supported) throw Error('当前版本的电脑操作仅支持 macOS');
    if (!status.helperReady) throw Error('源码版请先运行 npm run build:computer，再重新启动');
    if (status.screen !== 'granted' || !status.accessibility) throw Error('请先授予屏幕录制和辅助功能权限');

    registered = globalShortcut.register(stopShortcut, stopComputer);
    const stopHint = registered ? '按 ' + stopShortcutLabel + ' 或点击 Dock 中的子房图标停止。' : '点击 Dock 中的子房图标停止。';
    const choice = await dialog.showMessageBox(win, {
      type: 'question',
      title: '电脑操作',
      message: '允许子房执行本次电脑操作？',
      detail: '子房将暂时隐藏，在主屏幕执行鼠标和键盘操作。截图将发给 ' +
        settings.model + '（' + settings.baseUrl + '）。' + stopHint,
      buttons: ['允许并开始', '取消'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    });
    if (choice.response !== 0 || closing || win.isDestroyed()) return null;

    computerSession = sessionId;
    app.hide();
    const result = runtime.startComputer(input, desktop, settings);
    started = true;
    const { done } = runtime.runs.get(sessionId);
    const end = () => endComputer(sessionId, registered);
    void done.then(end, end);
    return result;
  } finally {
    askingForComputer = false;
    if (!started) {
      if (computerSession === sessionId) endComputer(sessionId, registered);
      else if (registered) globalShortcut.unregister(stopShortcut);
    }
  }
}

async function changeResources(operation) {
  if (closing || askingForTask || askingForComputer || computerSession || changingResources) throw Error('请等待当前操作完成');
  changingResources = true;
  try {
    return await operation();
  } finally {
    changingResources = false;
  }
}

function migrationCatalog() {
  if (migrationError) throw Error(migrationError);
  return migration;
}

function migrationChanged() {
  if (win && !win.isDestroyed()) win.webContents.send('zifang:event', { type: 'migration-change' });
}

function selectMigrationFiles({ scope = 'user', type = 'files', projectsOnly = false } = {}) {
  return changeResources(async () => {
    if (!['user', 'project', 'system'].includes(scope) || !['chatgpt', 'files'].includes(type)) {
      throw Error('请选择导入来源和配置范围');
    }
    const chatgpt = type === 'chatgpt';
    const result = await dialog.showOpenDialog(win, { title: chatgpt ? '选择 ChatGPT 导出' : '选择导出或配置文件',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: '迁移文件', extensions: chatgpt ? ['zip', 'json'] : ['json', 'toml', 'zip'] }] });
    if (result.canceled || closing) return null;
    const files = result.filePaths.sort();
    const source = { type, scope, files, label: chatgpt ? labels.chatgpt : files.map(file => path.basename(file)).join('、').slice(0, 160) };
    const entries = await readSource(source);
    if (chatgpt && projectsOnly === true) {
      const projects = projectEntries(entries);
      if (!projects.length) throw Error('此导出没有可识别的项目或项目会话。请核对是否选中了对应的导出。');
      return { ...migrationCatalog().preview(projects), projectsOnly: true, snapshot: true };
    }
    return migrationCatalog().preview(entries, source);
  });
}

function selectMigrationCli() {
  return changeResources(async () => {
    const result = await dialog.showOpenDialog(win, { title: '选择本机 CLI 可执行文件', defaultPath: '/usr/bin', properties: ['openFile'] });
    if (result.canceled || closing) return null;
    const command = result.filePaths[0];
    fs.accessSync(command, fs.constants.X_OK);
    if (!fs.statSync(command).isFile()) throw Error('请选择现有 CLI 可执行文件');
    return migrationCatalog().preview(catalogEntries({ cli: [{ name: path.basename(command), command }] }, { scope: 'system', source: '本机 CLI' }));
  });
}

function updateProject({ id, title, instructions } = {}) {
  return changeResources(async () => {
    const catalog = migrationCatalog();
    const project = id === undefined ? await catalog.createProject(title) :
      await catalog.changeProject(id, { title, instructions });
    migrationChanged();
    return project;
  });
}

function chooseProjectDirectory({ id, clear } = {}) {
  return changeResources(async () => {
    const catalog = migrationCatalog();
    const project = catalog.item(id, 'project');
    let directory = '';
    if (clear !== true) {
      const result = await dialog.showOpenDialog(win, { title: '选择项目办公目录',
        defaultPath: project.projectOptions?.directory || project.cwd || undefined,
        properties: ['openDirectory'] });
      if (result.canceled || closing) return null;
      directory = await fs.promises.realpath(result.filePaths[0]);
      if (!(await fs.promises.stat(directory)).isDirectory()) throw Error('请选择工作目录');
    }
    const updated = await catalog.changeProject(id, { directory });
    migrationChanged();
    return updated;
  });
}

function changeProjectFiles({ id, remove } = {}) {
  return changeResources(async () => {
    const catalog = migrationCatalog();
    const project = catalog.item(id, 'project');
    const saved = project.projectOptions?.files || [];
    let files;
    if (remove !== undefined) {
      if (!saved.includes(remove)) throw Error('找不到此资料');
      files = saved.filter(file => file !== remove);
    } else {
      const result = await dialog.showOpenDialog(win, { title: '添加项目资料',
        properties: ['openFile', 'multiSelections'],
        filters: [{ name: '办公文件', extensions: [...extensions].map(extension => extension.slice(1)) }],
      });
      if (result.canceled || closing) return null;
      const additions = await Promise.all(result.filePaths.map(async file => {
        const resolved = await fs.promises.realpath(file);
        if (!(await fs.promises.stat(resolved)).isFile()) throw Error('请选择常规办公文件');
        return resolved;
      }));
      files = [...new Set([...saved, ...additions])];
      selectedNames(files);
    }
    const updated = await catalog.changeProject(id, { files });
    migrationChanged();
    return updated;
  });
}

function revealProjectFile({ id, file } = {}) {
  const project = migrationCatalog().item(id, 'project');
  if (!project.projectOptions?.files?.includes(file) || !fs.existsSync(file)) {
    throw Error('资料已移动，请重新添加');
  }
  shell.showItemInFolder(file);
}

function startProjectSession({ id, mode, useDirectory = false } = {}) {
  return changeResources(async () => {
    const project = migrationCatalog().item(id, 'project');
    if (!['chat', 'task'].includes(mode)) throw Error('请选择聊天或办公');
    const { files, directory } = project.projectOptions || {};
    if (mode === 'task' && files?.length && !useDirectory) {
      return addFiles(runtime, path.join(app.getPath('userData'), 'task-files'), undefined, files, { projectId: id });
    }
    if (mode === 'task' && directory) return runtime.setWorkspace(undefined, directory, id);
    return runtime.createSession({ mode }, { projectId: id });
  });
}

function openMigrationItem({ id } = {}) {
  return changeResources(async () => {
    const item = migrationCatalog().item(id);
    if (item.kind === 'project') {
      const defaultPath = [item.cwd, ...(item.folders || [])].find(folder => {
        if (!folder || !path.isAbsolute(folder)) return false;
        try { return fs.statSync(folder).isDirectory(); }
        catch { return false; }
      });
      const chosen = await dialog.showOpenDialog(win, { title: '选择此项目的本机工作目录', defaultPath, properties: ['openDirectory'] });
      if (chosen.canceled || closing) return null;
      const state = runtime.setWorkspace(undefined, chosen.filePaths[0], item.id);
      return { state, sessionId: state.activeSessionId };
    }
    if (!['task', 'schedule'].includes(item.kind)) throw Error('此资源不能打开为会话');
    let messages = item.messages || [];
    let note = '';
    if (item.source === '本机 Codex' && item.sourceThreadId && !messages.length) {
      try {
        const thread = await readCodexThread(item.sourceThreadId);
        messages = catalogEntries(thread).find(entry => entry.kind === 'task')?.messages || [];
      } catch { note = '本机暂时无法读取完整会话，已打开任务摘要草稿'; }
    }
    if (closing) return null;
    const opened = runtime.openImported({ title: item.title, id: item.kind === 'task' ? item.id : undefined, projectId: item.projectId, messages });
    return { ...opened, prompt: messages.length ? '' : item.prompt, note };
  });
}

function executeMigrationTool({ id, name, input } = {}) {
  return changeResources(async () => {
    const item = migrationCatalog().item(id);
    if (!['cli', 'mcp', 'hook'].includes(item.kind)) throw Error('请选择导入的工具');
    const cli = item.kind !== 'mcp';
    if (!runtime.enabled(cli ? 'cli' : 'mcp') || item.userDisabled) throw Error('此工具已关闭');
    if (item.kind === 'hook' && (!item.reviewed || !item.command)) throw Error('请先审核可独立运行的钩子');
    if (item.missingConfig || item.sourceDisabled) throw Error('请先配置此工具');
    let args;
    if (name !== undefined) {
      if (item.kind !== 'mcp' || typeof name !== 'string' || !name || name.length > 256 || typeof input !== 'string' || input.length > 20000) {
        throw Error('MCP 工具参数无效');
      }
      try { args = JSON.parse(input || '{}'); } catch { throw Error('请输入 JSON 参数对象'); }
      if (!args || typeof args !== 'object' || Array.isArray(args)) throw Error('请输入 JSON 参数对象');
    }
    const target = item.command ? [item.command, ...item.args].map(value => JSON.stringify(value)).join(' ') : item.url;
    const action = cli ? (item.kind === 'hook' ? '试运行本机钩子' : '运行本机 CLI') : name ? '调用 ' + name : '连接 MCP 并读取工具列表';
    const choice = await dialog.showMessageBox(win, { type: 'question', message: action + '？',
      detail: target + (item.cwd ? '\n\n工作目录 ' + item.cwd : '') + (name ? '\n\n参数 ' + JSON.stringify(args).slice(0, 1000) : ''),
      buttons: ['继续', '取消'], defaultId: 1, cancelId: 1, noLink: true });
    if (choice.response !== 0 || closing) return null;
    const controller = new AbortController();
    migrationAbort = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(90000)]);
    updatePower();
    try {
      return cli ? await runCli(item, signal) : await runMcp(item, { name, arguments: args }, signal);
    } finally { migrationAbort = null; updatePower(); }
  });
}

function enableMigrationSchedule({ id, enabled } = {}) {
  return changeResources(async () => {
    const item = migrationCatalog().item(id, 'schedule');
    if (enabled === true) {
      const choice = await dialog.showMessageBox(win, { type: 'question', message: '启用这条定时任务？',
        detail: item.title + '\n\n子房运行期间，使用当前对话模型按导入的时间规则发送任务描述。\n\n' + item.rule,
        buttons: ['启用', '取消'], defaultId: 1, cancelId: 1, noLink: true });
      if (choice.response !== 0 || closing) return null;
    }
    return migrationScheduler.setEnabled(id, enabled);
  });
}

function chooseWorkspace({ sessionId, create }) {
  return changeResources(async () => {
    if (sessionId) runtime.editableTask(runtime.session(sessionId));
    else if (create !== true) throw Error('找不到会话');
    const result = await dialog.showOpenDialog(win, { properties: ['openDirectory'] });
    if (result.canceled || closing) return null;
    return runtime.setWorkspace(sessionId, result.filePaths[0]);
  });
}

function addAttachments({ sessionId } = {}) {
  return changeResources(async () => {
    const result = await dialog.showOpenDialog(win, {
      title: '添加办公文件',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: '办公文件', extensions: [...extensions].map(extension => extension.slice(1)) }],
    });
    if (result.canceled || closing) return null;
    return addFiles(runtime, path.join(app.getPath('userData'), 'task-files'), sessionId, result.filePaths);
  });
}

function removeAttachment({ sessionId, file }) {
  return changeResources(() => detachFile(runtime, path.join(app.getPath('userData'), 'task-files'), sessionId, file));
}

async function startTask({ sessionId, text }) {
  if (closing || changingResources || askingForTask || askingForComputer || computerSession) throw Error('已有执行授权请求');
  askingForTask = true;
  try {
    const input = { sessionId, text };
    const approval = runtime.prepareTask(input);
    const session = runtime.session(sessionId);
    const selected = session.workspaceKind === 'attachments' ? '已添加 ' + (session.attachments?.length ?? 0) + ' 个文件。\n' : '';
    const local = approval.research?.local;
    const directoryTask = !local && session.workspaceKind !== 'attachments';
    const detail = local ? '子房会读取与本轮问题相关的公开官方原文，在本机核对并显示出处。' :
      selected + approval.task.directory + '\n\n本次任务可读取目录第一层的办公文件，并在这里保存新文件。任务和读取的文本会发给 ' +
      approval.settings.model + '（' + approval.settings.baseUrl + '）。' +
      (approval.research ? '\n\n子房还会读取本轮相关的公开官方原文。' : '');
    const choice = await dialog.showMessageBox(win, {
      type: 'question',
      title: '办公任务',
      message: local ? '允许子房核对官方原文？' : '允许子房在选定目录处理办公文件？',
      detail: detail + (directoryTask ? '\n\n默认也可读取该目录下最多 8 层子目录里的办公文件。取消勾选则只读取第一层。新文件仍只另存到第一层。' : ''),
      ...(directoryTask ? { checkboxLabel: '包括子目录（只读）', checkboxChecked: true } : {}),
      buttons: ['允许并开始', '取消'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    });
    if (choice.response !== 0 || closing || win.isDestroyed()) return null;
    const includeSubdirectories = directoryTask && choice.checkboxChecked === true;
    return runtime.startTask({ ...input, includeSubdirectories }, {
      ...approval, task: { ...approval.task, includeSubdirectories },
    });
  } finally {
    askingForTask = false;
  }
}

function startImage({ sessionId, text }) {
  return changeResources(async () => {
    const input = { sessionId, text };
    const approval = runtime.prepareImage(input);
    if (!approval.plan.drawing) {
      const { model, baseUrl, reviewModel } = approval.plan;
      const detail = model + '（' + baseUrl + '）\n\n' + (reviewModel ?
        '同一服务的 ' + reviewModel + ' 会拆解本轮描述并检查候选图。最多生成三张候选图，从达标图中选择成品。' :
        '本轮画面描述会提交给以上图片模型。');
      const choice = await dialog.showMessageBox(win, {
        type: 'question', title: '生成图片', message: '将本次画面描述交给图片模型？',
        detail,
        buttons: ['生成图片', '取消'], defaultId: 1, cancelId: 1, noLink: true,
      });
      if (choice.response !== 0 || closing || win.isDestroyed()) return null;
    }
    return runtime.startImage(input, approval);
  });
}

async function confirmResearch(plan) {
  const queries = [...plan.officialQueries, plan.secondaryQuery].filter(Boolean);
  const detail = [
    ...(queries.length ? ['如需查找网址，子房会将以下公开检索词交给 Brave Search 或 Bing。\n' + queries.join('\n')] : []),
    ...(plan.direct.length ? ['子房会读取这些公开网页。\n' + plan.direct.join('\n')] : []),
    '子房在本机比对读取到的网页正文。' + (plan.compare ? '结果会标出参与核对的版本和条文。' : ''),
  ];
  const choice = await dialog.showMessageBox(win, {
    type: 'question', title: '联网检索', message: '允许子房读取公开来源？',
    detail: detail.join('\n\n'), buttons: ['检索并核对', '取消'], defaultId: 1, cancelId: 1, noLink: true,
  });
  return choice.response === 0 && !closing && !win.isDestroyed();
}

function startResearch(input) {
  return changeResources(async () => {
    const approval = runtime.prepareResearch(input);
    if (!await confirmResearch(approval.plan)) return null;
    return runtime.startResearch(input, approval);
  });
}

function importReplay() {
  return changeResources(async () => {
    if (replays.active || batches.active) throw Error('请先停止当前回放');
    const result = await dialog.showOpenDialog(win, {
      title: '导入会话 JSON',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: '会话 JSON', extensions: ['json'] }],
    });
    if (result.canceled || closing) return null;
    const index = await replays.import(result.filePaths);
    replayStartupError = '';
    return index;
  });
}

async function startReplay(selection, office = false) {
  const accepted = await changeResources(async () => {
    if (replays.active || batches.active) throw Error('已有回放在执行');
    const { input, issue, source } = replays.case(selection, office ? 'task' : 'chat');
    if (issue) throw Error(issue);
    const config = runtime.state.settings;
    const allowedTools = settingsServicesHost.preferences.state.preferences.tools;
    const turn = { mode: 'chat', messages: input, config, allowedTools };
    if (office) runtime.harness.prepare(turn);
    const route = office ? null : runtime.harness.prepareTurn(turn).research;
    if (route?.local) {
      if (!await confirmResearch(route.plan)) return null;
      return { done: replays.run(selection, { harness: runtime.harness, config, appVersion: version, allowedTools, setRunning: updatePower }) };
    }
    let files;
    if (office) {
      const selected = await dialog.showOpenDialog(win, {
        title: '为本轮回放选择原办公材料', properties: ['openFile', 'multiSelections'],
        filters: [{ name: '办公文件', extensions: [...extensions].map(extension => extension.slice(1)) }],
      });
      if (selected.canceled || closing) return null;
      files = selected.filePaths;
    }
    const choice = await dialog.showMessageBox(win, {
      type: 'question', title: '会话回放',
      message: office ? '用选定的材料执行本轮办公任务？' : '将这一轮的文字上下文发给当前模型？',
      detail: '「' + source.title + '」第 ' + source.round + ' 轮，共 ' + input.length +
        ' 条输入。目的地 ' + config.model + '（' + config.baseUrl + '）。原答复留在本机用于对照。' +
        (office ? '\n\n子房在独立目录中使用选定的 ' + files.length + ' 个文件副本。办公工具读取的内容会发给当前模型。' : ''),
      buttons: [office ? '允许并回放' : '发送并回放', '取消'], defaultId: 1, cancelId: 1, noLink: true,
    });
    if (choice.response !== 0 || closing || win.isDestroyed()) return null;
    if (config !== runtime.state.settings) throw Error('模型设置已更改，请重新确认');
    const task = office ? await stageReplayFiles(path.join(app.getPath('userData'), 'replay-runs'), files) : undefined;
    if (closing || win.isDestroyed() || config !== runtime.state.settings) {
      if (task) await fs.promises.rm(task.directory, { recursive: true, force: true });
      if (closing || win.isDestroyed()) return null;
      throw Error('模型设置已更改，请重新确认');
    }
    const done = replays.run(selection, { harness: runtime.harness, config, appVersion: version, task, allowedTools, setRunning: updatePower });
    return { done };
  });
  return accepted?.done ?? null;
}

async function startResearchReplay(selection) {
  if (!runtime.enabled('research')) throw Error('联网检索已在工具设置中关闭');
  const accepted = await changeResources(async () => {
    if (replays.active || batches.active) throw Error('已有回放在执行');
    const { input, issue } = replays.case(selection);
    if (issue) throw Error(issue);
    if (!await confirmResearch(planResearch(input.at(-1).text))) return null;
    return { done: replays.run(selection, {
      harness: runtime.harness, appVersion: version, research: true, setRunning: updatePower,
    }) };
  });
  return accepted?.done ?? null;
}

function revealOfficeReplay({ run, ...selection }) {
  const file = replays.officeLocation(selection, run);
  if (!file || !fs.existsSync(file) || fs.realpathSync(file) !== file) throw Error('本机回放成品已移动');
  shell.showItemInFolder(file);
}

async function startReplayBatch() {
  const accepted = await changeResources(async () => {
    if (replays.active || batches.active) throw Error('已有回放在执行');
    const plan = batches.plan(replays);
    if (!plan.eligible) throw Error('当前没有可批量重放的纯文本轮次');
    const config = runtime.state.settings;
    const choice = await dialog.showMessageBox(win, {
      type: 'question', title: '子房批量回放',
      message: '由子房执行全部 ' + plan.eligible + ' 个可回放轮次？',
      detail: '子房将把各轮的输入交给当前模型，并在本机配对原答复与子房答复。' +
        '\n\n配置的模型 ' + (config.model || '尚未配置') + '（' + config.baseUrl + '）。' +
        '\n待补上下文 ' + plan.blocked + ' 轮，待脱敏 ' + plan.redaction + ' 轮。',
      buttons: ['由子房开始批量回放', '取消'], defaultId: 1, cancelId: 1, noLink: true,
    });
    if (choice.response !== 0 || closing || win.isDestroyed()) return null;
    if (config !== runtime.state.settings) throw Error('模型设置已更改，请重新确认');
    const directory = path.join(app.getPath('userData'), 'replay-runs');
    const done = batches.run(replays, { harness: runtime.harness, config, appVersion: version, directory,
      allowedTools: settingsServicesHost.preferences.state.preferences.tools, setRunning: updatePower, update(status) {
        if (win && !win.isDestroyed()) win.webContents.send('zifang:event', { type: 'replay-batch', status });
      },
    });
    return { done };
  });
  return accepted?.done ?? null;
}

async function loadReplayFolder() {
  const directory = app.commandLine.getSwitchValue('zifang-replay-folder');
  if (!directory) return;
  try {
    const files = (await fs.promises.readdir(directory)).filter(file => /^conversations-\d+\.json$/.test(file))
      .sort().map(file => path.join(directory, file));
    await replays.import(files);
  } catch (error) {
    replayStartupError = error.message;
  }
}

function saveReplay({ threadId, round, notes }) {
  return changeResources(async () => {
    const report = replays.report({ threadId, round }, notes);
    const result = await dialog.showSaveDialog(win, {
      title: '保存所选轮次的对照结果',
      defaultPath: '子房会话回放.json',
      filters: [{ name: '回放报告', extensions: ['json'] }],
    });
    if (result.canceled || closing) return false;
    await fs.promises.writeFile(result.filePath, JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    return true;
  });
}

function locateArtifact({ sessionId, artifactId }, onlyImage = false) {
  const artifact = runtime.session(sessionId).artifacts?.find(file => file.id === artifactId);
  if (!artifact || onlyImage && artifact.kind !== 'image') throw Error('找不到生成的文件');
  const location = artifact.kind === 'image' ? runtime.imageLocation(artifact) : path.join(artifact.directory, officeName(artifact.name));
  if (!fs.existsSync(location) || !fs.lstatSync(location).isFile() || fs.realpathSync(location) !== location) {
    throw Error('成品文件已移动或移除');
  }
  return location;
}

function revealArtifact(selection) {
  shell.showItemInFolder(locateArtifact(selection));
}

async function previewImage(selection) {
  const location = locateArtifact(selection, true);
  const handle = await fs.promises.open(location, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maxImageBytes) throw Error('图片大小超出预览范围');
    const bytes = Buffer.alloc(stat.size);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== bytes.length) throw Error('图片未完整读取');
    checkPng(bytes);
    const image = nativeImage.createFromBuffer(bytes);
    if (image.isEmpty()) throw Error('无法预览此图片');
    const resized = image.getSize().width > 768 ? image.resize({ width: 768 }) : image;
    return resized.toDataURL();
  } finally {
    await handle.close();
  }
}

async function exportDocx({ sessionId, messageId }) {
  if (!runtime.enabled('word')) throw Error('Word 工具已关闭');
  const session = runtime.session(sessionId);
  if (runtime.runs.has(session.id) || (!messageId && session.status !== 'completed')) throw Error('请等待完整回复后导出');
  const responses = session.messages.filter(message => message.role === 'assistant' && message.text);
  const body = (messageId ? responses.find(message => message.id === messageId) : responses.at(-1))?.text;
  if (!body) throw Error('尚无可导出的内容');
  const result = await dialog.showSaveDialog(win, {
    defaultPath: '子房文稿.docx',
    filters: [{ name: 'Word', extensions: ['docx'] }],
  });
  if (!result.canceled) {
    fs.writeFileSync(result.filePath, require('./docx.cjs').makeDocx({ title: session.title, body }), { flag: 'wx' });
  }
  return runtime.public();
}

async function deleteConversation({ id }) {
  const session = runtime.session(id);
  if (runtime.runs.has(id)) throw Error('请先停止此会话');
  const choice = await dialog.showMessageBox(win, {
    type: 'warning', title: '删除会话', message: '删除「' + session.title + '」？',
    detail: '此操作会永久删除本机的会话记录。',
    buttons: ['删除', '取消'], defaultId: 1, cancelId: 1, noLink: true,
  });
  return choice.response === 0 && !closing ? runtime.deleteSession({ id }) : null;
}

function copyText({ text }) {
  if (typeof text !== 'string' || !text || text.length > 1000000) throw Error('没有可复制的内容');
  clipboard.writeText(text);
}

function openLink({ value }) {
  if (typeof value !== 'string' || value.length > 4096) throw Error('链接无效');
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw Error('链接类型不受支持');
  return shell.openExternal(url.href);
}

function canChangeModel() {
  if (replays.active || batches.active) throw Error('请先停止回放再保存模型设置');
}

app.whenReady().then(async () => {
  desktop = createDesktop(electron);
  const userData = app.getPath('userData');
  fs.mkdirSync(userData, { recursive: true, mode: 0o700 });
  const profile = fs.realpathSync(userData);
  settingsServicesHost = settingsServices({ profile, electron, window: () => win, runtime: () => runtime,
    migration: migrationCatalog, changeResources, startTask, updatePower, canChangeModel });
  runtime = new Runtime({
    file: path.join(profile, 'state.json'),
    preferences: settingsServicesHost.preferences,
    resolveModel: id => settingsServicesHost.models.find(id),
    findProject: id => migrationError ? undefined : migration?.project(id),
    importedSkills: () => migrationError ? [] : migration?.activeSkills() || [],
    settingsStore: new ModelSettingsStore(path.join(profile, 'model-settings.enc'), safeStorage),
    emit(event) {
      updatePower();
      if (event.type === 'turn-finished') settingsServicesHost.finished(event);
      if (win && !win.isDestroyed()) win.webContents.send('zifang:event', event);
    },
  });
  await runtime.restoreSettings();
  migration = new Migration(path.join(profile, 'migration.json'));
  try { await migration.load(); }
  catch { migrationError = '迁移目录无法读取，请先检查本机应用数据中的 migration.json'; }
  migrationScheduler = new MigrationScheduler(migration, runtime);
  if (!migrationError) migrationScheduler.start();
  await settingsServicesHost.ready();
  const engineDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'zifang-host-'));
  await runtime.initializeEngine(engineDirectory);
  await loadReplayFolder();
  if (process.env.ZIFANG_SMOKE === '1') console.log(JSON.stringify({ engine: runtime.public().engine, mainPID: process.pid }));
  win = new BrowserWindow({
    width: 1280, height: 840, minWidth: 760, minHeight: 600,
    title: '子房 Zifang', backgroundColor: '#f9f8f4',
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', event => event.preventDefault());
  win.webContents.session.setPermissionRequestHandler((_, __, callback) => callback(false));
  const handlers = {
    getState: () => runtime.public(),
    ...settingsServicesHost.handlers,
    ...Object.fromEntries(['createSession', 'selectSession', 'updateSession', 'sendMessage', 'stop', 'approve'].map(
      name => [name, value => runtime[name](value)])),
    chooseWorkspace, addAttachments, removeAttachment, exportDocx, startTask, startComputer, revealArtifact,
    startImage, previewImage, startResearch,
    imageRoute,
    hasLocalResearch: ({ mode, text, sessionId } = {}) => {
      if (!runtime.enabled('research') || typeof text !== 'string' || text.length > 40000) return false;
      const session = mode === 'task' && sessionId ? runtime.session(sessionId) : null;
      return researchForTurn({ mode, text, config: runtime.state.settings,
        task: session && { hasMaterials: !!session.attachments?.length },
      })?.local === true;
    },
    deleteSession: deleteConversation, copyText, openLink,
    saveSettings: args => changeResources(async () => {
      canChangeModel();
      return runtime.saveSettings(args);
    }),
    importReplay, startReplay, startResearchReplay, saveReplay, startReplayBatch, revealOfficeReplay,
    migrationIndex: () => migrationCatalog().index(),
    updateProject, chooseProjectDirectory, changeProjectFiles, revealProjectFile, startProjectSession,
    moveSessionProject: args => changeResources(() => runtime.moveSessionProject(args)),
    selectMigrationFiles, selectMigrationCli, openMigrationItem, executeMigrationTool, enableMigrationSchedule,
    discoverMigrationCodex: () => settingsServicesHost.handlers.discoverMigrationSource({ type: 'codex' }),
    commitMigration: args => changeResources(async () => {
      const result = await migrationCatalog().commit(args);
      migrationChanged();
      return result;
    }),
    startOfficeReplay: selection => startReplay(selection, true),
    replayIndex: args => ({ ...replays.index(args), startupError: replayStartupError }),
    replayBatchPlan: () => batches.plan(replays),
    revealReplayBatch: () => { if (batches.reportFile && fs.existsSync(batches.reportFile)) shell.showItemInFolder(batches.reportFile); },
    replayThread: args => replays.thread(args),
    replayPreview: args => replays.preview(args),
    stopReplay: () => { (batches.active ? batches.stop() : replays.stop())?.catch(() => {}); },
    computerStatus: () => desktop.status(),
    openComputerPrivacy: ({ kind }) => desktop.openPrivacy(kind),
  };
  for (const [name, handler] of Object.entries(handlers)) {
    ipcMain.handle('zifang:' + name, (event, args) => {
      if (!win || win.isDestroyed() || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) {
        throw Error('拒绝未授权调用');
      }
      return handler(args);
    });
  }
  win.loadFile(path.join(__dirname, '../renderer/index.html'));
});

app.on('activate', () => {
  if (computerSession) stopComputer();
  else if (win && !win.isDestroyed() && !closing) win.show();
});
app.on('before-quit', event => {
  if (closing || !runtime) return;
  event.preventDefault();
  closing = true;
  migrationScheduler?.stop();
  settingsServicesHost?.close();
  migrationAbort?.abort();
  for (const run of runtime.runs.values()) run.controller.abort();
  Promise.allSettled([batches.stop(), replays.stop(), runtime.harness.close(), ...[...runtime.runs.values()].map(run => run.done)]).finally(() => {
    if (blocker !== undefined) powerSaveBlocker.stop(blocker);
    app.quit();
  });
});
app.on('window-all-closed', () => app.quit());
