'use strict';

(() => {
  const element = id => document.getElementById(id);
  const api = window.zifang;
  const dialog = element('migrationDialog');
  const status = element('migrationStatus');
  const items = element('migrationItems');
  const categories = { project: '项目', task: '任务', schedule: '定时任务', mcp: 'MCP', cli: 'CLI' };
  const scopes = { user: '用户级', project: '项目级', system: '系统级' };
  let entries = [];
  let currentTool;
  let busy = false;
  const sidebar = element('migrationSidebar');
  const expandedProjects = new Map();
  const expandedTasks = new Set();
  let sidebarVersion = 0;
  let sidebarIndex = [];
  let sidebarSessions = [];
  let sidebarSessionId;
  let sidebarSessionKey = '';

  window.zifangIndexedThreads = () => sidebarIndex.filter(item => item.kind === 'task');
  window.updateZifangSidebarSessions = (sessions, activeId) => {
    const summary = sessions.map(({ id, title, projectId, importedId, archived, mode }) =>
      ({ id, title, projectId, importedId, archived, mode }));
    const key = JSON.stringify([activeId, summary]);
    if (sidebarSessionKey === key) return;
    sidebarSessions = summary;
    sidebarSessionId = activeId;
    sidebarSessionKey = key;
    renderSidebar(sidebarIndex);
  };

  function originalTaskUrl(item) {
    return /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(item.chatgptConversationId || '') ?
      'https://chatgpt.com/c/' + item.chatgptConversationId : '';
  }

  async function openTask(item) {
    const original = originalTaskUrl(item);
    if (item.chatgptSidebarTask && !item.messageCount && original) return api.openLink({ value: original });
    const result = await api.openMigrationItem({ id: item.id });
    if (!result) return;
    accept(result.state);
    if (result.prompt) draftText.set(result.sessionId, result.prompt);
    dialog.close();
    activate(result.sessionId);
    if (result.note) notice(result.note, true);
  }

  function renderSidebar(index) {
    const hasLayout = index.some(item => item.kind === 'project' && item.desktopSidebar);
    const olderFolder = item => hasLayout && !item.desktopSidebar && !item.chatgptProjectId && item.cwd &&
      ['本机 Codex', '本机 ChatGPT'].includes(item.source);
    const byRank = key => (a, b) => (a[key] ?? Infinity) - (b[key] ?? Infinity);
    const projects = index.filter(item => item.kind === 'project' && !olderFolder(item)).sort(byRank('desktopProjectOrder'));
    const opened = new Set(sidebarSessions.map(session => session.importedId).filter(Boolean));
    const imported = index.filter(item => item.kind === 'task' && !opened.has(item.id)).sort(byRank('desktopTaskOrder'));
    const sessions = sidebarSessions.filter(item => !item.archived).map(item => ({ ...item, kind: 'session' }));
    const tasks = [...sessions, ...imported];
    const byProject = new Map();
    const projectIds = new Set(projects.map(item => item.id));
    for (const task of tasks) {
      if (!projectIds.has(task.projectId)) continue;
      if (!byProject.has(task.projectId)) byProject.set(task.projectId, []);
      byProject.get(task.projectId).push(task);
    }
    sidebar.hidden = !projects.length;
    const scrollHost = element('historyScroll');
    const scroll = scrollHost.scrollTop;
    sidebar.replaceChildren();
    if (sidebar.hidden) return;
    const row = (label, glyph, handler) => {
      const item = el('button', 'thread migration-sidebar-row');
      item.type = 'button';
      item.title = label;
      item.append(icon(glyph), el('span', '', label));
      item.onclick = run(handler);
      return item;
    };
    const taskRow = task => {
      const native = task.kind === 'session';
      const button = row(task.title, native && task.mode !== 'task' ? 'chat' : 'task',
        () => native ? selectSession(task.id) : openTask(task));
      if (native && task.id === sidebarSessionId) button.setAttribute('aria-current', 'true');
      return button;
    };
    for (const project of projects) {
      const children = byProject.get(project.id) || [];
      const details = el('details', 'migration-sidebar-project');
      const summary = el('summary', 'thread migration-sidebar-row');
      const title = el('button', 'project-sidebar-link', project.title);
      title.type = 'button';
      title.onclick = event => {
        event.preventDefault();
        event.stopPropagation();
        return run(() => window.openZifangProject(project.id))();
      };
      summary.append(icon('files'), title);
      if (children.length) summary.append(el('small', '', String(children.length)));
      summary.append(icon('chevron'));
      summary.title = project.title;
      const initiallyOpen = expandedProjects.get(project.id) ?? (project.desktopSidebar && children.length > 0);
      details.open = !!initiallyOpen;
      details.ontoggle = () => { if (details.isConnected) expandedProjects.set(project.id, details.open); };
      details.append(summary);
      const content = el('div', 'migration-sidebar-children');
      for (const task of children.slice(0, 5)) content.append(taskRow(task));
      if (children.length > 5) {
        const extra = el('div');
        extra.hidden = !expandedTasks.has(project.id);
        let rendered = false;
        const renderExtra = () => {
          if (!rendered && !extra.hidden) {
            for (const task of children.slice(5)) extra.append(taskRow(task));
            rendered = true;
          }
        };
        const toggle = row(extra.hidden ? '展开显示' : '收起', 'chevron', () => {
          extra.hidden = !extra.hidden;
          if (extra.hidden) expandedTasks.delete(project.id); else expandedTasks.add(project.id);
          toggle.querySelector('span').textContent = extra.hidden ? '展开显示' : '收起';
          toggle.setAttribute('aria-expanded', String(!extra.hidden));
          renderExtra();
        });
        toggle.setAttribute('aria-expanded', String(!extra.hidden));
        renderExtra();
        content.append(extra, toggle);
      }
      details.append(content);
      sidebar.append(details);
    }
    scrollHost.scrollTop = scroll;
  }

  async function refreshSidebar() {
    const version = ++sidebarVersion;
    try {
      const index = await api.migrationIndex();
      if (version === sidebarVersion) {
        sidebarIndex = index;
        renderSidebar(index);
        window.onZifangProjectIndex?.(index);
      }
    } catch {
      // The migration dialog surfaces catalog errors; ordinary chats remain usable.
    }
  }

  if (api) {
    api.onEvent(event => { if (event.type === 'migration-change') void refreshSidebar(); });
    void refreshSidebar();
  }

  function action(handler) {
    return async () => {
      if (busy) return;
      if (!api) { status.textContent = '请在桌面版使用迁移导入'; return; }
      busy = true;
      status.textContent = '处理中…';
      try {
        const note = await handler();
        status.textContent = note || '';
      } catch (error) {
        status.textContent = error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, '');
      } finally { busy = false; }
    };
  }

  function button(title, handler) {
    const control = document.createElement('button');
    control.type = 'button';
    control.className = 'quiet-button';
    control.textContent = title;
    control.onclick = action(handler);
    return control;
  }

  function hideOutput() {
    currentTool = undefined;
    element('migrationOutput').hidden = true;
  }

  function showOutput(item, output) {
    if (!output) return;
    const result = element('migrationToolResult');
    const names = element('migrationToolName');
    currentTool = undefined;
    names.replaceChildren();
    const tools = output.tools || [];
    element('migrationOutput').hidden = false;
    for (const id of ['migrationToolPicker', 'migrationCallTool', 'migrationArgsLabel']) element(id).hidden = !tools.length;
    if (!tools.length) {
      result.textContent = output.result || [output.stdout, output.stderr, output.exitCode === undefined ? '' : '退出码 ' + output.exitCode].filter(Boolean).join('\n') || '执行完成';
      return;
    }
    currentTool = item.id;
    for (const { name } of tools) names.append(new Option(name, name));
    const showHelp = () => {
      const tool = tools.find(tool => tool.name === names.value);
      result.textContent = [tool.description, tool.schema].filter(Boolean).join('\n\n');
      element('migrationArgs').value = '{}';
    };
    names.onchange = showHelp;
    showHelp();
  }

  function itemActions(row, item) {
    if (item.kind === 'project' && /^g-p-[a-f0-9]{32}$/iu.test(item.chatgptProjectId || '')) {
      row.append(button('打开原项目', () =>
        api.openLink({ value: 'https://chatgpt.com/g/' + item.chatgptProjectId + '/project' })));
    }
    if (['task', 'project', 'schedule'].includes(item.kind)) {
      const metadataOnly = item.chatgptSidebarTask && !item.messageCount && originalTaskUrl(item);
      row.append(button(item.kind === 'project' ? '打开项目' : metadataOnly ? '打开原任务' : '打开会话',
        () => item.kind === 'project' ? window.openZifangProject(item.id) : openTask(item)));
    }
    if (item.kind === 'schedule') {
      row.append(button(item.enabled ? '暂停' : '启用定时', async () => {
        const updated = await api.enableMigrationSchedule({ id: item.id, enabled: !item.enabled });
        if (updated) { entries = updated; render(); }
      }));
    }
    if (['mcp', 'cli'].includes(item.kind) && !item.sourceDisabled && !item.missingConfig && !item.userDisabled) {
      row.append(button(item.kind === 'mcp' ? '查看工具' : '运行 CLI', async () => {
        showOutput(item, await api.executeMigrationTool({ id: item.id }));
      }));
    }
  }

  function render() {
    const query = element('migrationSearch').value.trim().toLowerCase();
    const category = element('migrationKind').value;
    const projects = new Map(entries.filter(item => item.kind === 'project').map(item => [item.id, item.title]));
    const matched = entries.filter(item => categories[item.kind] && (category === 'all' || item.kind === category) &&
      (item.title + ' ' + item.source + ' ' + (item.cwd || '')).toLowerCase().includes(query));
    items.replaceChildren();
    for (const item of matched) {
      const row = document.createElement('li');
      const content = document.createElement('div');
      content.className = 'migration-item-label';
      const title = document.createElement('strong');
      title.textContent = item.title;
      const detail = document.createElement('small');
      detail.textContent = [categories[item.kind], scopes[item.scope], item.source, projects.get(item.projectId), item.chatgptProjectId && '云端项目',
        item.folders?.length > 1 ? item.folders.join('、') : item.cwd,
        item.command && [item.command, ...item.args].join(' '), item.url, item.rule,
        item.sourceDisabled && '来源已停用', item.missingConfig && '需要连接配置', item.userDisabled && '已暂停',
        item.chatgptSidebarTask && !item.messageCount && '侧栏任务标题 · 正文在 ChatGPT',
        item.contextLimited && '文字记录含缺失的工具或附件上下文',
        item.nextRun && '下一次 ' + new Date(item.nextRun).toLocaleString(), item.lastStatus,
      ].filter(Boolean).join(' · ');
      content.append(title, detail);
      row.append(content);
      itemActions(row, item);
      items.append(row);
    }
    if (!matched.length) {
      const empty = document.createElement('li');
      empty.textContent = '没有符合条件的资源';
      items.append(empty);
    }
  }

  window.openZifangImportedTask = openTask;
  window.openMigrationLibrary = kind => action(async () => {
    showDialog('migrationDialog');
    entries = await api.migrationIndex();
    element('migrationKind').value = kind || 'all';
    element('migrationSearch').value = '';
    hideOutput();
    render();
  })();
  element('migrationBack').onclick = () => window.openSettingsHub('import');
  element('migrationKind').onchange = render;
  element('migrationSearch').oninput = render;
  element('migrationCallTool').onclick = action(async () => {
    if (!currentTool) return;
    const value = await api.executeMigrationTool({ id: currentTool, name: element('migrationToolName').value, input: element('migrationArgs').value });
    if (value) element('migrationToolResult').textContent = value.result;
  });
})();
