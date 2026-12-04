'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { catalogEntries, loadFiles, readFile } = require('./migration.cjs');
const { discoverCodex } = require('./codex-import.cjs');

const labels = { codex: '本机 Codex', claude: 'Claude Code', chatgpt: 'ChatGPT 导出', files: '配置或归档' };

async function regular(file, maximum) {
  const stat = await fs.lstat(file).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!stat?.isFile() || !stat.size || stat.size > maximum) return '';
  return (await readFile(file, maximum)).toString('utf8');
}

async function dirEntries(folder) {
  return fs.readdir(folder, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
}

async function json(file) {
  const value = await regular(file, 8 * 1024 * 1024);
  if (!value) return {};
  try { return JSON.parse(value) || {}; }
  catch { throw Error(path.basename(file) + ' 不是有效 JSON'); }
}

async function skillsIn(folders) {
  const skills = [];
  for (const folder of folders) {
    for (const entry of (await dirEntries(folder)).filter(entry => entry.isDirectory()).slice(0, 100)) {
      const content = await regular(path.join(folder, entry.name, 'SKILL.md'), 24000);
      if (!content) continue;
      const header = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/u.exec(content);
      const description = /^description:\s*(.*)$/mu.exec(header?.[1] || '')?.[1] || '';
      const text = header ? content.slice(header[0].length) : content;
      skills.push({ name: entry.name, description, text });
    }
  }
  return skills;
}

function claudeThread(raw, fallback) {
  const turns = [];
  let cwd, id, title;
  for (const line of raw.split('\n')) {
    let item;
    try { item = JSON.parse(line); } catch { continue; }
    if (!item || item.isSidechain || item.isMeta) continue;
    if (item.type === 'custom-title' || item.type === 'summary') title ||= item.customTitle || item.summary;
    if (!['user', 'assistant'].includes(item.type) || item.message?.role !== item.type) continue;
    const content = item.message.content;
    const text = typeof content === 'string' ? content :
      (Array.isArray(content) ? content : []).filter(part => part?.type === 'text').map(part => part.text).join('\n');
    if (!text.trim() || /^\s*<(?:local-command|command-name|system-reminder)\b/u.test(text)) continue;
    cwd ||= typeof item.cwd === 'string' && path.isAbsolute(item.cwd) ? item.cwd : undefined;
    id ||= item.sessionId;
    const previous = turns.at(-1);
    if (previous?.role === item.type) previous.text = (previous.text + '\n' + text).slice(0, 40000);
    else turns.push({ role: item.type, text: text.slice(0, 40000) });
  }
  const first = turns.findIndex(turn => turn.role === 'user');
  if (first < 0) return null;
  const messages = turns.slice(Math.max(first, turns.length - 160));
  if (messages[0].role !== 'user') messages.shift();
  return { id: id || fallback, cwd, title: String(title || turns[first].text).replace(/\s+/gu, ' ').slice(0, 120), messages };
}

async function claudeSessions(folder) {
  const files = [];
  const directories = (await dirEntries(folder)).filter(entry => entry.isDirectory()).slice(0, 100);
  for (const directory of directories) {
    const location = path.join(folder, directory.name);
    for (const entry of (await dirEntries(location)).filter(entry => entry.isFile() && entry.name.endsWith('.jsonl')).slice(0, 350)) {
      files.push(path.join(location, entry.name));
    }
  }
  const threads = [];
  let remaining = 24 * 1024 * 1024;
  for (const file of files.sort().slice(0, 180)) {
    const content = await regular(file, Math.min(1024 * 1024, remaining));
    remaining -= Buffer.byteLength(content);
    const thread = content && claudeThread(content, path.basename(file, '.jsonl'));
    if (thread) threads.push(thread);
    if (remaining < 4096) break;
  }
  return threads;
}

async function discoverClaude({ home = os.homedir(), directory = process.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'),
  managed = '/Library/Application Support/ClaudeCode' } = {}) {
  const [user, settings, instructions, skills, threads, policy, managedMcp] = await Promise.all([
    json(directory === path.join(home, '.claude') ? path.join(home, '.claude.json') : path.join(directory, '.claude.json')),
    json(path.join(directory, 'settings.json')),
    regular(path.join(directory, 'CLAUDE.md'), 24000),
    skillsIn([path.join(directory, 'skills'), path.join(directory, 'skills/synced')]),
    claudeSessions(path.join(directory, 'projects')),
    json(path.join(managed, 'managed-settings.json')),
    json(path.join(managed, 'managed-mcp.json')),
  ]);
  const source = labels.claude;
  const entries = catalogEntries({ ...settings, mcpServers: user.mcpServers || settings.mcpServers, skills, threads,
    instructions: instructions && { 'CLAUDE.md': instructions } }, { source });
  for (const [cwd, project] of Object.entries(user.projects || {}).slice(0, 100)) {
    if (!path.isAbsolute(cwd)) continue;
    entries.push(...catalogEntries({ projects: [{ cwd }], mcpServers: project?.mcpServers },
      { scope: 'project', source: source + ' · ' + path.basename(cwd) }).map(item =>
      item.kind === 'mcp' && !item.cwd ? { ...item, cwd } : item));
  }
  return [...entries, ...catalogEntries({ ...policy, mcpServers: managedMcp.mcpServers || policy.mcpServers }, { source, scope: 'system' })];
}

async function codexLibrary() {
  const folder = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const [body, skills] = await Promise.all([
    regular(path.join(folder, 'AGENTS.md'), 24000),
    skillsIn([path.join(folder, 'skills')]),
  ]);
  return catalogEntries({ instructions: body && { 'AGENTS.md': body }, skills }, { source: labels.codex });
}

async function readSource(source) {
  if (source.type === 'codex') return [...await discoverCodex(), ...await codexLibrary()];
  if (source.type === 'claude') return discoverClaude();
  if (['chatgpt', 'files'].includes(source.type)) return loadFiles(source.files, { scope: source.scope,
    ...(source.type === 'chatgpt' && { source: labels.chatgpt }) });
  throw Error('不支持此导入来源');
}

module.exports = { labels, readSource, discoverClaude };
