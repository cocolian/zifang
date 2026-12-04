'use strict';

(() => {
  const api = window.zifang;
  if (!api) return;

  const view = $('projectView');
  const editor = $('projectEditor');
  let items = [];
  let currentId;
  let editingId;
  let tab = 'chats';
  let opened = 0;

  const projects = () => items.filter(item => item.kind === 'project');
  const project = id => projects().find(item => item.id === id);
  const fileName = file => file.split('/').at(-1);
  const cloudProject = id => /^g-p-[a-f0-9]{32}$/iu.test(id || '');
  const control = (label, action, style = 'quiet-button') => {
    const button = el('button', style, label);
    button.type = 'button';
    button.onclick = run(action);
    return button;
  };

  function closeProject() {
    opened++;
    currentId = undefined;
    view.hidden = true;
    $('main').classList.remove('project-open');
  }

  async function showProject(id) {
    const request = ++opened;
    const refreshed = await api.migrationIndex();
    if (request !== opened) return;
    items = refreshed;
    if (!project(id)) throw Error('找不到此项目');
    currentId = id;
    tab = 'chats';
    for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close();
    $('main').classList.add('project-open');
    view.hidden = false;
    notice('');
    if (smallScreen.matches) setSidebar(false);
    renderProject();
    view.scrollTop = 0;
    $('projectTitle').focus();
  }

  function openEditor(item) {
    editingId = item?.id;
    $('projectEditorTitle').textContent = item ? '项目设置' : '新建项目';
    $('projectName').value = item?.title || '';
    $('projectInstructions').value = item?.projectOptions?.instructions || '';
    $('projectInstructionField').hidden = !item;
    setError('projectEditorError');
    showDialog('projectEditor');
    $('projectName').focus();
  }

  async function start(item, mode, useDirectory = false) {
    if (state.tools?.[mode] === false) throw Error('此模式已在工具设置中关闭');
    const next = await api.startProjectSession({ id: item.id, mode, useDirectory });
    accept(next);
    activate(next.activeSessionId);
    prompt.focus();
  }

  function showChatList(item, panel) {
    const sessions = orderedSessions();
    const imported = new Set(state.sessions.map(session => session.importedId).filter(Boolean));
    const direct = sessions.filter(session => session.projectId === item.id && !session.archived);
    const pending = items.filter(row => row.kind === 'task' && row.projectId === item.id && !imported.has(row.id))
      .sort((a, b) => (a.desktopTaskOrder ?? Infinity) - (b.desktopTaskOrder ?? Infinity));
    const list = el('div', 'project-list');
    const conversation = (title, subtitle, open) => {
      const label = el('span', 'project-row-text');
      label.append(el('strong', '', title), el('small', '', subtitle));
      const row = control('', open, 'project-list-button');
      row.append(icon('chat'), label, icon('chevron'));
      return row;
    };
    for (const session of direct) list.append(conversation(titleOf(session), modes[session.mode].name,
      () => selectSession(session.id)));
    for (const task of pending) {
      const origin = task.chatgptSidebarTask && !task.messageCount ? '打开 ChatGPT 原会话' :
        task.messageCount ? '已导入会话' : '本机任务';
      list.append(conversation(task.title, origin, () => window.openZifangImportedTask(task)));
    }
    panel.append(list);
    if (!list.children.length) {
      panel.append(el('p', 'project-empty', '项目里的聊天和办公会话会出现在这里。'));
    }
  }

  async function updateSources(request) {
    const updated = await request;
    if (!updated || currentId !== updated.id) return;
    items = items.map(item => item.id === updated.id ? updated : item);
    renderProject();
  }

  function showSources(item, panel) {
    const options = item.projectOptions || {};
    const directory = el('div', 'project-source');
    const location = el('div', 'project-row-text');
    location.append(el('strong', '', '办公目录'),
      el('small', '', options.directory || item.cwd || '选择一个本机文件夹供项目办公使用'));
    const actions = el('div', 'project-actions');
    actions.append(control(options.directory ? '更换目录' : '选择目录',
      () => updateSources(api.chooseProjectDirectory({ id: item.id }))));
    if (options.directory) {
      actions.append(control('从目录开始办公', () => start(item, 'task', true)),
        control('取消关联', () => updateSources(api.chooseProjectDirectory({ id: item.id, clear: true }))));
    }
    directory.append(icon('files'), location, actions);

    const material = el('div', 'project-source');
    const label = el('div', 'project-row-text');
    label.append(el('strong', '', '办公文件'), el('small', '', '新办公会话可使用这些文件的副本'));
    material.append(icon('paperclip'), label, control('添加文件', () => updateSources(api.changeProjectFiles({ id: item.id }))));
    const files = el('div', 'project-list');
    for (const file of options.files || []) {
      const row = el('div', 'project-source project-file');
      const title = el('span', 'project-row-text', fileName(file));
      title.title = file;
      row.append(title, control('定位', () => api.revealProjectFile({ id: item.id, file })),
        control('移除', () => updateSources(api.changeProjectFiles({ id: item.id, remove: file }))));
      files.append(row);
    }
    const instructions = el('div', 'project-source');
    const summary = el('div', 'project-row-text');
    summary.append(el('strong', '', '项目指令'),
      el('small', '', options.instructions ? '用于本项目的聊天与办公' : '为本项目设置回答和成品要求'));
    instructions.append(icon('settings'), summary, control('编辑指令', () => openEditor(item)));
    panel.append(directory, material, files, instructions);
    if (cloudProject(item.chatgptProjectId)) {
      const cloud = el('div', 'project-source');
      const info = el('div', 'project-row-text');
      info.append(el('strong', '', 'ChatGPT 来源'), el('small', '', '可从导出文件补入原会话正文'));
      cloud.append(icon('arrow'), info,
        control('选择导出', () => window.openChatgptProjectImport(true)));
      panel.append(cloud);
    }
  }

  function renderProject() {
    const item = project(currentId);
    if (!item) return;
    const card = el('div', 'project-shell');
    const heading = el('header', 'project-hero');
    const title = el('h1', '', item.title);
    title.id = 'projectTitle';
    title.tabIndex = -1;
    const headingInfo = el('div', 'project-identity');
    headingInfo.append(el('span', 'project-mark'), title);
    headingInfo.firstChild.append(icon('files'));
    const actions = el('div', 'project-actions');
    actions.append(control('聊天', () => start(item, 'chat'), 'primary-button'),
      control('办公任务', () => start(item, 'task')),
      control('项目设置', () => openEditor(item)));
    if (cloudProject(item.chatgptProjectId)) actions.append(control('在 ChatGPT 打开', () =>
      api.openLink({ value: 'https://chatgpt.com/g/' + item.chatgptProjectId + '/project' })));
    heading.append(headingInfo, actions);
    const routes = el('nav', 'project-tabs');
    routes.setAttribute('aria-label', '项目内容');
    for (const [id, label] of [['chats', '会话'], ['sources', '资料']]) {
      const button = control(label, () => {
        tab = id;
        renderProject();
        view.querySelector('[aria-pressed="true"]')?.focus();
      }, 'project-tab');
      button.setAttribute('aria-pressed', String(tab === id));
      routes.append(button);
    }
    const panel = el('section', 'project-board');
    panel.setAttribute('aria-label', tab === 'chats' ? '项目会话' : '项目资料');
    if (tab === 'chats') showChatList(item, panel);
    else showSources(item, panel);
    card.append(heading, routes, panel);
    view.replaceChildren(card);
  }

  function showMovePicker(session) {
    const select = $('sessionProjectSelect');
    const available = projects();
    select.replaceChildren(new Option('移出项目', ''), ...available.map(item => new Option(item.title, item.id)));
    select.value = available.some(item => item.id === session.projectId) ? session.projectId : '';
    $('sessionProjectField').hidden = session.archived || (!available.length && !session.projectId);
    $('sessionProjectSave').disabled = busy(session);
    $('sessionProjectSave').onclick = () => updateOptions(async () => {
      accept(await api.moveSessionProject({ id: session.id, projectId: select.value || null }));
      notice(select.value ? '会话已移到项目' : '会话已移出项目', true);
      return true;
    });
  }

  $('projectEditorForm').onsubmit = async event => {
    event.preventDefault();
    const submit = $('saveProject');
    if (submit.disabled) return;
    submit.disabled = true;
    setError('projectEditorError');
    try {
      const item = await api.updateProject({ id: editingId, title: $('projectName').value,
        instructions: $('projectInstructions').value });
      editor.close();
      await showProject(item.id);
    } catch (error) {
      if (editor.open) setError('projectEditorError', error);
      else caught(error);
    } finally { submit.disabled = false; }
  };
  $('projectIndexActions').hidden = false;
  $('newProject').onclick = () => openEditor();
  $('importProject').onclick = () => window.openChatgptProjectImport();
  $('sessionProjectLink').onclick = run(() => showProject(active()?.projectId));

  window.openZifangProject = showProject;
  window.dismissZifangProject = closeProject;
  window.prepareZifangMovePicker = showMovePicker;
  window.zifangProjectTitle = id => project(id)?.title;
  window.onZifangProjectIndex = next => {
    items = next;
    if (currentId) {
      if (project(currentId)) renderProject();
      else closeProject();
    }
    scheduleRender();
  };
})();
