'use strict';

const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { SSEClientTransport } = require('@modelcontextprotocol/sdk/client/sse.js');

const run = promisify(execFile);

function executionEnvironment(item) {
  if (item.sourceDisabled) throw Error('来源配置已停用此资源');
  if (item.missingConfig) throw Error('请先提供可运行的命令、MCP 地址或授权配置，再重新导入');
  const env = {};
  for (const name of ['HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'TERM', ...item.requiredEnv]) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  env.PATH = [...new Set([...(process.env.PATH || '').split(path.delimiter).filter(path.isAbsolute),
    '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', path.join(os.homedir(), '.local/bin')])].join(path.delimiter);
  const missing = item.requiredEnv.filter(name => !env[name]);
  if (missing.length) throw Error('本机还需配置环境变量 ' + missing.join('、'));
  return env;
}

async function localCommand(item, env) {
  const cwd = item.cwd || os.homedir();
  if (!path.isAbsolute(cwd) || !(await fs.stat(cwd).catch(() => null))?.isDirectory()) throw Error('工具的工作目录不可用');
  const command = item.command.replace(/^~\//u, os.homedir() + '/');
  const candidates = path.isAbsolute(command) ? [command] : !command.includes('/') ?
    env.PATH.split(path.delimiter).map(directory => path.join(directory, command)) : [];
  for (const candidate of candidates) {
    try {
      await fs.access(candidate, constants.X_OK);
      if ((await fs.stat(candidate)).isFile()) return { command: candidate, cwd };
    } catch { /* Try the next executable on PATH. */ }
  }
  throw Error('本机找不到配置的 CLI 可执行文件');
}

async function runCli(item, signal) {
  const env = executionEnvironment(item);
  const { command, cwd } = await localCommand(item, env);
  try {
    const { stdout, stderr } = await run(command, item.args, { cwd, env, signal, timeout: 60000, maxBuffer: 65536 });
    return { stdout, stderr };
  } catch (error) {
    if (typeof error.code === 'number') return { stdout: error.stdout, stderr: error.stderr, exitCode: error.code };
    throw Error('CLI 未完成，检查本机权限、执行时限和输出大小');
  }
}

function isAllowed(item, name) {
  return (!item.enabledTools || item.enabledTools.includes(name)) && !item.disabledTools.includes(name);
}

async function runMcp(item, operation, signal) {
  const env = executionEnvironment(item);
  let transport;
  if (item.transport === 'stdio') {
    const { command, cwd } = await localCommand(item, env);
    transport = new StdioClientTransport({ command, args: item.args, env, cwd, stderr: 'ignore' });
  } else {
    const headers = Object.fromEntries(item.headers.map(([name, ref]) => [name, env[ref]]));
    if (item.bearer) headers.Authorization = 'Bearer ' + env[item.bearer];
    const url = new URL(item.url);
    const options = { requestInit: { headers, redirect: 'error' } };
    transport = item.transport === 'sse' ? new SSEClientTransport(url, options) : new StreamableHTTPClientTransport(url, options);
  }
  const client = new Client({ name: 'Zifang', version: '1.0.0' });
  const options = { timeout: 20000, signal };
  const abort = () => { void client.close().catch(() => {}); };
  signal.addEventListener('abort', abort, { once: true });
  try {
    signal.throwIfAborted();
    await client.connect(transport, options);
    if (operation.name) {
      if (!isAllowed(item, operation.name)) throw Error('此 MCP 工具超出来源配置允许的范围');
      const result = await client.callTool({ name: operation.name, arguments: operation.arguments }, undefined, options);
      return { result: JSON.stringify(result).slice(0, 64000) };
    }
    const result = await client.listTools(undefined, options);
    return { tools: result.tools.filter(tool => isAllowed(item, tool.name)).slice(0, 100).map(tool => ({
      name: tool.name, description: tool.description?.slice(0, 500) || '', schema: JSON.stringify(tool.inputSchema).slice(0, 6000),
    })) };
  } finally {
    signal.removeEventListener('abort', abort);
    await client.close().catch(() => {});
  }
}

module.exports = { runCli, runMcp };
