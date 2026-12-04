'use strict';

const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { catalogEntries, loadFiles, readFile } = require('./migration.cjs');
const { readDesktopSidebar } = require('./desktop-sidebar.cjs');

const source = '本机 Codex';

async function codexExecutable() {
  const dirs = ['/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin',
    path.join(os.homedir(), 'Applications/ChatGPT.app/Contents/Resources/codex-cli/bin'),
    ...(process.env.PATH || '').split(path.delimiter), ...[
    path.join(os.homedir(), '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin', '/Applications/Codex.app/Contents/Resources',
  ]];
  for (const directory of new Set(dirs.filter(path.isAbsolute))) {
    const filename = path.join(directory, 'codex');
    try {
      await fs.access(filename, constants.X_OK);
      if ((await fs.stat(filename)).isFile()) return filename;
    } catch { /* Try the next installed location. */ }
  }
  throw Error('本机找不到 Codex CLI，可选择已导出的 JSON 或配置文件');
}

async function withCodex(use, { executable, experimentalApi = false } = {}) {
  const binary = executable || await codexExecutable();
  const child = spawn(binary, ['app-server', '--listen', 'stdio://'], { cwd: os.homedir(), stdio: ['pipe', 'pipe', 'ignore'] });
  const lines = createInterface({ input: child.stdout });
  const pending = new Map();
  let sequence = 0;
  function failPending() {
    for (const reject of pending.values()) reject(new Error('本机 Codex 读取已停止'));
    pending.clear();
  }
  child.once('error', failPending).once('exit', failPending);
  child.stdin.on('error', failPending);
  lines.on('line', line => {
    let reply;
    try { reply = JSON.parse(line); } catch { return; }
    const resolve = pending.get(reply.id);
    if (resolve) resolve(reply.error ? new Error('本机 Codex 无法读取此项') : null, reply.result);
  });
  function request(method, params) {
    return new Promise((resolve, reject) => {
      const id = ++sequence;
      const timeout = setTimeout(() => {
        pending.delete(id);
        reject(new Error('本机 Codex 读取超时'));
      }, 8000);
      pending.set(id, (error, value) => {
        clearTimeout(timeout);
        pending.delete(id);
        if (error) reject(error); else resolve(value);
      });
      child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
    });
  }
  try {
    await request('initialize', { clientInfo: { name: 'zifang_migration', title: 'Zifang Migration', version: '1.0.0' },
      ...(experimentalApi && { capabilities: { experimentalApi: true } }) });
    child.stdin.write('{"method":"initialized"}\n');
    return await use(request);
  } finally {
    failPending();
    lines.close();
    child.stdin.end();
    child.kill('SIGTERM');
  }
}

async function discoverCodex() {
  const entries = await withCodex(async call => {
    const config = await call('config/read', { includeLayers: true });
    const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
    const sidebar = await readDesktopSidebar(call, async () =>
      JSON.parse((await readFile(path.join(home, '.codex-global-state.json'), 96 * 1024 * 1024)).toString('utf8')), home);
    return [...catalogEntries(config, { source }), ...sidebarEntries(sidebar)];
  }, { experimentalApi: true });
  const folder = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'automations');
  let directories = [];
  try { directories = await fs.readdir(folder, { withFileTypes: true }); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const inputs = [];
  for (const entry of directories.filter(entry => entry.isDirectory()).slice(0, 80)) {
    const filename = path.join(folder, entry.name, 'automation.toml');
    try { if ((await fs.lstat(filename)).isFile()) inputs.push(filename); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return inputs.length ? [...entries, ...(await loadFiles(inputs))] : entries;
}

async function readCodexThread(threadId) {
  if (typeof threadId !== 'string' || !threadId || threadId.length > 120) throw Error('会话 ID 无效');
  return withCodex(call => call('thread/read', { threadId, includeTurns: true }));
}

function sidebarEntries(sidebar) {
  const projects = sidebar.projects;
  const codex = catalogEntries({ projects, tasks: sidebar.tasks.filter(task => !task.chatgptSidebarTask) }, { source });
  const cloud = catalogEntries({ projects, tasks: sidebar.tasks.filter(task => task.chatgptSidebarTask) },
    { source: '本机 ChatGPT' }).filter(item => item.kind === 'task');
  return [...codex, ...cloud];
}

module.exports = { discoverCodex, readCodexThread, withCodex, sidebarEntries };
