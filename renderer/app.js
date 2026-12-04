'use strict';

const $ = id => document.getElementById(id);
const bridge = window.zifang;
const preview = !bridge;
const app = $('application');
const prompt = $('prompt');
const viewport = $('content');
const smallScreen = matchMedia('(max-width: 820px)');
const systemDark = matchMedia('(prefers-color-scheme: dark)');
const draftText = new Map();
const modes = {
  chat: {
    name: '聊天', icon: 'chat', title: '今天想完成什么？',
    description: '聊聊想法，或从一份办公材料开始。',
    placeholder: '和子房聊聊…', note: '涉及公开法规版本或官方文档时，子房会按需核对原文。',
    action: '发送消息',
  },
  task: {
    name: '办公任务', icon: 'task', title: '把下一件事交给子房',
    description: '添加文件或选择工作目录，然后描述要处理的材料。',
    placeholder: '描述任务目标、材料和需要交付的成品…', note: '开始前会确认可访问的文件和模型服务。',
    action: '开始办公任务',
  },
  research: {
    name: '联网检索', icon: 'search', title: '想核对什么？',
    description: '优先读取官方原文，返回可打开的出处和正文摘录。',
    placeholder: '输入公开检索词、法规名或官方原文网址…',
    note: '提交前可以查看公开检索词和网址。', action: '开始联网检索',
  },
  image: {
    name: '生成图片', icon: 'file', title: '想生成什么图片？',
    description: '描述画面，生成可保存的 PNG。',
    placeholder: '描述图片的主题、构图或物体数量…', note: '简单几何图在本机绘制，其他图片使用配置的图片模型。',
    action: '生成图片',
  },
  computer: {
    name: '电脑操作', icon: 'screen', title: '要在电脑上做什么？',
    description: '打开要操作的页面或应用，再告诉子房要完成什么。',
    placeholder: '描述要查看的内容或要执行的操作…', note: '主屏幕截图发送到当前模型 · ⌘⌥⇧Esc 停止',
    action: '开始电脑操作',
  },
};
const suggestions = {
  chat: [
    ['task', '会议纪要', 'task', '请根据提供的会议材料整理会议纪要，产出 Word 文件。按结论、行动项和待确认事项组织，并为关键结论标注出处。'],
    ['file', '处理表格', 'task', '请核对 Excel 的关键数据。说明需要修改的单元格和理由，保存一份保留原有格式的新版表格。'],
    ['chat', '起草邮件', 'chat', '帮我起草一封工作邮件。请先问我收件人、发信目的和需要对方采取的行动。'],
    ['search', '核对官方原文', 'research', '核对《中华人民共和国保守国家秘密法》2024 年版的“工作秘密”是否新增。'],
  ],
  task: [
    ['task', '从材料整理纪要', 'task', '请根据提供的会议材料生成带出处的 Word 纪要，并整理行动项。'],
    ['file', '核对工作簿', 'task', '请核对表格中的关键数据与公式，按工作表名称和单元格列出发现。'],
    ['files', '制作工作汇报', 'task', '请根据已有资料制作一份可编辑的 PowerPoint 工作汇报，引用关键数据的来源。'],
  ],
  image: [
    ['file', '绘制数量图', 'image', '生成一张有 8 个星星的图。'],
  ],
  research: [
    ['search', '核对法规版本', 'research', '核对《中华人民共和国保守国家秘密法》2024 年版的“工作秘密”是否新增。'],
  ],
  computer: [
    ['screen', '查看当前页面', 'computer', '请查看主屏幕并概括当前页面上可见的内容。'],
  ],
};
const menus = [['modelToggle', 'modelMenu'], ['addToggle', 'addMenu'], ['modeToggle', 'modeMenu'],
  ['railMore', 'railMoreMenu'], ['recentFilter', 'recentFilterMenu']];
let historyFilter = 'all';
const runningStates = new Set(['running', 'waiting', 'stopping']);
const desktopOnly = '请在子房桌面客户端使用这项功能。';

let state = { sessions: [], settings: {}, activeSessionId: null };
let visibleId = null;
let draftMode = 'chat';
let sessionOptionsId = null;
let computerStatus;
let pending = false;
let initialized = false;
let generation = 0;
let frame = 0;
let toastTimer;
let sidebarCollapsed = localStorage.getItem('zifang.sidebar') === 'collapsed';
let overlayOpen = false;
let theme = localStorage.getItem('zifang.theme') || 'system';
let lastView = Symbol();
let lastHistory = '';
let lastMessages = '';
let lastActionMode = '';
let followBottom = true;

const sessionById = id => state.sessions.find(item => item.id === id);
const active = () => sessionById(visibleId);
const mode = () => active()?.mode || draftMode;
const draftKey = () => visibleId || 'new:' + draftMode;
const busy = session => runningStates.has(session?.status);
const titleOf = session => session?.title || '新会话';

function el(tag, className, value) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (value !== undefined) node.textContent = value;
  return node;
}

function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.classList.add('icon');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(svg.namespaceURI, 'use');
  use.setAttribute('href', '#i-' + name);
  svg.append(use);
  return svg;
}

function iconButton(name, label, className = '') {
  const button = el('button', 'icon-button ' + className);
  button.type = 'button';
  button.title = label;
  button.setAttribute('aria-label', label);
  button.append(icon(name));
  return button;
}

function notice(message, temporary = false) {
  clearTimeout(toastTimer);
  $('notice').textContent = message;
  $('notice').classList.toggle('hidden', !message);
  if (temporary) toastTimer = setTimeout(() => notice(''), 3800);
}

function errorText(error) {
  return String(error?.message || error).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '');
}

function caught(error) {
  notice(errorText(error));
}

function run(action) {
  return (...args) => Promise.resolve().then(() => action(...args)).catch(caught);
}

function setError(id, error) {
  $(id).textContent = error ? errorText(error) : '';
  $(id).classList.toggle('hidden', !error);
}

function applyTheme() {
  if (window.applyClientAppearance?.()) return;
  document.documentElement.dataset.theme = theme === 'dark' || theme === 'system' && systemDark.matches ? 'dark' : 'light';
}

function updateSidebar() {
  const hidden = smallScreen.matches ? !overlayOpen : sidebarCollapsed;
  app.classList.toggle('rail-hidden', !smallScreen.matches && sidebarCollapsed);
  app.classList.toggle('mobile-open', smallScreen.matches && overlayOpen);
  $('sidebar').inert = hidden;
  $('showSidebar').setAttribute('aria-expanded', String(!hidden));
}

function setSidebar(open, focus = false) {
  if (smallScreen.matches) {
    overlayOpen = open;
  } else {
    sidebarCollapsed = !open;
    localStorage.setItem('zifang.sidebar', open ? 'open' : 'collapsed');
  }
  updateSidebar();
  if (focus) $(open ? 'hideSidebar' : 'showSidebar').focus();
}

function activate(id, nextMode = 'chat') {
  window.dismissZifangProject?.();
  generation++;
  visibleId = id;
  draftMode = nextMode;
  prompt.value = draftText.get(draftKey()) || '';
  notice('');
  scheduleRender();
  if (mode() === 'computer') refreshComputerStatus();
}

function accept(next) {
  if (!next?.sessions) return;
  state = next;
  if (visibleId && !active()) activate(null);
  scheduleRender();
}

function previewCall(name, args) {
  const s = sessionById(args?.sessionId || args?.id);
  switch (name) {
    case 'createSession': {
      const id = crypto.randomUUID();
      state.sessions.unshift({ id, title: '新会话', mode: args.mode, messages: [], events: [], updatedAt: Date.now() });
      state.activeSessionId = id;
      break;
    }
    case 'selectSession':
      state.activeSessionId = args.id;
      break;
    case 'sendMessage':
      if (!s.messages.length && !s.titled) s.title = args.text.replace(/\s+/g, ' ').slice(0, 48);
      s.updatedAt = Date.now();
      s.messages.push({ id: crypto.randomUUID(), role: 'user', text: args.text },
        { id: crypto.randomUUID(), role: 'assistant', text: '这是浏览器界面预览。请在子房桌面客户端连接模型，开始正式会话。' });
      break;
    case 'updateSession':
      Object.assign(s, args);
      if (args.title) s.titled = true;
      break;
    case 'deleteSession':
      if (!window.confirm('删除这条预览会话？')) return null;
      state.sessions = state.sessions.filter(item => item !== s);
      break;
    default:
      throw Error(desktopOnly);
  }
  return state;
}

async function invoke(name, args) {
  const next = bridge ? await bridge[name](args) : previewCall(name, args);
  accept(next);
  return next;
}

function scheduleRender() {
  if (!frame) frame = requestAnimationFrame(render);
}

function orderedSessions() {
  return [...state.sessions].sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) ||
    (b.updatedAt || 0) - (a.updatedAt || 0));
}

function indexedThreads() {
  const opened = new Set(state.sessions.map(session => session.importedId).filter(Boolean));
  return (window.zifangIndexedThreads?.() || []).filter(item => !opened.has(item.id));
}

function renderHistory() {
  const sessions = orderedSessions();
  window.updateZifangSidebarSessions?.(sessions, visibleId);
  const native = sessions.filter(item => !item.archived)
    .map(session => ({ session, pinned: !!session.pinned, updatedAt: session.updatedAt || 0, mode: session.mode }));
  const migrated = indexedThreads()
    .map(item => ({ item, pinned: false, updatedAt: item.sourceUpdatedAt || 0, mode: 'chat' }));
  const list = [...native, ...migrated]
    .filter(row => historyFilter === 'all' || (historyFilter === 'pinned' ? row.pinned : row.mode === historyFilter))
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt);
  const signature = JSON.stringify([historyFilter, visibleId, list.map(({ session, item, pinned, updatedAt, mode }) =>
    [session?.id || item.id, session?.title || item?.title, pinned, session && busy(session), updatedAt, mode])]);
  if (signature === lastHistory) return;
  lastHistory = signature;
  const history = $('history');
  const scrollHost = $('historyScroll');
  const scroll = scrollHost.scrollTop;
  history.replaceChildren();
  if (!list.length) history.append(el('p', 'empty', historyFilter === 'all' ? '还没有会话' : '没有符合筛选条件的会话'));

  for (const { session, item, pinned, mode } of list) {
    const row = el('div', 'history-row');
    const active = !!session && session.id === visibleId;
    row.classList.toggle('active', active);
    const thread = el('button', 'thread');
    thread.type = 'button';
    thread.title = session ? titleOf(session) : item.title;
    if (active) thread.setAttribute('aria-current', 'true');
    thread.append(icon(pinned ? 'pin' : modes[mode]?.icon || 'chat'), el('span', '', thread.title));
    if (session && busy(session)) thread.title += ' · 执行中';
    thread.onclick = run(() => session ? selectSession(session.id) : window.openZifangImportedTask(item));
    row.append(thread);
    if (session) {
      const more = iconButton('more', '会话选项 · ' + titleOf(session), 'history-menu');
      more.onclick = () => openSessionOptions(session.id);
      row.append(more);
    }
    history.append(row);
  }
  scrollHost.scrollTop = scroll;
}

function artifactButton(session, file, includeTitle = false) {
  const button = el('button', 'artifact-file');
  button.type = 'button';
  const mark = el('span', 'file-icon');
  mark.append(icon('file'));
  const label = el('span', 'file-label');
  label.append(el('strong', 'file-name', file.name));
  if (includeTitle) label.append(el('small', 'file-source', titleOf(session)));
  button.append(mark, label, icon('arrow'));
  button.title = '在 Finder 中显示';
  button.onclick = run(async () => {
    try {
      await invoke('revealArtifact', { sessionId: session.id, artifactId: file.id });
    } catch (error) {
      if ($('libraryDialog').open) setError('libraryError', error);
      else throw error;
    }
  });
  return button;
}

function artifactNode(session, file) {
  const button = artifactButton(session, file);
  if (file.kind !== 'image' || !bridge) return button;
  const figure = el('figure', 'image-artifact');
  const image = el('img', 'hidden');
  image.alt = '子房生成的图片';
  image.loading = 'lazy';
  figure.append(image, button);
  void bridge.previewImage({ sessionId: session.id, artifactId: file.id }).then(value => {
    if (figure.isConnected && typeof value === 'string' && value.startsWith('data:image/png;base64,')) {
      image.src = value;
      image.classList.remove('hidden');
    }
  }).catch(() => {});
  return figure;
}

function messageNode(session, message, waiting) {
  const user = message.role === 'user';
  const row = el('article', 'message ' + (user ? 'user' : 'assistant'));
  row.setAttribute('aria-label', user ? '你的消息' : '子房的回复');
  if (user) {
    row.textContent = message.text;
    return row;
  }
  const mark = el('span', 'reply-mark', '子');
  mark.setAttribute('aria-hidden', 'true');
  const section = el('div', 'reply-content');
  if (message.text) {
    const reply = el('div', 'reply-body');
    appendMarkdown(reply, message.text, run(value => {
      if (preview) window.open(value, '_blank', 'noopener,noreferrer');
      else return invoke('openLink', { value });
    }));
    appendResearchSources(reply, message.evidence, run(value => invoke('openLink', { value })));
    section.append(reply);
    if (!waiting) {
      const actions = el('div', 'reply-actions');
      const copy = iconButton('copy', '复制回复');
      copy.onclick = run(async () => {
        if (preview) await navigator.clipboard.writeText(message.text);
        else await invoke('copyText', { text: message.text });
        const use = copy.querySelector('use');
        use.setAttribute('href', '#i-check');
        setTimeout(() => use.setAttribute('href', '#i-copy'), 1200);
        notice('已复制回复', true);
      });
      actions.append(copy);
      if (!preview) {
        const word = iconButton('file', '导出为 Word');
        word.disabled = busy(session);
        word.onclick = run(() => invoke('exportDocx', { sessionId: session.id, messageId: message.id }));
        actions.append(word);
      }
      section.append(actions);
    }
  }
  if (waiting) {
    const latest = session.events?.findLast(event => event.messageId === message.id)?.text;
    const label = session.status === 'stopping' ? '正在停止…' :
      latest || (message.text ? '正在继续生成…' : session.mode === 'chat' ? '正在等待模型回复…' : '子房正在执行…');
    const status = el('div', 'run-state', label);
    status.setAttribute('role', 'status');
    section.append(status);
  }
  if (!message.text && !waiting && session.status === 'completed') section.append(el('p', 'empty', '任务已结束，未生成文字回复。'));
  row.append(mark, section);
  return row;
}

function renderMessages(session) {
  const current = [session?.id, session?.status, session?.messages, session?.events, session?.artifacts];
  const signature = JSON.stringify(current);
  if (signature === lastMessages) return;
  lastMessages = signature;
  const messages = $('messages');
  const activityOpen = messages.querySelector('details')?.open;
  const any = !!(session?.messages.length || session?.events?.length || session?.artifacts?.length);
  $('main').classList.toggle('is-empty', !any);
  $('welcome').classList.toggle('hidden', any);
  messages.classList.toggle('hidden', !any);
  messages.replaceChildren();
  if (!any) return;
  for (const [index, message] of session.messages.entries()) {
    const waiting = busy(session) && index === session.messages.length - 1 && message.role === 'assistant';
    if (message.role === 'assistant' && !message.text && !waiting && index !== session.messages.length - 1) continue;
    if (!message.text && !waiting && ['error', 'interrupted'].includes(session.status)) continue;
    messages.append(messageNode(session, message, waiting));
  }
  const events = session.events || [];
  if (['error', 'interrupted'].includes(session.status)) {
    const error = el('div', 'inline-error', events.at(-1)?.text || '本次执行已结束。');
    error.setAttribute('role', 'status');
    messages.append(error);
  }
  if (session.artifacts?.length) {
    const files = el('section', 'artifact-list');
    files.append(el('h3', '', '任务成品'));
    for (const file of session.artifacts) files.append(artifactNode(session, file));
    messages.append(files);
  }
  if (events.length) {
    const activity = el('details', 'activity-log');
    activity.open = !!activityOpen;
    activity.append(el('summary', '', '执行记录（' + events.length + '）'));
    const list = el('ul');
    for (const entry of events) list.append(el('li', '', entry.text));
    activity.append(list);
    messages.append(activity);
  }
}

function refreshActionButtons(session = active()) {
  const locked = pending || busy(session);
  $('send').disabled = !initialized || locked || !prompt.value.trim() || (preview && mode() !== 'chat');
  $('send').classList.toggle('hidden', busy(session));
  $('stop').classList.toggle('hidden', !busy(session));
  $('stop').disabled = session?.status === 'stopping';
  $('addToggle').disabled = locked;
  $('modeToggle').disabled = pending;
}

function computerPermission() {
  if (!computerStatus?.supported || !computerStatus.helperReady) return null;
  if (computerStatus.screen !== 'granted') return 'screen';
  return computerStatus.accessibility ? null : 'accessibility';
}

function renderContext(session, currentMode) {
  const task = currentMode === 'task';
  const computer = currentMode === 'computer';
  $('contextStrip').classList.toggle('hidden', !task && !computer);
  const workspace = $('workspaceChip');
  workspace.classList.toggle('hidden', !task || session?.workspaceKind === 'attachments');
  workspace.disabled = pending || busy(session);
  workspace.title = session?.workspace || '选择工作目录';
  $('workspaceLabel').textContent = session?.workspace?.split('/').at(-1) || (session?.workspace ? '根目录' : '选择工作目录');
  const chips = $('attachmentList');
  chips.replaceChildren();
  if (task) {
    for (const file of session?.attachments || []) {
      const chip = el('span', 'attachment');
      const remove = iconButton('close', '移除附件 ' + file);
      chip.title = file;
      remove.disabled = pending || busy(session);
      remove.onclick = run(() => exclusive(() => invoke('removeAttachment', { sessionId: session.id, file })));
      chip.append(icon('file'), el('span', '', file), remove);
      chips.append(chip);
    }
  }

  const permission = computerPermission();
  const access = $('computerPermissions');
  access.classList.toggle('hidden', !computer);
  access.disabled = !permission || pending || busy(session);
  let label = '正在检查系统权限…';
  if (preview) label = '请使用桌面客户端';
  else if (computerStatus?.supported === false) label = '电脑操作仅支持 macOS';
  else if (computerStatus?.helperReady === false) label = '需要构建电脑操作组件';
  else if (permission) label = permission === 'screen' ? '授予屏幕录制权限' : '授予辅助功能权限';
  else if (computerStatus) label = '主屏幕权限已就绪';
  $('computerLabel').textContent = label;
}

function renderSuggestions(currentMode) {
  if (currentMode === lastActionMode) return;
  lastActionMode = currentMode;
  const actions = $('quickActions');
  actions.replaceChildren();
  for (const [symbol, label, destination, value] of suggestions[currentMode]) {
    const button = el('button', 'quick-action');
    button.type = 'button';
    button.append(icon(symbol), el('span', '', label));
    button.onclick = () => {
      setMode(destination);
      prompt.value = value;
      rememberPrompt();
      prompt.focus();
    };
    actions.append(button);
  }
}

function nearBottom() {
  return viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 70;
}

function render() {
  frame = 0;
  const session = active();
  const currentMode = mode();
  const tab = modes[currentMode];
  if (lastView !== visibleId) {
    lastView = visibleId;
    followBottom = true;
    viewport.scrollTop = 0;
  }
  const imageMode = currentMode === 'image';
  const connection = imageMode ? state.settings.image : (window.zifangModelProfile?.(session?.modelProfile) || state.settings);
  const researchMode = currentMode === 'research';
  $('modelLabel').textContent = researchMode ? '公开来源' : connection?.model || (imageMode ? '本地绘图' : '配置模型');
  $('modelDestination').textContent = researchMode ? '本机核对公开网页正文' : connection?.model ? connection.model + '\n' + connection.baseUrl :
    (imageMode ? '本机几何图' : '尚未连接模型');
  $('workspaceStatus').textContent = preview ? '浏览器界面预览' : (window.zifangDisplayName?.() || '本地工作空间');
  const projectTitle = window.zifangProjectTitle?.(session?.projectId);
  $('sessionProjectLink').textContent = projectTitle || '';
  $('sessionProjectLink').hidden = !projectTitle;
  $('sessionTitle').textContent = session ? titleOf(session) : '';
  $('sessionTitle').title = $('sessionTitle').textContent;
  $('sessionMore').classList.toggle('hidden', !session);
  $('greeting').textContent = tab.title;
  $('greetingDesc').textContent = tab.description;
  $('composerNote').textContent = preview ? '浏览器界面预览 · 未连接模型' : tab.note;
  $('prompt').placeholder = tab.placeholder;
  $('modeLabel').textContent = tab.name;
  $('modeIcon').querySelector('use').setAttribute('href', '#i-' + tab.icon);
  $('send').title = tab.action;
  $('send').setAttribute('aria-label', tab.action);
  for (const option of $('modeMenu').querySelectorAll('[data-mode]')) {
    option.setAttribute('aria-pressed', String(option.dataset.mode === currentMode));
    option.disabled = state.tools?.[option.dataset.mode] === false;
  }
  $('composer').classList.toggle('hidden', !!session?.archived);
  $('archivedNote').classList.toggle('hidden', !session?.archived);

  $('newOffice').disabled = state.tools?.task === false;
  renderHistory();
  renderMessages(session);
  renderContext(session, currentMode);
  renderSuggestions(currentMode);
  $('quickActions').classList.toggle('hidden', !$('main').classList.contains('is-empty') || !!session?.archived);
  refreshActionButtons(session);
  sizePrompt();
  if (followBottom) viewport.scrollTop = viewport.scrollHeight;
  updateScrollButton();
  if ($('libraryDialog').open) renderLibrary();
}

function sizePrompt() {
  prompt.style.height = '';
  const target = Math.min(prompt.scrollHeight, 150);
  if (target) prompt.style.height = target + 'px';
}

function rememberPrompt() {
  draftText.set(draftKey(), prompt.value);
  sizePrompt();
  refreshActionButtons();
}

function updateScrollButton() {
  $('scrollLatest').classList.toggle('hidden', nearBottom() || $('messages').classList.contains('hidden'));
}

async function refreshComputerStatus() {
  if (preview) return;
  try {
    computerStatus = await bridge.computerStatus();
    if (mode() === 'computer') scheduleRender();
  } catch (error) {
    if (mode() === 'computer') caught(error);
  }
}

function newChat() { newDraft('chat'); }

function newDraft(mode) {
  closeMenus();
  draftText.delete('new:' + mode);
  activate(null, mode);
  if (smallScreen.matches) setSidebar(false);
  prompt.focus();
}

function setMode(destination) {
  closeMenus();
  if (destination === mode()) return;
  activate(null, destination);
  prompt.focus();
}

async function selectSession(id) {
  const nav = ++generation;
  await invoke('selectSession', { id });
  if (nav !== generation || !sessionById(id)) return;
  activate(id);
  if (smallScreen.matches) setSidebar(false);
}

async function exclusive(operation) {
  if (pending) return;
  pending = true;
  scheduleRender();
  try {
    return await operation();
  } finally {
    pending = false;
    scheduleRender();
  }
}

function resumeDraft(id, value, version) {
  if (!id || version !== generation) return;
  draftText.set(id, value);
  activate(id);
}

async function selectFiles(folder) {
  closeMenus();
  if (preview) return notice(desktopOnly);
  const session = active();
  const sessionId = session?.mode === 'task' ? session.id : undefined;
  const version = generation;
  const value = prompt.value;
  await exclusive(async () => {
    const options = sessionId ? { sessionId } : {};
    if (folder && !sessionId) options.create = true;
    const result = await invoke(folder ? 'chooseWorkspace' : 'addAttachments', options);
    if (result) resumeDraft(sessionId && folder ? sessionId : result.activeSessionId, value, version);
  });
}

async function sendMessage() {
  const start = active();
  const value = prompt.value;
  const text = value.trim();
  const currentMode = mode();
  if (!text || pending || busy(start) || start?.archived || !initialized) return;
  const originalKey = draftKey();
  const version = generation;
  notice('');
  await exclusive(async () => {
    const imageRoute = bridge && await bridge.imageRoute({ mode: currentMode, text });
    if (version !== generation) return;
    const executionMode = imageRoute ? 'image' : currentMode;
    if (executionMode === 'task' && !start?.workspace) return notice('请先添加办公文件或选择工作目录。');
    if (!preview) {
      if (state.tools?.[executionMode] === false) return notice('此能力已在工具设置中关闭。');
      if (executionMode === 'image' && imageRoute !== 'local' && !state.settings.image?.model) return openSettings('image');
      if (!['image', 'research'].includes(executionMode) && !state.settings.model && !window.zifangModelProfile?.(start?.modelProfile)) {
        const localReview = await bridge.hasLocalResearch({ mode: executionMode, text, sessionId: start?.id });
        if (version !== generation) return;
        if (!localReview) return openSettings();
      }
    }
    let id = start?.mode === executionMode ? start.id : undefined;
    let view = version;
    if (!id) {
      const result = await invoke('createSession', { mode: executionMode });
      id = result.activeSessionId;
      resumeDraft(id, value, version);
      if (visibleId === id) view = generation;
    }
    const method = { chat: 'sendMessage', task: 'startTask', computer: 'startComputer', image: 'startImage',
      research: 'startResearch' }[executionMode];
    followBottom = true;
    const result = await invoke(method, { sessionId: id, text });
    if (!result) return;
    if (draftText.get(originalKey) === value) draftText.delete(originalKey);
    if (draftText.get(id) === value) draftText.delete(id);
    if (view === generation && visibleId === id && prompt.value === value) prompt.value = '';
    scheduleRender();
  });
}

function closeMenus(except) {
  for (const [toggle, menu] of menus) {
    if (menu === except) continue;
    $(menu).classList.add('hidden');
    $(toggle).setAttribute('aria-expanded', 'false');
  }
}

function showDialog(id) {
  closeMenus();
  const dialog = $(id);
  if (dialog.open) return;
  const open = document.querySelector('dialog[open]');
  if (open) open.close();
  dialog.showModal();
}

function renderSearch() {
  const query = $('searchQuery').value.trim().toLocaleLowerCase();
  const list = $('searchResults');
  list.replaceChildren();
  for (const session of orderedSessions()) {
    const label = titleOf(session);
    const matchingMessage = query ? session.messages.find(message => message.text.toLocaleLowerCase().includes(query)) : undefined;
    if (query && !label.toLocaleLowerCase().includes(query) && !matchingMessage) continue;
    const match = matchingMessage?.text
      .replace(/\[([^\]]+)\]\(https?:\/\/[^\s)]+\)/gi, '$1')
      .replace(/^\s*#{1,6}\s+/gm, '')
      .replace(/\*\*|\x60/g, '')
      .replace(/\s+/g, ' ').trim();
    const position = match ? Math.max(0, match.toLocaleLowerCase().indexOf(query) - 20) : 0;
    const summary = match ? (position ? '…' : '') + match.slice(position, position + 96) +
      (match.length > position + 96 ? '…' : '') : modes[session.mode]?.name || '';
    const button = el('button', 'search-row');
    button.type = 'button';
    const copy = el('span', 'search-text');
    copy.append(el('strong', '', label), el('small', '', (session.archived ? '已归档 · ' : '') + summary));
    button.append(icon(session.archived ? 'archive' : modes[session.mode]?.icon || 'chat'), copy);
    button.onclick = run(async () => {
      $('searchDialog').close();
      await selectSession(session.id);
    });
    list.append(button);
  }
  for (const item of indexedThreads()) {
    if (query && !item.title.toLocaleLowerCase().includes(query)) continue;
    const button = el('button', 'search-row');
    button.type = 'button';
    const copy = el('span', 'search-text');
    copy.append(el('strong', '', item.title), el('small', '', item.chatgptSidebarTask ? 'ChatGPT 原会话' : '已导入会话'));
    button.append(icon('chat'), copy);
    button.onclick = run(() => {
      $('searchDialog').close();
      return window.openZifangImportedTask(item);
    });
    list.append(button);
  }
  if (!list.childElementCount) list.append(el('p', 'empty', query ? '没有匹配的会话' : '还没有会话'));
}

function openSearch() {
  $('searchQuery').value = '';
  renderSearch();
  showDialog('searchDialog');
  $('searchQuery').focus();
}

let librarySignature = '';
function renderLibrary() {
  const recent = [...state.sessions].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  const files = recent.flatMap(session => [...(session.artifacts || [])].reverse().map(file => ({ session, file })));
  const signature = JSON.stringify(files.map(({ session, file }) => [session.id, session.title, file.id, file.name]));
  if (signature === librarySignature) return;
  librarySignature = signature;
  const list = $('libraryFiles');
  list.replaceChildren();
  if (!files.length) list.append(el('p', 'empty', '办公任务生成的文件会显示在这里。'));
  for (const { session, file } of files) list.append(artifactButton(session, file, true));
}

function openSessionOptions(id) {
  const session = sessionById(id);
  if (!session) return;
  sessionOptionsId = id;
  $('renameTitle').value = titleOf(session);
  $('pinSession').querySelector('span').textContent = session.pinned ? '取消置顶' : '置顶';
  $('archiveSession').querySelector('span').textContent = session.archived ? '恢复会话' : '归档会话';
  $('archiveSession').disabled = busy(session);
  $('deleteSession').disabled = busy(session);
  window.prepareZifangMovePicker?.(session);
  setError('sessionError');
  showDialog('sessionDialog');
}

async function updateOptions(action) {
  const session = sessionById(sessionOptionsId);
  if (!session) return;
  try {
    const result = await action(session);
    if (result) $('sessionDialog').close();
  } catch (error) {
    setError('sessionError', error);
  }
}

const settings = $('settingsForm').elements;

function refreshProviderFields() {
  const deepseek = settings.provider.value === 'deepseek';
  settings.baseUrl.readOnly = deepseek;
  settings.model.readOnly = deepseek;
  if (deepseek) {
    settings.baseUrl.value = 'https://api.deepseek.com';
    settings.model.value = 'deepseek-flash';
  }
  $('providerHint').textContent = preview ? '请在桌面客户端配置模型。' : state.settings.hasApiKey ?
    '已载入加密保存的 API Key。' : '模型配置保存后由本机钥匙串保护。';
}

function openSettings(section) {
  settings.provider.value = state.settings.provider || 'custom';
  settings.baseUrl.value = state.settings.baseUrl || '';
  settings.model.value = state.settings.model || '';
  settings.apiKey.value = '';
  settings.clearApiKey.checked = false;
  settings.imageBaseUrl.value = state.settings.image?.baseUrl || 'https://api.openai.com/v1';
  settings.imageModel.value = state.settings.image?.model || '';
  settings.imageReviewModel.value = state.settings.image?.reviewModel || '';
  settings.imageApiKey.value = '';
  settings.clearImageApiKey.checked = false;
  $('saveModel').disabled = preview;
  for (const fieldset of $('settingsForm').querySelectorAll('.model-fields')) fieldset.disabled = preview;
  $('imageSettings').open = section === 'image' || !!state.settings.image;
  $('imageSettingsHint').textContent = (state.settings.hasImageApiKey ? '已载入加密保存的图片密钥。' : '') +
    '配置验收模型后，子房会逐个主体核对要求，比较达标的候选图后交付成品。';
  refreshProviderFields();
  setError('settingsError', state.settings.storageError);
  showDialog('settingsDialog');
}

for (const [toggle, menu] of menus) {
  $(toggle).onclick = () => {
    const open = $(menu).classList.contains('hidden');
    closeMenus();
    if (open) {
      $(menu).classList.remove('hidden');
      $(toggle).setAttribute('aria-expanded', 'true');
    }
  };
}
document.addEventListener('pointerdown', event => {
  if (!event.target.closest('.anchored')) closeMenus();
});
document.querySelectorAll('dialog').forEach(dialog => {
  dialog.querySelectorAll('[data-close]').forEach(button => button.onclick = () => dialog.close());
  dialog.addEventListener('close', () => {
    if (dialog.id !== 'settingsDialog') return;
    settings.apiKey.value = '';
    settings.imageApiKey.value = '';
  });
});

for (const id of ['newSession', 'headerNew', 'railHome']) $(id).onclick = newChat;
$('newOffice').onclick = () => newDraft('task');
$('railSchedule').onclick = () => window.openMigrationLibrary('schedule');
$('railExtensions').onclick = () => window.openSettingsHub('extensions');
const filterOptions = $('recentFilterMenu').querySelectorAll('[data-history-filter]');
for (const option of filterOptions) {
  option.onclick = () => {
    historyFilter = option.dataset.historyFilter;
    for (const choice of filterOptions) choice.setAttribute('aria-pressed', String(choice === option));
    $('recentFilter').classList.toggle('filter-active', historyFilter !== 'all');
    closeMenus();
    renderHistory();
    $('recentFilter').focus();
  };
}
$('showSidebar').onclick = () => setSidebar(true, true);
$('hideSidebar').onclick = () => setSidebar(false, true);
$('sidebarScrim').onclick = () => setSidebar(false, true);
$('searchButton').onclick = openSearch;
$('searchQuery').oninput = renderSearch;
$('searchQuery').onkeydown = event => {
  if (event.isComposing) return;
  const first = $('searchResults').querySelector('button');
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    first?.focus();
  } else if (event.key === 'Enter') {
    event.preventDefault();
    first?.click();
  }
};
$('searchResults').onkeydown = event => {
  if (!['ArrowUp', 'ArrowDown'].includes(event.key)) return;
  event.preventDefault();
  if (event.key === 'ArrowUp') (event.target.previousElementSibling || $('searchQuery')).focus();
  else event.target.nextElementSibling?.focus();
};
$('libraryButton').onclick = () => {
  setError('libraryError');
  renderLibrary();
  showDialog('libraryDialog');
};
$('sessionMore').onclick = () => openSessionOptions(visibleId);
$('restoreSession').onclick = run(() => invoke('updateSession', { id: visibleId, archived: false }));
$('renameForm').onsubmit = event => {
  event.preventDefault();
  void updateOptions(session => invoke('updateSession', { id: session.id, title: $('renameTitle').value }));
};
$('pinSession').onclick = () => updateOptions(session => invoke('updateSession', { id: session.id, pinned: !session.pinned }));
$('archiveSession').onclick = () => updateOptions(async session => {
  const archived = !session.archived;
  const result = await invoke('updateSession', { id: session.id, archived });
  if (archived && visibleId === session.id) {
    const next = sessionById(result.activeSessionId);
    activate(next?.archived ? null : next?.id || null);
  }
  return result;
});
$('deleteSession').onclick = () => updateOptions(session => invoke('deleteSession', { id: session.id }));
$('editModel').onclick = openSettings;
$('useOpenAIImageModels').onclick = () => {
  const endpoint = 'https://api.openai.com/v1';
  if (settings.imageBaseUrl.value.trim().replace(/\/+$/, '') !== endpoint) settings.imageApiKey.value = '';
  settings.imageBaseUrl.value = endpoint;
  settings.imageModel.value = 'gpt-image-2.6-sunburst';
  settings.imageReviewModel.value = 'gpt-5.5';
  settings.imageApiKey.focus();
};
settings.provider.onchange = () => {
  if (settings.provider.value === 'custom') {
    settings.baseUrl.value = state.settings.provider === 'custom' ? state.settings.baseUrl : '';
    settings.model.value = state.settings.provider === 'custom' ? state.settings.model : '';
  }
  refreshProviderFields();
};
$('settingsForm').onsubmit = async event => {
  event.preventDefault();
  if (preview || $('saveModel').disabled) return;
  const values = Object.fromEntries(['provider', 'baseUrl', 'model', 'apiKey'].map(key => [key, settings[key].value.trim()]));
  values.clearApiKey = settings.clearApiKey.checked;
  values.image = {
    baseUrl: settings.imageBaseUrl.value.trim(), model: settings.imageModel.value.trim(),
    reviewModel: settings.imageReviewModel.value.trim(),
  };
  values.imageApiKey = settings.imageApiKey.value.trim();
  values.clearImageApiKey = settings.clearImageApiKey.checked;
  $('saveModel').disabled = true;
  try {
    await invoke('saveSettings', values);
    $('settingsDialog').close();
  } catch (error) {
    setError('settingsError', error);
  } finally {
    $('saveModel').disabled = false;
  }
};

for (const choice of $('modeMenu').querySelectorAll('[data-mode]')) choice.onclick = () => setMode(choice.dataset.mode);
$('attachFiles').onclick = run(() => selectFiles(false));
$('chooseWorkspace').onclick = $('workspaceChip').onclick = run(() => selectFiles(true));
$('computerPermissions').onclick = run(() => {
  const kind = computerPermission();
  if (kind) return invoke('openComputerPrivacy', { kind });
});
$('composer').onsubmit = event => {
  event.preventDefault();
  void run(sendMessage)();
};
$('stop').onclick = run(() => invoke('stop', { sessionId: visibleId }));
prompt.oninput = rememberPrompt;
prompt.onkeydown = event => {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  if (!$('send').disabled) $('composer').requestSubmit();
};
viewport.onscroll = () => {
  followBottom = nearBottom();
  updateScrollButton();
};
$('scrollLatest').onclick = () => { viewport.scrollTop = viewport.scrollHeight; };
smallScreen.addEventListener('change', () => {
  overlayOpen = false;
  updateSidebar();
});
systemDark.addEventListener('change', applyTheme);
window.addEventListener('focus', () => { if (mode() === 'computer') refreshComputerStatus(); });

window.addEventListener('keydown', event => {
  if (event.isComposing) return;
  if (event.key === 'Escape' && !document.querySelector('dialog[open]')) {
    const open = menus.find(([, menu]) => !$(menu).classList.contains('hidden'));
    if (open) {
      closeMenus();
      $(open[0]).focus();
    } else if (overlayOpen) setSidebar(false, true);
  }
  if (!event.metaKey && !event.ctrlKey) return;
  const shortcuts = { k: openSearch, n: newChat, ',': openSettings };
  const action = shortcuts[event.key.toLocaleLowerCase()];
  if (action && !(event.key.toLocaleLowerCase() === 'n' && document.querySelector('dialog[open]'))) {
    event.preventDefault();
    action();
  }
});

applyTheme();
updateSidebar();
if (!navigator.platform.includes('Mac')) {
  $('newSession').querySelector('kbd').textContent = 'Ctrl N';
  $('searchButton').querySelector('kbd').textContent = 'Ctrl K';
}

void (async () => {
  if (bridge) {
    bridge.onEvent(event => {
      if (event.type === 'state') accept(event.state);
      if (event.type === 'error') caught(event.message);
    });
    try {
      const initial = await bridge.getState();
      accept(initial);
      if (generation === 0 && initial.activeSessionId) activate(initial.activeSessionId);
    } catch (error) {
      caught(error);
    }
  }
  initialized = true;
  scheduleRender();
})();
