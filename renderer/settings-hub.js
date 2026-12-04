'use strict';

(() => {
  const api = window.zifang;
  const dialog = $('settingsHub');
  const content = $('hubContent');
  const categories = { settings: '设置', instruction: '指令', skill: '技能', extension: '插件与应用', mcp: 'MCP', cli: 'CLI',
    project: '项目', task: '任务', schedule: '定时任务', hook: '钩子' };
  const scopeLabels = { user: '用户级', project: '项目级', system: '系统级' };
  const sections = [
    ['个人设置', [
      ['general', '常规', '版本、运行期间的屏幕和通知设置', '休眠 防止熄屏'],
      ['import', '导入', '把其他应用的设置、工具、项目和任务带到子房', '迁移 同步 历史 ChatGPT Codex Claude CLI MCP'],
      ['personal', '个性化', '自定义指令、记忆与回复风格', '说明 指令 语气 本地记忆'],
      ['appearance', '外观', '主题、字体与交互偏好', '颜色 深色 浅色 对比 光标'],
      ['account', '账户', '本机身份和模型连接', '登录 密钥 API Key'],
    ]],
    ['工具与连接', [
      ['tools', '工具', '管理子房可以使用的能力', 'Word Excel PDF 会议纪要 检索 电脑操作'],
      ['extensions', '扩展管理', '管理内置插件、导入的 MCP、CLI 和技能', '插件 市场 扩展 工具'],
      ['models', '自定义模型', '保存模型配置并切换当前连接', '模型 供应商 JSON API Key'],
      ['bridge', '本机桥接', '给这台 Mac 上的客户端提供任务接口', '终端 令牌 移动 机器人'],
    ]],
    ['工作空间', [
      ['worktrees', '工作树', '管理由子房创建的 Git 工作树', 'Git Worktrees 上游'],
      ['hooks', '钩子', '检查导入的事件钩子', '执行 审核 command'],
      ['archive', '已归档的聊天', '按会话类型与项目查找归档', '历史 恢复 任务 已归档'],
    ]],
  ];
  const sectionsById = new Map(sections.flatMap(([, items]) => items.map(item => [item[0], item])));
  let page = 'general';
  let client;
  let entries = [];
  let migration = { history: [], sources: [], sync: { enabled: false, kinds: null } };
  let migrationError = '';
  let draft;
  let chosen = new Set();
  let busy = false;
  let customize = false;
  let showImportOptions = false;
  let importScope = 'user';
  let expandedCategory = new Set();
  let extensionTab = 'extensions';
  let extensionQuery = '';
  let appearanceTab = '';
  let modelForm;
  let profileModelList;
  const formatDate = timestamp => new Date(timestamp).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' });

  function node(tag, className, ...children) {
    const item = el(tag, className);
    item.append(...children.filter(child => child || child === 0));
    return item;
  }

  function button(label, handler, options = {}) {
    const control = node('button', options.className || 'quiet-button', label);
    control.type = 'button';
    if (options.id) control.id = options.id;
    control.disabled = options.disabled === true;
    control.onclick = handler;
    return control;
  }

  function hint(value) { return node('p', 'hub-hint', value); }

  function row(title, description, ...controls) {
    return node('div', 'hub-row', node('div', 'hub-row-label', node('strong', '', title), description && hint(description)),
      node('div', 'hub-row-actions', ...controls));
  }

  function group(title, ...items) {
    return node('section', 'hub-group', title && node('h2', '', title), ...items);
  }

  function card(...items) { return node('div', 'hub-card', ...items); }

  function field(label, control) { return node('label', 'hub-field', node('span', '', label), control); }

  function select(value, choices, changed) {
    const control = node('select', 'hub-select');
    for (const [key, label] of choices) control.append(new Option(label, key));
    control.value = value;
    if (changed) control.onchange = () => changed(control.value);
    return control;
  }

  function input(type, value, placeholder = '') {
    const control = node('input', 'hub-input');
    control.type = type;
    control.value = value;
    control.placeholder = placeholder;
    control.autocomplete = 'off';
    return control;
  }

  function toggle(title, checked, change, disabled = false) {
    const control = input('checkbox', '');
    control.className = 'hub-toggle';
    control.checked = checked;
    control.disabled = disabled;
    control.setAttribute('role', 'switch');
    control.setAttribute('aria-label', title);
    control.onchange = () => {
      if (busy) { control.checked = !control.checked; return; }
      const previous = !control.checked;
      void perform(() => change(control.checked), () => { control.checked = previous; });
    };
    return control;
  }

  function detail(title, body, className = '') {
    return node('details', className, node('summary', '', title), body);
  }

  function empty(value) { return node('p', 'hub-empty', value); }

  function setStatus(message, error = false) {
    const status = $('hubStatus');
    status.textContent = message || '';
    status.hidden = !message;
    status.classList.toggle('is-error', error);
  }

  function errorText(error) {
    return (error?.message || String(error)).replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, '');
  }

  async function perform(handler, failed) {
    if (busy) return;
    if (!api) { setStatus('请在子房桌面版使用此功能。', true); return; }
    busy = true;
    dialog.setAttribute('aria-busy', 'true');
    setStatus('');
    try { await handler(); }
    catch (error) { failed?.(); setStatus(errorText(error), true); }
    finally { busy = false; dialog.removeAttribute('aria-busy'); }
  }

  function updateClient(next) {
    if (!next) return;
    client = next;
    applyClientAppearance();
    scheduleRender();
    if (dialog.open) render();
  }

  async function update(patch) { updateClient(await api.updateClientSettings(patch)); }

  async function readMigration() {
    try {
      [migration, entries] = await Promise.all([api.migrationDashboard(), api.migrationIndex()]);
      migrationError = '';
    } catch (error) { migrationError = errorText(error); }
  }

  function renderNav() {
    const query = $('hubSearch').value.trim().toLocaleLowerCase();
    const nav = $('hubNav');
    nav.replaceChildren();
    for (const [label, items] of sections) {
      const matching = items.filter(([, title, description, hints]) =>
        (title + ' ' + description + ' ' + hints).toLocaleLowerCase().includes(query));
      if (!matching.length) continue;
      const area = node('div', 'hub-nav-group', node('div', 'hub-nav-label', label));
      for (const [key, title] of matching) {
        const item = button(title, () => showPage(key), { className: 'hub-nav-button', id: 'hub-nav-' + key });
        if (key === page) item.setAttribute('aria-current', 'page');
        area.append(item);
      }
      nav.append(area);
    }
    if (!nav.children.length) nav.append(empty('没有匹配的设置'));
  }

  function showPage(next) {
    page = next;
    setStatus('');
    renderNav();
    render();
    dialog.querySelector('.hub-main').scrollTop = 0;
  }

  function showHub(next) {
    $('hubSearch').value = '';
    showDialog('settingsHub');
    showPage(next);
    if (api) void perform(async () => {
      const loaded = await api.clientSettings();
      await readMigration();
      updateClient(loaded);
    });
  }

  function renderGeneral() {
    const { preferences: prefs, version } = client;
    return group('', card(
      row('版本', '', node('code', 'hub-version', 'v' + version)),
      row('运行期间保持屏幕常亮', '任务期间暂时防止显示器休眠，结束后恢复系统策略。',
        toggle('运行期间保持屏幕常亮', prefs.keepAwake, value => update({ keepAwake: value }))),
      row('任务完成时通知', '在其他会话或应用中工作时接收桌面提醒。',
        toggle('任务完成通知', prefs.desktopNotifications, value => update({ desktopNotifications: value }))),
    ));
  }

  function getPreview(title, request) {
    return perform(async () => {
      setStatus('正在读取 ' + title + '…');
      if (!client) client = await api.clientSettings();
      const result = await request();
      setStatus('');
      if (!result) return;
      draft = { ...result, title };
      chosen = new Set(result.entries.map(item => item.id));
      expandedCategory = new Set();
      page = 'import';
      renderNav();
      render();
      dialog.querySelector('.hub-main').scrollTop = 0;
    });
  }

  function dropDraft() { draft = undefined; chosen.clear(); render(); }

  function sourcePreview(type, label, projectsOnly = false) {
    return getPreview(label, () => api.discoverMigrationSource(projectsOnly ? { type, projectsOnly } : { type }));
  }

  function filePreview(type, label) {
    return getPreview(label, () => api.selectMigrationFiles({ type, scope: type === 'files' ? importScope : 'user' }));
  }

  function cliPreview() { return getPreview('本机 CLI', () => api.selectMigrationCli()); }

  window.openChatgptProjectImport = (archive = false) => {
    showDialog('settingsHub');
    showPage('import');
    if (archive) return getPreview('ChatGPT 项目归档', () => api.selectMigrationFiles({ type: 'chatgpt', projectsOnly: true }));
    return sourcePreview('chatgpt-desktop', 'ChatGPT 项目', true);
  };

  function previewList() {
    const save = button('', () => perform(async () => {
      const firstProject = draft.projectsOnly && draft.entries.find(item => item.kind === 'project' && chosen.has(item.id));
      await api.commitMigration({ draftId: draft.id, ids: [...chosen] });
      const count = chosen.size;
      draft = undefined;
      chosen.clear();
      await readMigration();
      if (firstProject) {
        dialog.close();
        await window.openZifangProject(firstProject.id);
        notice('已导入 ' + count + ' 项', true);
      } else {
        render();
        setStatus('已导入 ' + count + ' 项');
      }
    }), { className: 'primary-button', id: 'hubCommitImport' });
    const projectTaskGroups = new Map();
    if (draft.projectsOnly) {
      for (const item of draft.entries) {
        if (item.kind !== 'task') continue;
        if (!projectTaskGroups.has(item.projectId)) projectTaskGroups.set(item.projectId, []);
        projectTaskGroups.get(item.projectId).push(item);
      }
    }
    const sets = draft.projectsOnly ?
      draft.entries.filter(item => item.kind === 'project')
        .map(item => [item.id, item.title, [item, ...(projectTaskGroups.get(item.id) || [])]]) :
      Object.keys(categories).map(kind => [kind, categories[kind], draft.entries.filter(item => item.kind === kind)])
        .filter(([, , items]) => items.length);
    const groupUpdates = [];
    function countSelected() {
      save.textContent = '导入所选 ' + chosen.size + ' 项';
      save.disabled = !chosen.size;
      for (const update of groupUpdates) update();
    }
    const choice = (title, checked, next) => {
      const check = input('checkbox', '');
      check.checked = checked;
      check.setAttribute('aria-label', title);
      check.onchange = () => { next(check.checked); countSelected(); };
      return check;
    };
    const groups = sets.map(([kind, groupTitle, items]) => {
      const check = choice('选择全部 ' + groupTitle, items.every(item => chosen.has(item.id)), checked => {
        for (const item of items) checked ? chosen.add(item.id) : chosen.delete(item.id);
        render();
      });
      const details = node('details', 'hub-import-group');
      details.open = expandedCategory.has(kind);
      details.ontoggle = () => {
        if (details.open) expandedCategory.add(kind);
        else expandedCategory.delete(kind);
      };
      const summary = node('summary', '', node('strong', '', groupTitle),
        node('small', '', draft.projectsOnly ? (items.length - 1) + ' 个会话' : items.length + ' 项'));
      const list = node('div', 'hub-preview-list');
      const displayed = draft.projectsOnly ? items.slice(1) : items;
      const shown = displayed.slice(0, 80);
      for (const item of shown) {
        const itemCheck = choice('导入 ' + item.title, chosen.has(item.id), checked => {
          if (checked) {
            chosen.add(item.id);
            if (draft.projectsOnly && item.projectId) chosen.add(item.projectId);
          } else chosen.delete(item.id);
        });
        list.append(node('label', 'hub-preview-item', itemCheck,
          node('span', '', node('strong', '', item.title), node('small', '',
            [scopeLabels[item.scope], item.source, item.chatgptProjectId && '云端项目',
              item.extensionType === 'app' && '应用 · 待连接', item.sourceDisabled && '来源已停用',
              item.missingConfig && '待配置', item.folders?.length > 1 ? item.folders.join('、') : item.cwd,
              item.url, item.rule].filter(Boolean).join(' · ')))));
      }
      const selected = node('small', 'hub-count');
      if (displayed.length > shown.length) list.append(hint('预览前 ' + shown.length + ' 项，分类开关作用于全部。'));
      details.append(summary, list);
      groupUpdates.push(() => {
        const count = items.filter(item => chosen.has(item.id)).length;
        selected.textContent = count + ' / ' + items.length;
        check.checked = count === items.length;
        check.indeterminate = count > 0 && count < items.length;
      });
      return node('div', 'hub-import-category', check, details, selected);
    });
    countSelected();
    return group(draft.title,
      node('div', 'hub-toolbar', hint(draft.projectsOnly ? '选择项目和要带入的会话。' :
        draft.snapshot ? '勾选项目和应用。应用需在子房配置连接。' : '核对要带到子房的内容。勾选可保存到后续同步设置。'),
        button('全选', () => { chosen = new Set(draft.entries.map(item => item.id)); render(); }),
        button('取消全选', () => { chosen.clear(); render(); })),
      ...(draft.notices || []).map(hint),
      card(...groups),
      node('div', 'hub-toolbar hub-end', button('返回导入', dropDraft), save));
  }

  function syncSettings() {
    const prefs = migration.sync;
    const summary = prefs.kinds ? prefs.kinds.map(kind => categories[kind]).join('、') : '所有类别，包括新增类别';
    const section = card(
      row('保持导入同步', prefs.enabled ? (migration.syncStatus || '子房运行期间同步已确认的来源。') : '同步已暂停，来源和内容选择已保留。',
        toggle('保持导入同步', prefs.enabled, async enabled => {
          migration = await api.updateMigrationSync({ enabled, kinds: prefs.kinds });
          render();
        })),
      row('要同步的内容', summary, button(customize ? '收起' : '自定义', () => { customize = !customize; render(); })),
    );
    if (customize) {
      const list = node('div', 'hub-choice-grid');
      const all = input('checkbox', '');
      all.checked = prefs.kinds === null;
      const checks = Object.keys(categories).map(kind => {
        const check = input('checkbox', '');
        check.checked = !prefs.kinds || prefs.kinds.includes(kind);
        check.onchange = () => { if (!check.checked) all.checked = false; };
        list.append(node('label', 'hub-choice', check, categories[kind]));
        return [kind, check];
      });
      all.onchange = () => { if (all.checked) checks.forEach(([, check]) => { check.checked = true; }); };
      section.append(node('div', 'hub-inset', node('label', 'hub-choice', all, '跟随新增类别'), list,
        button('保存同步范围', () => perform(async () => {
          const kinds = all.checked ? null : checks.filter(([, check]) => check.checked).map(([kind]) => kind);
          migration = await api.updateMigrationSync({ enabled: prefs.enabled, kinds });
          customize = false;
          render();
          setStatus('已保存同步范围');
        }), { className: 'primary-button' })));
    }
    if (migration.sources.length) section.append(row('已确认的来源', migration.sources.map(source => source.label).join(' · '),
      button('立即同步', () => perform(async () => {
        setStatus('正在同步…');
        const result = await api.refreshMigration();
        await readMigration();
        render();
        setStatus(result.message);
      }))));
    if (customize && migration.sources.length) {
      for (const source of migration.sources) section.append(row(source.label, '', button('移出同步', () => perform(async () => {
        migration = await api.removeMigrationSource({ id: source.id });
        render();
      }))));
    }
    return group('自动同步', section);
  }

  function importHistory() {
    if (!migration.history.length) return group('导入历史', card(empty('导入或同步后，可在这里查看每次保存的内容。')));
    const history = migration.history.map(record => {
      const label = node('span', 'hub-history-label', node('strong', '', (record.automatic ? '已同步' : '已从') + ' ' + record.source + (record.automatic ? '' : ' 导入')),
        node('small', '', formatDate(record.at) + ' · ' + record.count + ' 项'));
      return detail(label, node('div', 'hub-history-groups', ...Object.entries(record.groups).map(([kind, part]) =>
        detail(categories[kind] + ' · ' + part.count + ' 项',
          node('ul', 'hub-history-items', ...part.titles.map(title => node('li', '', title)),
            part.count > part.titles.length ? node('li', '', '还有 ' + (part.count - part.titles.length) + ' 项') : null)))), 'hub-history');
    });
    return group('导入历史', card(...history));
  }

  function renderImport() {
    if (migrationError) return empty(migrationError);
    if (draft) return previewList();
    const sources = card(
      row('ChatGPT', '直接读取本机缓存的项目、任务标题、应用和插件。完整会话文字请通过 ZIP 或 JSON 导入。',
        button('直接读取', () => sourcePreview('chatgpt-desktop', '本机 ChatGPT'), { id: 'hub-import-chatgpt-desktop', className: 'primary-button' }),
        button('选择导出', () => filePreview('chatgpt', 'ChatGPT'), { id: 'hub-import-chatgpt' })),
      row('Codex', '读取本机已有的配置、项目和任务。', button('读取本机', () => sourcePreview('codex', 'Codex'), { id: 'hub-import-codex' })),
      row('Claude Code', '读取本机的设置、指令、技能和会话。', button('读取本机', () => sourcePreview('claude', 'Claude Code'), { id: 'hub-import-claude' })),
      row('配置文件或本机 CLI', '适用于单独的 JSON、TOML、ZIP 和可执行文件。', button(showImportOptions ? '收起' : '更多选项', () => {
        showImportOptions = !showImportOptions;
        render();
      }, { id: 'hub-import-options' })),
    );
    if (showImportOptions) sources.append(node('div', 'hub-inset hub-toolbar',
      field('配置范围', select(importScope, Object.entries(scopeLabels), value => { importScope = value; })),
      button('选择文件', () => filePreview('files', '配置文件'), { id: 'hub-import-files' }),
      button('选择本机 CLI', cliPreview, { id: 'hub-import-cli' })));
    const usable = entries.filter(item => ['project', 'task', 'schedule', 'mcp', 'cli'].includes(item.kind));
    const appCount = entries.filter(item => item.extensionType === 'app').length;
    const imported = usable.length || appCount ? group('已导入资源', card(
      usable.length ? row(usable.length + ' 项资源', '打开项目、任务、定时任务和工具。',
        button('查看资源', () => window.openMigrationLibrary(), { id: 'hub-import-library' })) : null,
      appCount ? row(appCount + ' 个应用', '查看从 ChatGPT 读到的应用及连接状态。',
        button('查看应用', () => { extensionTab = 'apps'; extensionQuery = ''; showPage('extensions'); })) : null)) : null;
    const importedSettings = entries.filter(item => item.kind === 'settings');
    const settingGroup = importedSettings.length ? group('导入的设置', card(...importedSettings.map(item => {
      const apply = item.theme || (item.model && item.baseUrl);
      return row(item.source, [item.model, item.baseUrl, item.theme && '含主题'].filter(Boolean).join(' · '), apply ?
        button('应用', () => perform(async () => {
          const result = await api.applyMigratedSetting({ id: item.id });
          if (result) { updateClient(result); setStatus('已应用设置'); }
        })) :
        button('配置模型', () => { modelForm = { name: item.source, model: item.model }; showPage('models'); }));
    }))) : null;
    return node('div', '', syncSettings(), group('从其他应用导入', sources), imported, settingGroup, importHistory());
  }

  function renderPersonal() {
    const p = client.preferences;
    const instructions = node('textarea', 'hub-textarea');
    instructions.value = p.instructions;
    instructions.maxLength = 12000;
    instructions.spellcheck = false;
    instructions.placeholder = '例如：报告先给结论，然后列出出处和待确认项。';
    const save = button('保存指令', () => perform(async () => {
      await update({ instructions: instructions.value });
      setStatus('已保存指令');
    }), { className: 'primary-button', disabled: true });
    instructions.oninput = () => { save.disabled = instructions.value.trim() === p.instructions; };
    const imported = entries.filter(item => item.kind === 'instruction');
    const prompt = group('自定义指令', card(node('div', 'hub-inset hub-stack',
      field('适用于本机的聊天与办公任务', instructions), node('div', 'hub-toolbar hub-end', save)),
      ...imported.map(item => row(item.title, item.source, button('查看', () => perform(async () => {
        const option = await api.inspectMigrationItem({ id: item.id });
        instructions.value = option.body || '';
        instructions.dispatchEvent(new Event('input'));
        instructions.focus();
      }))))));
    const memory = group('记忆', card(
      row('启用本地记忆', '保存你明确要求记住的偏好，并在后续会话中使用。',
        toggle('启用本地记忆', p.memoryEnabled, value => update({ memoryEnabled: value }))),
      row('允许从工具辅助会话记忆', '在办公任务等会话中也可保存明确提出的偏好。',
        toggle('允许从工具辅助会话记忆', p.memoryFromTools, value => update({ memoryFromTools: value }), !p.memoryEnabled)),
      ...client.memories.map(record => row(record.text, formatDate(record.at),
        button('删除', () => perform(async () => updateClient(await api.clearClientMemory({ id: record.id })))))),
      row('删除本地记忆', client.memories.length + ' 条已保存',
        button('全部删除', () => perform(async () => updateClient(await api.clearClientMemory())), { disabled: !client.memories.length })),
    ));
    return node('div', '', prompt, memory, group('回复风格', card(row('语气', '', select(p.tone,
      [['default', '默认'], ['warm', '亲和'], ['concise', '简洁'], ['professional', '专业']],
      value => perform(() => update({ tone: value })))))));
  }

  const fontSets = {
    system: '-apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif',
    serif: '"Songti SC", Georgia, serif',
    mono: 'Menlo, "PingFang SC", monospace',
    menlo: 'Menlo, monospace',
    courier: '"Courier New", monospace',
  };
  const palettes = { light: { accent: '#275444', canvas: '#f9f8f4', ink: '#202b25' },
    dark: { accent: '#b8dfc7', canvas: '#1a211d', ink: '#ecf1e8' } };
  const defaultAppearance = { mode: 'system', light: {}, dark: {}, uiFont: 'system', contentFont: 'interface', codeFont: 'system',
    uiSize: 14, codeSize: 13, contrast: 50, translucent: false, pointer: false, motion: 'system', diff: 'color', smoothing: true };

  function applyClientAppearance() {
    if (!client) return false;
    const p = client.preferences.appearance;
    const root = document.documentElement;
    const mode = p.mode === 'system' ? (systemDark.matches ? 'dark' : 'light') : p.mode;
    root.dataset.theme = mode;
    root.dataset.reducedMotion = p.motion;
    root.dataset.pointer = String(p.pointer);
    root.dataset.smoothing = String(p.smoothing);
    root.dataset.diff = p.diff;
    root.dataset.translucent = String(p.translucent);
    const palette = p[mode];
    const style = root.style;
    for (const name of ['accent', 'canvas', 'ink']) {
      if (palette[name]) style.setProperty('--' + name, palette[name]); else style.removeProperty('--' + name);
    }
    if (palette.accent) {
      const [r, g, b] = palette.accent.slice(1).match(/../gu).map(value => parseInt(value, 16) / 255)
        .map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
      const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      style.setProperty('--accent-text', luminance > 0.179 ? '#131916' : '#ffffff');
    } else style.removeProperty('--accent-text');
    if (palette.canvas) style.setProperty('--paper', 'color-mix(in srgb, ' + palette.canvas + ' 94%, ' + (palette.ink || palettes[mode].ink) + ')');
    else style.removeProperty('--paper');
    style.setProperty('--ui', fontSets[p.uiFont]);
    style.setProperty('--conversation-font', p.contentFont === 'interface' ? fontSets[p.uiFont] : fontSets[p.contentFont]);
    style.setProperty('--code-font', fontSets[p.codeFont === 'system' ? 'menlo' : p.codeFont]);
    style.setProperty('--ui-base-size', p.uiSize + 'px');
    style.setProperty('--code-size', p.codeSize + 'px');
    style.setProperty('--line-contrast', (p.contrast / 4 + 6) + '%');
    return true;
  }

  function renderAppearance() {
    const p = client.preferences.appearance;
    const save = values => perform(() => update({ appearance: values }));
    const selectedTheme = appearanceTab || document.documentElement.dataset.theme || 'light';
    const color = { ...palettes[selectedTheme], ...p[selectedTheme] };
    const picker = (key, label) => {
      const control = input('color', color[key]);
      control.setAttribute('aria-label', label);
      control.onchange = () => save({ [selectedTheme]: { ...p[selectedTheme], [key]: control.value } });
      return node('div', 'hub-color', control, node('code', '', color[key].toUpperCase()));
    };
    const number = (value, min, max, changed) => {
      const control = input('number', value);
      control.min = min;
      control.max = max;
      control.onchange = () => save({ [changed]: Number(control.value) });
      return control;
    };
    const selector = node('div', 'hub-theme-options', ...[['system', '跟随系统'], ['light', '浅色'], ['dark', '深色']].map(([mode, title]) => {
      const card = button(title, () => { appearanceTab = mode === 'system' ? '' : mode; return save({ mode }); }, { className: 'hub-theme-choice' });
      card.prepend(node('span', 'hub-theme-swatch ' + mode, node('i'), node('i'), node('i')));
      card.setAttribute('aria-pressed', String(p.mode === mode));
      return card;
    }));
    const typography = [['system', '系统默认'], ['serif', '衬线'], ['mono', '等宽']];
    const json = node('textarea', 'hub-textarea');
    json.value = JSON.stringify(p[selectedTheme], null, 2);
    json.setAttribute('aria-label', '主题 JSON');
    const themeIO = detail('导入或复制主题', node('div', 'hub-stack', json,
      node('div', 'hub-toolbar',
        button('导入主题', () => perform(async () => {
          let parsed;
          try { parsed = JSON.parse(json.value); } catch { throw Error('请输入有效的主题 JSON'); }
          await update({ appearance: { [selectedTheme]: parsed } });
          setStatus('已导入主题');
        })),
        button('复制主题', () => perform(async () => { await api.copyText({ text: JSON.stringify(color, null, 2) }); setStatus('已复制主题'); })))));
    const contrast = input('range', p.contrast);
    contrast.min = 0;
    contrast.max = 100;
    contrast.setAttribute('aria-label', '对比度');
    contrast.onchange = () => save({ contrast: Number(contrast.value) });
    return node('div', '', group('', node('div', 'hub-toolbar hub-end',
      button('恢复默认', () => { appearanceTab = ''; return save(defaultAppearance); })), selector),
    group('配色与字体', card(
      row('编辑主题', '', select(selectedTheme, [['light', '浅色'], ['dark', '深色']], value => { appearanceTab = value; render(); })),
      row('强调色', '', picker('accent', '强调色')),
      row('背景', '', picker('canvas', '背景色')),
      row('前景', '', picker('ink', '前景色')),
      row('界面字体', '', select(p.uiFont, typography, value => save({ uiFont: value }))),
      row('内容字体', '', select(p.contentFont, [['interface', '与界面相同'], ...typography], value => save({ contentFont: value }))),
      row('代码字体', '', select(p.codeFont, [['system', '系统默认等宽'], ['menlo', 'Menlo'], ['courier', 'Courier New']], value => save({ codeFont: value }))),
      row('半透明侧栏', '', toggle('半透明侧栏', p.translucent, value => update({ appearance: { translucent: value } }))),
      row('对比度', '', contrast, node('small', '', String(p.contrast))),
      themeIO,
    )), group('交互偏好', card(
      row('指针光标', '悬停可点击控件时显示指针。', toggle('指针光标', p.pointer, value => update({ appearance: { pointer: value } }))),
      row('减少动态效果', '', select(p.motion, [['system', '跟随系统'], ['reduce', '减少'], ['allow', '允许']], value => save({ motion: value }))),
      row('界面字号', '', number(p.uiSize, 12, 20, 'uiSize'), 'px'),
      row('代码字号', '', number(p.codeSize, 10, 21, 'codeSize'), 'px'),
      row('差异标记', '', select(p.diff, [['color', '颜色'], ['sign', '+/− 标记']], value => save({ diff: value }))),
      node('pre', 'hub-diff', node('code', '', node('span', 'diff-line diff-remove', '- 主题 = 默认'), '\n',
        node('span', 'diff-line diff-add', '+ 主题 = ' + (p.mode === 'dark' ? '深色' : p.mode === 'light' ? '浅色' : '跟随系统')))),
      row('字体平滑', '', toggle('字体平滑', p.smoothing, value => update({ appearance: { smoothing: value } }))),
    )));
  }

  function renderAccount() {
    const p = client.preferences;
    const name = input('text', p.displayName, '使用 macOS 用户名');
    name.maxLength = 80;
    const connection = state.settings;
    return node('div', '', group('本机身份', card(
      row('当前 macOS 账户', client.username),
      row('显示名称', '', name, button('保存', () => perform(async () => { await update({ displayName: name.value }); setStatus('已保存显示名称'); }))),
    )), group('模型连接', card(
      row(connection.model || '尚未配置模型', connection.hasApiKey ? '已保存本机密钥' : '当前未保存对话模型密钥',
        button('配置模型', () => openSettings())),
      row('访问凭据', '查看模型和密钥的本机保存状态。',
        button('清除当前密钥', () => perform(async () => updateClient(await api.clearModelKeys())),
          { disabled: !connection.hasApiKey && !connection.hasImageApiKey })),
    )));
  }

  function renderTools() {
    return node('div', '', group('内置能力', card(...Object.entries(client.tools).map(([key, [title, description]]) =>
      row(title, description, toggle(title, client.preferences.tools[key] !== false,
        enabled => update({ tools: { [key]: enabled } })))))),
    group('企业连接', card(row('团队文档、日程、待办和会议', '将所在组织提供的 MCP 配置导入子房。',
      button('管理连接', () => showPage('extensions'))))));
  }

  function renderExtensions() {
    const tabs = [['extensions', '插件'], ['apps', '应用'], ['mcp', 'MCP'], ['skill', '技能'], ['cli', 'CLI'], ['market', '市场']];
    const search = input('search', extensionQuery, '搜索扩展');
    search.setAttribute('aria-label', '搜索扩展');
    const results = node('div', 'hub-extension-results');
    const tabStrip = node('div', 'hub-tabs', ...tabs.map(([id, title]) => {
      const item = button(title, () => { extensionTab = id; extensionQuery = ''; render(); });
      item.setAttribute('aria-pressed', String(extensionTab === id));
      return item;
    }));
    const match = (...labels) => labels.filter(Boolean).join(' ').toLocaleLowerCase().includes(extensionQuery.trim().toLocaleLowerCase());
    const builtIns = ['word', 'pdf', 'excel', 'powerpoint', 'research', 'image', 'computer'];
    const renderRows = () => {
      const controls = [];
      if (extensionTab === 'extensions') {
        for (const id of builtIns) {
          const [label, description] = client.tools[id];
          if (match(label, description, id)) controls.push(row(label, description,
            toggle(label, client.preferences.tools[id] !== false, value => update({ tools: { [id]: value } }))));
        }
      }
      if (extensionTab === 'skill') {
        for (const id of builtIns.slice(0, 4)) {
          const [label, description] = client.tools[id];
          if (match(label, description, id)) controls.push(row(label + ' · 内置技能', description,
            toggle(label + '技能', client.preferences.tools[id] !== false, value => update({ tools: { [id]: value } }))));
        }
      }
      const kind = ['extensions', 'apps'].includes(extensionTab) ? 'extension' : extensionTab;
      for (const item of entries.filter(item => item.kind === kind &&
        (kind !== 'extension' || (item.extensionType === 'app') === (extensionTab === 'apps')) &&
        match(item.title, item.source, item.description))) {
        const sourceStatus = item.extensionType === 'app' ?
          (item.sourceCallable ? '在 ChatGPT 中可用' : '在 ChatGPT 中暂不可用') : '';
        const about = [item.description, item.source, scopeLabels[item.scope], sourceStatus, item.missingConfig && '需要连接配置']
          .filter(Boolean).join(' · ');
        if (kind === 'skill') controls.push(row(item.title, about,
          button('查看说明', () => perform(async () => {
            const { body } = await api.inspectMigrationItem({ id: item.id });
            const explanation = node('pre', 'hub-output', body);
            results.append(explanation);
            explanation.scrollIntoView({ block: 'nearest' });
          })), toggle(item.title, !!item.enabled, async enabled => {
            await api.updateMigratedTool({ id: item.id, enabled });
            await readMigration();
            render();
          })));
        else if (kind === 'extension') controls.push(row(item.title, about,
          node('small', '', item.extensionType === 'app' ? '待配置连接' : '已导入扩展记录')));
        else controls.push(row(item.title, about,
          button('打开', () => window.openMigrationLibrary(kind)),
          toggle(item.title, !item.userDisabled && !item.sourceDisabled && !item.missingConfig, async enabled => {
            await api.updateMigratedTool({ id: item.id, enabled });
            await readMigration();
            render();
          }, item.sourceDisabled || item.missingConfig)));
      }
      if (extensionTab === 'market') {
        if (match('添加 MCP 配置插件技能扩展')) controls.push(row('导入扩展配置', '添加本机或远程 MCP、CLI 和技能定义。', button('添加', () => showPage('import'))));
      }
      results.replaceChildren(card(...(controls.length ? controls : [empty('没有匹配的扩展')])));
    };
    search.oninput = () => { extensionQuery = search.value; renderRows(); };
    renderRows();
    return group('', node('div', 'hub-toolbar hub-split', tabStrip, search), results);
  }

  function renderModels() {
    const current = state.settings;
    const summary = card(row(current.model || '尚未设置当前模型', current.model ? current.baseUrl : '配置对话模型和图片生成服务。',
      button('配置当前模型', () => openSettings(), { id: 'hub-edit-current-model' }),
      button('添加模型', () => { modelForm = {}; profileModelList = undefined; render(); }, { className: 'primary-button' })));
    const editor = modelForm && (() => {
      const form = node('form', 'hub-inset hub-stack');
      const name = input('text', modelForm.name || '', '例如：公司默认模型');
      name.required = true;
      name.maxLength = 80;
      const provider = select(modelForm.provider || 'custom', [['custom', '兼容服务'], ['deepseek', 'DeepSeek 官方']]);
      const url = input('url', modelForm.baseUrl || '', 'https://api.example.com/v1');
      const model = input('text', modelForm.model || '', '模型 ID');
      const key = input('password', '', modelForm.hasKey ? '留空保留同一服务的密钥' : 'API Key');
      const clear = input('checkbox', '');
      function reflectProvider() {
        const fixed = provider.value === 'deepseek';
        url.disabled = fixed;
        model.disabled = fixed;
        if (fixed) { url.value = 'https://api.deepseek.com'; model.value = 'deepseek-flash'; }
      }
      provider.onchange = () => { key.value = ''; reflectProvider(); };
      reflectProvider();
      const save = node('button', 'primary-button', '保存模型');
      save.type = 'submit';
      form.append(field('名称', name), field('供应商', provider), field('服务地址', url), field('模型 ID', model),
        field('访问密钥', key), modelForm.hasKey ? node('label', 'hub-choice', clear, '清除已保存的密钥') : node('span'),
        node('div', 'hub-toolbar hub-end', button('取消', () => { modelForm = undefined; render(); }), save));
      form.onsubmit = event => {
        event.preventDefault();
        void perform(async () => {
          const next = await api.saveModelProfile({ id: modelForm.id, name: name.value, provider: provider.value,
            baseUrl: url.value, model: model.value, apiKey: key.value.trim(), clearKey: clear.checked });
          key.value = '';
          modelForm = undefined;
          updateClient(next);
          setStatus('模型已加密保存。');
        });
      };
      return card(form);
    })();
    const config = node('textarea', 'hub-textarea');
    config.value = JSON.stringify(client.profiles.map(({ name, provider, baseUrl, model }) => ({ name, provider, baseUrl, model })), null, 2);
    config.setAttribute('aria-label', '模型 JSON 配置');
    const json = detail('JSON 配置', node('div', 'hub-stack', config,
      node('div', 'hub-toolbar', button('导入模型 JSON', () => perform(async () => {
        updateClient(await api.importModelProfiles({ text: config.value }));
        setStatus('已保存模型配置。');
      })), button('复制配置', () => perform(async () => {
        await api.copyText({ text: JSON.stringify(client.profiles.map(({ name, provider, baseUrl, model }) =>
          ({ name, provider, baseUrl, model })), null, 2) });
        setStatus('已复制模型配置。');
      })))));
    const profiles = client.profiles.map(profile => {
      const actions = [
        button('使用', () => perform(async () => { updateClient(await api.useModelProfile({ id: profile.id })); setStatus('已切换模型'); })),
        button('编辑', () => { modelForm = profile; render(); }),
        button('读取列表', () => perform(async () => {
          const models = await api.listProfileModels({ id: profile.id });
          profileModelList = { id: profile.id, models };
          render();
        })),
        button('删除', () => perform(async () => updateClient(await api.removeModelProfile({ id: profile.id })))),
      ];
      const selection = profileModelList?.id === profile.id ? row('供应商模型列表',
        profileModelList.models.length ? '选择一个模型 ID 进行配置。' : '服务未返回模型。', select(profile.model,
          [['', '选一个模型'], ...profileModelList.models.map(name => [name, name])], name => {
            if (name) { modelForm = { ...profile, model: name }; render(); }
          })) : null;
      return node('div', 'hub-profile', row(profile.name, [profile.model, profile.baseUrl, profile.hasKey ? '密钥已保存' : '无密钥'].join(' · '), ...actions), selection);
    });
    return node('div', '', group('', summary, editor), group('供应商配置', card(json,
      client.profileError && empty(client.profileError), ...(profiles.length ? profiles : [empty('尚未保存自定义模型')]))));
  }

  function renderBridge() {
    const { bridge: running, preferences: { bridge: options } } = client;
    return node('div', '', group('连接状态', card(
      row(running.running ? '桥接已运行' : '桥接已停止', running.url || '桥接仅监听这台 Mac 的回环地址。',
        button(running.running ? '停止桥接' : '启动桥接', () => perform(async () =>
          updateClient(await api.changeLocalBridge({ start: !running.running }))), { className: 'primary-button' })),
      running.running && row('调用方式', 'POST /tasks 提交，GET /tasks/{id} 查看结果。请求需附 Bearer 令牌。',
        button('复制地址', () => perform(async () => { await api.copyText({ text: running.url }); setStatus('已复制桥接地址'); })),
        button('复制本次令牌', () => perform(async () => { await api.copyBridgeToken(); setStatus('已复制桥接令牌'); }))),
      row('启动子房时自动开启', '重新启动桥接会生成新的会话令牌。', toggle('自动启动桥接', options.autoStart,
        autoStart => update({ bridge: { autoStart } }))),
      row('桥接任务完成通知', '由这台 Mac 显示桌面通知。', toggle('桥接任务完成通知', options.notify,
        notify => update({ bridge: { notify } }))),
    )), group('新会话默认设置', card(
      row('工作目录', options.workspace || '未选择办公目录', button('浏览', () => perform(async () =>
        updateClient(await api.chooseSettingsFolder({ purpose: 'bridge' }))))),
      row('模型', '', select(options.modelProfile, [['', '跟随应用当前模型'], ...client.profiles.map(model => [model.id, model.name])],
        modelProfile => perform(() => update({ bridge: { modelProfile } })))),
      row('权限访问', '办公任务需要在本机窗口确认目录授权。',
        select(options.mode, [['chat', '普通聊天'], ['task', '办公任务 · 请求批准']],
          mode => perform(() => update({ bridge: { mode } })))),
    )));
  }

  function renderWorktrees() {
    const options = client.preferences.worktrees;
    const limit = input('number', options.limit);
    limit.min = 1;
    limit.max = 50;
    limit.onchange = () => perform(() => update({ worktrees: { limit: Number(limit.value) } }));
    const worktreeRows = client.worktrees.map(tree => row(tree.name, tree.directory,
      button('打开', () => perform(async () => {
        const next = await api.openManagedWorktree({ id: tree.id });
        accept(next);
        dialog.close();
        activate(next.activeSessionId);
      })),
      button('在 Finder 中显示', () => perform(() => api.revealManagedWorktree({ id: tree.id }))),
      button('移除', () => perform(async () => updateClient(await api.removeManagedWorktree({ id: tree.id }))))));
    return node('div', '', group('工作树设置', card(
      row('工作树根目录', options.root || client.defaultWorktreeRoot,
        button('浏览', () => perform(async () => updateClient(await api.chooseSettingsFolder({ purpose: 'worktrees' }))))),
      row('创建前获取上游更新', '使用仓库配置的上游，创建时在本机确认。',
        toggle('创建前获取上游更新', options.fetch, fetch => update({ worktrees: { fetch } }))),
      row('自动清理较早的工作树', '仅清理无会话关联、无变更且未移动提交的受管工作树。',
        toggle('自动清理工作树', options.cleanup, cleanup => update({ worktrees: { cleanup } }))),
      row('保留数量', '启用自动清理后保留至少此数量。', limit),
    )), group('受管工作树', node('div', 'hub-toolbar hub-end',
      button('创建工作树', () => perform(async () => updateClient(await api.createManagedWorktree())), { className: 'primary-button' })),
    card(...(worktreeRows.length ? worktreeRows : [empty('暂无受管工作树')]))));
  }

  function renderHooks() {
    const search = input('search', '', '搜索钩子');
    search.setAttribute('aria-label', '搜索钩子');
    const list = node('div', 'hub-stack');
    const results = node('pre', 'hub-output');
    results.hidden = true;
    const populate = () => {
      const query = search.value.trim().toLocaleLowerCase();
      const hooks = entries.filter(item => item.kind === 'hook' &&
        [item.title, item.source, item.hookType, item.detail].join(' ').toLocaleLowerCase().includes(query));
      list.replaceChildren(card(...(hooks.length ? hooks.map(item => row(item.title,
        [item.source, item.matcher, item.hookType, item.detail].filter(Boolean).join(' · '),
        node('small', 'hub-chip', item.reviewed ? '已审核' : '待审核'),
        item.reviewed ? (item.command && !item.missingConfig ? button('试运行', () => perform(async () => {
          const output = await api.executeMigrationTool({ id: item.id });
          if (!output) return;
          results.hidden = false;
          results.textContent = [output.stdout, output.stderr, output.exitCode === undefined ? '' : '退出码 ' + output.exitCode]
            .filter(Boolean).join('\n') || '运行完成';
        })) : null) : button('审核', () => perform(async () => {
          await api.reviewMigrationHook({ id: item.id, reviewed: true });
          await readMigration();
          populate();
        })))) : [empty('没有匹配的钩子')])));
    };
    search.oninput = populate;
    populate();
    return group('', node('div', 'hub-toolbar hub-split', search,
      button('导入定义', () => showPage('import'))), list, results);
  }

  function renderArchive() {
    const archived = orderedSessions().filter(item => item.archived);
    const projects = new Map(entries.filter(item => item.kind === 'project').map(item => [item.id, item.title]));
    const imported = new Map(entries.filter(item => item.kind === 'task').map(item => [item.id, item.projectId]));
    const projectOf = session => session.projectId || imported.get(session.importedId) || session.workspace || '';
    const projectTitle = session => projects.get(projectOf(session)) || session.workspace?.split('/').at(-1);
    const projectChoices = new Map(archived.filter(session => projectTitle(session)).map(session => [projectOf(session), projectTitle(session)]));
    const search = input('search', '', '搜索已归档聊天');
    search.setAttribute('aria-label', '搜索已归档聊天');
    const type = select('all', [['all', '全部类型'], ...Object.entries(modes).map(([value, option]) => [value, option.name])]);
    type.setAttribute('aria-label', '会话类型');
    const project = select('all', [['all', '所有项目'], ...projectChoices]);
    project.setAttribute('aria-label', '项目');
    const results = card();
    function populate() {
      const query = search.value.trim().toLocaleLowerCase();
      const matches = archived.filter(session => (type.value === 'all' || session.mode === type.value) &&
        (project.value === 'all' || projectOf(session) === project.value) &&
        (titleOf(session).toLocaleLowerCase().includes(query) || session.messages.some(message => message.text.toLocaleLowerCase().includes(query))));
      results.replaceChildren(...(matches.length ? matches.map(session => row(titleOf(session),
        [modes[session.mode]?.name, projectTitle(session), formatDate(session.updatedAt)].filter(Boolean).join(' · '),
        button('查看', () => perform(async () => {
          const next = await api.selectSession({ id: session.id });
          accept(next);
          dialog.close();
          activate(session.id);
        })),
        button('恢复', () => perform(async () => {
          accept(await api.updateSession({ id: session.id, archived: false }));
          render();
          setStatus('已恢复会话');
        })))) : [empty(archived.length ? '没有匹配的归档' : '暂无已归档的聊天')]));
    }
    search.oninput = type.onchange = project.onchange = populate;
    populate();
    return group('', node('div', 'hub-toolbar hub-archive-filter', search, type, project), results);
  }

  const renderers = { general: renderGeneral, import: renderImport, personal: renderPersonal,
    appearance: renderAppearance, account: renderAccount, tools: renderTools, extensions: renderExtensions,
    models: renderModels, bridge: renderBridge, worktrees: renderWorktrees, hooks: renderHooks, archive: renderArchive };

  function render() {
    const [, title, description] = sectionsById.get(page);
    $('hubHeading').textContent = page === 'import' && draft ? '核对导入内容' : title;
    $('hubSubtitle').textContent = page === 'import' && draft ? '' : description;
    if (!client) {
      content.replaceChildren(empty(api ? '正在载入设置…' : '请在子房桌面版打开设置。'));
      return;
    }
    content.replaceChildren(...(client.error ? [hint(client.error)] : []), renderers[page]());
  }

  window.openSettingsHub = showHub;
  window.applyClientAppearance = applyClientAppearance;
  window.zifangDisplayName = () => client?.preferences.displayName;
  window.zifangModelProfile = id => client?.profiles.find(model => model.id === id);
  $('hubSearch').oninput = renderNav;
  $('settingsButton').onclick = () => showHub('general');
  $('migrationButton').onclick = () => showHub('import');
  dialog.addEventListener('close', () => {
    draft = undefined;
    chosen.clear();
    modelForm = undefined;
    content.replaceChildren();
  });
  if (api) {
    api.onEvent(event => {
      if (event.type === 'show-session') { dialog.close(); activate(event.sessionId); }
      if (event.type === 'migration-change' && dialog.open && !draft && !busy && page === 'import') {
        void readMigration().then(() => { if (dialog.open && !draft && !busy && page === 'import') render(); });
      }
    });
    void api.clientSettings().then(async data => {
      const previousTheme = localStorage.getItem('zifang.theme');
      if (['system', 'light', 'dark'].includes(previousTheme)) {
        data = await api.updateClientSettings({ appearance: { mode: previousTheme } }).catch(() => data);
        if (data.preferences.appearance.mode === previousTheme) localStorage.removeItem('zifang.theme');
      }
      updateClient(data);
    }).catch(() => {});
  }
})();
