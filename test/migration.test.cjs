'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { zipSync, strToU8 } = require('fflate');
const { Migration, catalogEntries, loadFiles } = require('../src/migration.cjs');
const { runCli, runMcp } = require('../src/migration-tools.cjs');
const { nextOccurrence, MigrationScheduler } = require('../src/migration-schedule.cjs');
const { Runtime } = require('../src/runtime.cjs');

async function temp(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'zifang-migration-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

test('migration preserves scope and tool restrictions without copying inline credentials', async t => {
  const folder = await temp(t);
  const toml = path.join(folder, 'managed_config.toml');
  await fs.writeFile(toml, [
    '[mcp_servers.local]', 'command = "node"', 'args = ["--token", "secret-argument"]', 'enabled_tools = ["read"]',
    '[mcp_servers.local.env]', 'LOCAL_TOKEN = "secret-env-value"',
    '[mcp_servers.remote]', 'url = "https://example.com/mcp"', 'bearer_token_env_var = "MCP_TOKEN"',
  ].join('\n'));
  const resources = await loadFiles([toml], { scope: 'system' });
  assert.equal(resources.length, 2);
  assert.ok(resources.every(item => item.scope === 'system'));
  assert.deepEqual(resources[0].enabledTools, ['read']);
  assert.deepEqual(resources[0].requiredEnv, ['LOCAL_TOKEN']);
  assert.equal(resources[0].missingConfig, true);
  assert.doesNotMatch(JSON.stringify(resources), /secret-/u);
  const [managed] = catalogEntries({ config: { mcp_servers: { system: { command: '/usr/bin/true' } } },
    origins: { 'mcp_servers.system.command': { name: { type: 'mdm' } } } });
  assert.equal(managed.scope, 'system');
});

test('ChatGPT export files restore project grouping, text history and paused scheduled definitions', async t => {
  const directory = await temp(t);
  const archive = path.join(directory, 'export.zip');
  const conversation = {
    id: 'chat-1', project_id: 'project-a', title: 'Review', current_node: 'answer',
    mapping: {
      question: { parent: null, message: { author: { role: 'user' }, content: { content_type: 'text', parts: ['Read the sample.'] } } },
      answer: { parent: 'question', message: { author: { role: 'assistant' }, content: { content_type: 'text', parts: ['Here is the review.'] } } },
    },
  };
  await fs.writeFile(archive, zipSync({
    'projects.json': strToU8(JSON.stringify([{ id: 'project-a', title: 'Product' }])),
    'conversations-001.json': strToU8(JSON.stringify([conversation])),
    'scheduled_tasks.json': strToU8(JSON.stringify([{ id: 'brief', title: 'Weekly digest', instructions: 'Collect highlights',
      schedule: { rrule: 'FREQ=WEEKLY;BYDAY=MO', timezone: 'Asia/Shanghai' }, status: 'active' }])),
    'auth.json': strToU8('{"apiKey":"source-secret"}'),
  }));
  const source = await loadFiles([archive]);
  const store = new Migration(path.join(directory, 'migration.json'));
  const preview = store.preview(source);
  assert.equal(store.index().length, 0);
  assert.ok(preview.entries.every(item => item.messages === undefined));
  await store.commit({ draftId: preview.id, ids: preview.entries.map(entry => entry.id) });
  const [task] = store.index().filter(item => item.kind === 'task');
  assert.equal(store.item(task.projectId).title, 'Product');
  assert.equal(store.item(task.id).messages.length, 2);
  const [schedule] = store.index().filter(item => item.kind === 'schedule');
  assert.equal(schedule.rule, 'FREQ=WEEKLY;BYDAY=MO');
  assert.ok(!schedule.enabled);
  const saved = await fs.readFile(store.file, 'utf8');
  assert.doesNotMatch(saved, /source-secret/u);
  const updated = store.preview(source);
  await store.commit({ draftId: updated.id, ids: updated.entries.map(entry => entry.id) });
  const restored = new Migration(store.file);
  await restored.load();
  assert.equal(restored.index().length, 3);
  const runtime = new Runtime({ file: path.join(directory, 'state.json') });
  const opened = runtime.openImported(restored.item(task.id));
  assert.equal(runtime.session(opened.sessionId).messages.at(-1).text, 'Here is the review.');
  assert.equal(runtime.openImported(restored.item(task.id)).sessionId, opened.sessionId);
});

test('an imported CLI and stdio MCP use the imported executable and allowed tool names', async () => {
  const [cli] = catalogEntries({ cli: [{ name: 'sample', command: process.execPath, args: ['-e', 'process.stdout.write(process.argv[1])', ' two words '] }] });
  assert.deepEqual(await runCli(cli, new AbortController().signal), { stdout: ' two words ', stderr: '' });
  const script = `const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
    const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
    const app = new McpServer({name: 'sample', version: '1.0.0'});
    for (const name of ['read', 'write']) app.registerTool(name, {}, async () => ({content:[{type:'text',text:name}]}));
    app.connect(new StdioServerTransport());`;
  const [item] = catalogEntries({ mcpServers: { sample: { command: process.execPath, cwd: process.cwd(), args: ['-e', script], enabled_tools: ['read'] } } });
  const signal = new AbortController().signal;
  const { tools } = await runMcp(item, {}, signal);
  assert.deepEqual(tools.map(tool => tool.name), ['read']);
  assert.match((await runMcp(item, { name: 'read', arguments: {} }, signal)).result, /"text":"read"/u);
  await assert.rejects(runMcp(item, { name: 'write', arguments: {} }, signal), /超出/u);
});

test('scheduled import uses the declared timezone and executes one persisted occurrence after enable', async t => {
  const item = { timeZone: 'Asia/Shanghai', rule: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0;BYSECOND=0', startsAt: '2026-11-24T01:00:00Z' };
  assert.equal(nextOccurrence(item, new Date('2026-11-24T00:00:00Z')), '2026-11-24T01:00:00.000Z');
  const directory = await temp(t);
  const store = new Migration(path.join(directory, 'migration.json'));
  const scheduledFor = new Date(Date.now() + 120000).toISOString();
  const [entry] = catalogEntries({ schedules: [{ name: 'Review', prompt: 'Prepare a brief', startAt: scheduledFor }] });
  const draft = store.preview([entry]);
  await store.commit({ draftId: draft.id, ids: [entry.id] });
  let calls = 0;
  const scheduler = new MigrationScheduler(store, { state: { settings: { model: 'fixture' } },
    openImported: () => ({ sessionId: 'draft' }), sendMessage: () => { calls++; }, runs: new Map(), session: () => ({ status: 'completed' }) });
  scheduler.start();
  t.after(() => scheduler.stop());
  const due = new Date(Date.now() + 240000);
  await scheduler.tick(due);
  assert.equal(calls, 0);
  await scheduler.setEnabled(entry.id, true);
  await Promise.all([scheduler.tick(due), scheduler.tick(due)]);
  assert.equal(calls, 1);
  assert.equal(store.item(entry.id).lastStatus, '已完成');
  assert.equal(store.item(entry.id).enabled, false);
});
