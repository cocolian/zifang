'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const tools = {
  word: ['Word', '创建、编辑和读取文档'],
  pdf: ['PDF', '读取和核对 PDF'],
  excel: ['Excel', '读取和生成工作簿'],
  powerpoint: ['PowerPoint', '生成和读取演示文稿'],
  research: ['联网检索', '查找官方原文和出处'],
  image: ['图片生成', '生成图片并调用视觉验收'],
  computer: ['电脑操作', '在确认后操作本机桌面'],
  mcp: ['MCP', '在确认后连接已配置的服务'],
  cli: ['本机 CLI', '在确认后运行已配置的可执行文件'],
};

const defaultAppearance = {
  mode: 'system', light: {}, dark: {}, uiFont: 'system', contentFont: 'interface', codeFont: 'system',
  uiSize: 14, codeSize: 13, contrast: 50, translucent: false, pointer: false, motion: 'system',
  diff: 'color', smoothing: true,
};
const defaults = {
  keepAwake: true, desktopNotifications: false, displayName: '',
  instructions: '', tone: 'default', memoryEnabled: false, memoryFromTools: false,
  appearance: defaultAppearance, tools: {}, bridge: { autoStart: false, notify: false, workspace: '', modelProfile: '', mode: 'chat' },
  worktrees: { root: '', fetch: false, cleanup: false, limit: 15 },
};

const preferencesKeys = Object.keys(defaults);

function oneOf(value, valid, label) {
  if (!valid.includes(value)) throw Error('无效的' + label);
  return value;
}

function boolean(value) {
  if (typeof value !== 'boolean') throw Error('无效的开关值');
  return value;
}

function text(value, max) {
  if (typeof value !== 'string' || value.length > max || value.includes('\u0000')) throw Error('输入内容过长或无效');
  return value.trim();
}

function integer(value, min, max) {
  if (!Number.isInteger(value) || value < min || value > max) throw Error('数字超出允许范围');
  return value;
}

function directory(value) {
  const checked = text(value, 4096);
  if (checked && !path.isAbsolute(checked)) throw Error('请选择本机目录');
  return checked;
}

function palette(colors) {
  if (!colors || typeof colors !== 'object' || Array.isArray(colors)) throw Error('主题配色格式无效');
  const entries = Object.entries(colors);
  if (!entries.every(([key, color]) => ['accent', 'canvas', 'ink'].includes(key) &&
    typeof color === 'string' && /^#[\da-f]{6}$/iu.test(color))) throw Error('请输入 6 位十六进制颜色');
  return Object.fromEntries(entries.map(([key, color]) => [key, color.toLowerCase()]));
}

function appearance(value, previous) {
  const next = { ...previous, ...value };
  return {
    mode: oneOf(next.mode, ['system', 'light', 'dark'], '主题模式'),
    light: palette(next.light), dark: palette(next.dark),
    uiFont: oneOf(next.uiFont, ['system', 'serif', 'mono'], '界面字体'),
    contentFont: oneOf(next.contentFont, ['interface', 'system', 'serif', 'mono'], '内容字体'),
    codeFont: oneOf(next.codeFont, ['system', 'menlo', 'courier'], '等宽字体'),
    uiSize: integer(next.uiSize, 12, 20), codeSize: integer(next.codeSize, 10, 21),
    contrast: integer(next.contrast, 0, 100), translucent: boolean(next.translucent), pointer: boolean(next.pointer),
    motion: oneOf(next.motion, ['system', 'reduce', 'allow'], '动态效果'),
    diff: oneOf(next.diff, ['color', 'sign'], '差异标记'), smoothing: boolean(next.smoothing),
  };
}

function applyPreferences(previous, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch) || Object.keys(patch).some(key => !preferencesKeys.includes(key))) {
    throw Error('设置格式无效');
  }
  const next = { ...previous };
  for (const key of ['keepAwake', 'desktopNotifications', 'memoryEnabled', 'memoryFromTools']) {
    if (Object.hasOwn(patch, key)) next[key] = boolean(patch[key]);
  }
  if (Object.hasOwn(patch, 'displayName')) next.displayName = text(patch.displayName, 80);
  if (Object.hasOwn(patch, 'instructions')) next.instructions = text(patch.instructions, 12000);
  if (Object.hasOwn(patch, 'tone')) next.tone = oneOf(patch.tone, ['default', 'warm', 'concise', 'professional'], '回复语气');
  if (Object.hasOwn(patch, 'appearance')) next.appearance = appearance(patch.appearance, previous.appearance);
  if (Object.hasOwn(patch, 'tools')) {
    next.tools = { ...previous.tools };
    for (const [name, enabled] of Object.entries(patch.tools || {})) {
      if (!Object.hasOwn(tools, name)) throw Error('未知工具');
      next.tools[name] = boolean(enabled);
    }
  }
  if (Object.hasOwn(patch, 'bridge')) {
    const bridge = { ...previous.bridge, ...patch.bridge };
    next.bridge = { autoStart: boolean(bridge.autoStart), notify: boolean(bridge.notify),
      workspace: directory(bridge.workspace), modelProfile: text(bridge.modelProfile, 80),
      mode: oneOf(bridge.mode, ['chat', 'task'], '桥接会话模式') };
  }
  if (Object.hasOwn(patch, 'worktrees')) {
    const tree = { ...previous.worktrees, ...patch.worktrees };
    next.worktrees = { root: directory(tree.root), fetch: boolean(tree.fetch), cleanup: boolean(tree.cleanup),
      limit: integer(tree.limit, 1, 50) };
  }
  return next;
}

class ClientPreferences {
  constructor(file) {
    this.file = file;
    this.state = { preferences: structuredClone(defaults), memories: [], worktrees: [] };
    try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      this.state = { preferences: applyPreferences(this.state.preferences, saved.preferences || {}),
        memories: Array.isArray(saved.memories) ? saved.memories.slice(0, 60) : [],
        worktrees: Array.isArray(saved.worktrees) ? saved.worktrees.slice(0, 100) : [] };
    } catch (error) {
      if (error.code !== 'ENOENT') this.error = '本机设置暂时无法读取。保存前请检查配置文件。';
    }
  }

  persist(patch) {
    if (this.error) throw Error(this.error);
    const next = { ...this.state, ...patch };
    const temporary = this.file + '.' + randomUUID() + '.tmp';
    try {
      fs.writeFileSync(temporary, JSON.stringify(next), { flag: 'wx', mode: 0o600, flush: true });
      fs.renameSync(temporary, this.file);
      this.state = next;
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }

  update(patch) { this.persist({ preferences: applyPreferences(this.state.preferences, patch) }); }
  enabled(name) { return this.state.preferences.tools[name] !== false; }

  context() {
    const { instructions, tone, memoryEnabled } = this.state.preferences;
    const toneText = { warm: '语气亲切自然。', concise: '回复简明，先给出结论。', professional: '保持专业语气，确保术语准确。' }[tone];
    const memory = memoryEnabled ? this.state.memories.slice(0, 12).map(item => item.text) : [];
    return [...(instructions ? [instructions] : []), ...(toneText ? [toneText] : []),
      ...(memory.length ? ['用户保存的长期偏好：' + JSON.stringify(memory)] : [])].join('\n').slice(0, 14500);
  }

  remember(prompt, mode) {
    const { memoryEnabled, memoryFromTools } = this.state.preferences;
    if (!memoryEnabled || (mode !== 'chat' && !memoryFromTools)) return;
    const value = /^\s*(?:请记住[：:\s]*|记住[：:]\s*|remember (?:that )?)([^\n]{2,400})\s*[。.]?\s*$/iu.exec(prompt)?.[1]?.trim();
    if (!value || /\b(?:api.?key|password|token|secret|sk-\w+)\b|密码|密钥|令牌/iu.test(value)) return;
    if (this.state.memories.some(item => item.text === value)) return;
    this.persist({ memories: [{ id: randomUUID(), text: value, at: Date.now() }, ...this.state.memories].slice(0, 60) });
  }

  clearMemory(id) { this.persist({ memories: id ? this.state.memories.filter(item => item.id !== id) : [] }); }
}

module.exports = { ClientPreferences, defaultAppearance, defaults, tools };
