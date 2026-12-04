'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { execFile } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

const stopShortcut = 'CommandOrControl+Alt+Shift+Escape';
const stopShortcutLabel = '⌘⌥⇧Esc';
const permissions = {
  screen: 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
  accessibility: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
};
const keyNames = 'abcdefghijklmnopqrstuvwxyz0123456789'.split('').concat([
  'enter', 'tab', 'space', 'backspace', 'escape', 'home', 'pageup', 'delete', 'end', 'pagedown',
  'left', 'right', 'down', 'up',
]);
const modifierNames = ['command', 'option', 'shift', 'control'];
const toolInput = {
  type: 'object',
  required: ['action'],
  additionalProperties: false,
  properties: {
    action: { type: 'string', enum: ['screenshot', 'click', 'type', 'key', 'scroll'] },
    frame: { type: 'integer', minimum: 1, description: '最近一次返回的截图编号。除截图外均必填' },
    x: { type: 'integer', minimum: 0, maximum: 1000, description: '从屏幕左侧开始的千分比坐标' },
    y: { type: 'integer', minimum: 0, maximum: 1000, description: '从屏幕顶部开始的千分比坐标' },
    button: { type: 'string', enum: ['left', 'right'] },
    count: { type: 'integer', minimum: 1, maximum: 2 },
    text: { type: 'string', minLength: 1, maxLength: 1000 },
    key: { type: 'string', enum: keyNames },
    modifiers: { type: 'array', maxItems: 4, uniqueItems: true, items: { type: 'string', enum: modifierNames } },
    dx: { type: 'integer', minimum: -6, maximum: 6, description: '水平滚动行数，正数向右' },
    dy: { type: 'integer', minimum: -6, maximum: 6, description: '垂直滚动行数，正数向下' },
  },
};

function helperAvailable(helper) {
  try {
    fs.accessSync(helper, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function callHelper(helper, request, signal) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = execFile(helper, [], { signal, timeout: 5000, maxBuffer: 4096 }, (error, out, err) => {
      if (signal?.aborted) return reject(signal.reason);
      if (error) return reject(Error(err.trim().slice(0, 240) || '系统输入助手执行失败'));
      resolve(out);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(request));
  });
}

function createDesktop({ app, desktopCapturer, screen, shell, systemPreferences }) {
  const supported = process.platform === 'darwin';
  const helper = app.isPackaged
    ? path.join(process.resourcesPath, 'zifang-computer')
    : path.join(__dirname, '../dist/native/zifang-computer');

  const screenPermission = () => systemPreferences.getMediaAccessStatus('screen');
  const getNativeState = async signal => JSON.parse(await callHelper(helper, { action: 'status' }, signal));

  return {
    async status() {
      if (!supported) return { supported, helperReady: false, screen: 'unknown', accessibility: false };
      const helperReady = helperAvailable(helper);
      const native = helperReady ? await getNativeState().catch(() => null) : null;
      return { supported, helperReady, screen: screenPermission(), accessibility: native?.allowed === true };
    },
    async openPrivacy(kind) {
      if (!supported || !Object.hasOwn(permissions, kind)) throw Error('系统权限项无效');
      if (kind === 'accessibility') systemPreferences.isTrustedAccessibilityClient(true);
      await shell.openExternal(permissions[kind]);
    },
    async capture(signal) {
      signal.throwIfAborted();
      if (screenPermission() !== 'granted') throw Error('请先授予屏幕录制权限');
      const before = await getNativeState(signal);
      if (before.foreground === process.pid || !before.foreground) throw Error('请先切换到要操作的应用');
      const display = screen.getPrimaryDisplay();
      if ((display.id >>> 0) !== before.display) throw Error('无法配对主屏幕，请重新截图');
      const scale = Math.min(1, 1440 / display.size.width, 1080 / display.size.height);
      const sources = await desktopCapturer.getSources({
        types: ['screen'],
        thumbnailSize: { width: Math.round(display.size.width * scale), height: Math.round(display.size.height * scale) },
      });
      signal.throwIfAborted();
      const image = sources.find(source => source.display_id === String(display.id))?.thumbnail;
      if (!image || image.isEmpty()) throw Error('无法获取主屏幕截图');
      const after = await getNativeState(signal);
      for (const key of ['display', 'foreground', 'width', 'height']) {
        if (before[key] !== after[key]) throw Error('截图时主屏幕或焦点发生变化，请重试');
      }
      return {
        uri: 'data:image/jpeg;base64,' + image.toJPEG(80).toString('base64'),
        size: image.getSize(),
        display: after.display, width: after.width, height: after.height, foreground: after.foreground,
      };
    },
    async input(action, frame, signal) {
      signal.throwIfAborted();
      if (screenPermission() !== 'granted') throw Error('屏幕录制权限已撤销');
      await callHelper(helper, {
        ...action,
        display: frame.display, width: frame.width, height: frame.height, foreground: frame.foreground,
      }, signal);
    },
  };
}

function normalizeAction(args) {
  const { action, x, y, text, key, dx = 0, dy = 0, button = 'left', count = 1, modifiers = [] } = args;
  switch (action) {
    case 'click': return { action, x, y, button, count };
    case 'scroll': return { action, x, y, dx, dy };
    case 'type':
      if (!text || /[\u0000-\u001f\u007f-\u009f]/.test(text)) throw Error('换行或 Tab 请通过按键工具输入');
      return { action, text };
    case 'key': return { action, key, modifiers };
    default: throw Error('未知的电脑操作');
  }
}

const actionLabels = { click: '已点击', type: '已输入文本', key: '已按键', scroll: '已滚动' };

function createComputerTool(desktop, signal, report) {
  let frame;
  let number = 0;
  let busy = false;
  async function capture(prefix = '') {
    frame = null;
    const snapshot = await desktop.capture(signal);
    signal.throwIfAborted();
    const id = ++number;
    frame = { ...snapshot, id, at: Date.now() };
    return { content: [
      { type: 'text', text: prefix + '截图 ' + id + '，' + snapshot.size.width + ' × ' + snapshot.size.height + '。' },
      { type: 'file', mime: 'image/jpeg', name: '主屏幕截图.jpg', uri: snapshot.uri },
    ] };
  }
  return {
    name: 'computer',
    input: toolInput,
    description: '查看并操作用户授权的 Mac 主屏幕。先截图，然后引用最新 frame，坐标为 0–1000。每次只调用一个操作，成功后返回新截图。click 传 x,y、可选 button/count。scroll 传 x,y,dx,dy。type 传普通文本。key 传键名及可选修饰键数组。',
    options: { codemode: false },
    async execute(args) {
      signal.throwIfAborted();
      if (busy) return { content: '电脑工具正忙，请逐个执行操作。' };
      busy = true;
      try {
        if (args.action === 'screenshot') return await capture();
        if (!frame || args.frame !== frame.id || Date.now() - frame.at > 90000) {
          return { content: '请先获取新的截图，再使用最新的 frame 编号。' };
        }
        const action = normalizeAction(args);
        const current = frame;
        frame = null;
        await desktop.input(action, current, signal);
        signal.throwIfAborted();
        const label = actionLabels[action.action];
        report(label);
        await delay(250, undefined, { signal });
        try {
          return await capture(label + '。');
        } catch (error) {
          signal.throwIfAborted();
          return { content: label + '，但未能刷新截图。请先截图核对结果，再决定下一步。' };
        }
      } catch (error) {
        signal.throwIfAborted();
        return { content: error.message };
      } finally {
        busy = false;
      }
    },
  };
}

module.exports = { createDesktop, createComputerTool, stopShortcut, stopShortcutLabel };
