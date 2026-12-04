'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { ClientPreferences } = require('../src/client-preferences.cjs');
const { ModelProfiles } = require('../src/model-profiles.cjs');
const { Migration, catalogEntries } = require('../src/migration.cjs');
const { discoverClaude } = require('../src/migration-sources.cjs');
const { Worktrees } = require('../src/worktrees.cjs');
const { LocalBridge } = require('../src/local-bridge.cjs');
const { Runtime } = require('../src/runtime.cjs');
const { openWorkspace } = require('../src/office/workspace.cjs');
const { connectOffice } = require('../src/office/mcp.cjs');

async function temporary(t) {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'zifang-settings-'));
  t.after(() => fs.rm(folder, { force: true, recursive: true }));
  return await fs.realpath(folder);
}

test('migration history and synced source selection persist without silently enabling new tools or schedules', async t => {
  const folder = await temporary(t);
  const file = path.join(folder, 'migration.json');
  const source = { type: 'files', label: 'Audit fixture', files: [path.join(folder, 'source.json')], scope: 'system' };
  const begin = catalogEntries({ cli: [{ name: 'keep', command: '/usr/bin/true' }, { name: 'exclude', command: '/usr/bin/true' }],
    schedules: [{ id: 'sample', name: 'schedule', prompt: 'initial', startAt: '2026-12-01T00:00:00Z' }] });
  const migration = new Migration(file);
  const draft = migration.preview(begin, source);
  await migration.commit({ draftId: draft.id, ids: begin.filter(item => item.title !== 'exclude').map(item => item.id) });
  assert.deepEqual(migration.sources(), []);
  assert.equal(migration.dashboard().history[0].groups.cli.count, 1);
  assert.equal(migration.dashboard().sources[0].files, undefined);
  await migration.syncPreferences({ enabled: true, kinds: ['cli', 'schedule'] });
  const id = migration.sources()[0].id;
  const enabledSchedule = migration.index().find(item => item.kind === 'schedule');
  await migration.update(enabledSchedule.id, { enabled: true, nextRun: enabledSchedule.startsAt });
  const after = catalogEntries({
    cli: [{ name: 'keep', command: '/usr/bin/true' }, { name: 'exclude', command: '/usr/bin/true' }],
    mcpServers: { newMcp: { command: '/usr/bin/true' } },
    schedules: [{ id: 'sample', name: 'schedule', prompt: 'changed', startAt: '2026-12-01T00:00:00Z' }],
  });
  assert.equal(await migration.applySync(id, after), 1);
  assert.equal(migration.dashboard().history[0].automatic, true);
  assert.equal(migration.index().length, 2);
  assert.ok(!migration.item(enabledSchedule.id).enabled);
  assert.equal(await migration.applySync(id, after), 0);
  const loaded = new Migration(file);
  await loaded.load();
  assert.equal(loaded.dashboard().history.length, 2);
  assert.deepEqual(loaded.dashboard().sync, { enabled: true, kinds: ['cli', 'schedule'] });
  assert.equal(loaded.sources()[0].files[0], source.files[0]);
});

test('Claude fixture imports visible messages, settings, skills and managed tools without copying account secrets', async t => {
  const home = await temporary(t);
  const claude = path.join(home, '.claude');
  const managed = path.join(home, 'Managed');
  const records = path.join(claude, 'projects', 'fixture');
  const skill = path.join(claude, 'skills', 'note');
  await Promise.all([records, skill, managed].map(dir => fs.mkdir(dir, { recursive: true })));
  await Promise.all([
    fs.writeFile(path.join(home, '.claude.json'), JSON.stringify({
      oauthAccount: { secret: 'do-not-copy' }, mcpServers: { scoped: { command: '/usr/bin/true' } },
      projects: { [home]: { mcpServers: { project: { command: '/usr/bin/true' } } } },
    })),
    fs.writeFile(path.join(claude, 'settings.json'), JSON.stringify({ model: 'sonnet', enabledPlugins: { notes: true },
      hooks: { Stop: [{ hooks: [{ type: 'command', command: '/usr/bin/true' }] }] } })),
    fs.writeFile(path.join(claude, 'CLAUDE.md'), 'Use specific cited sources.'),
    fs.writeFile(path.join(skill, 'SKILL.md'), '---\ndescription: Summarize a note.\n---\nRead the note and preserve the source.'),
    fs.writeFile(path.join(managed, 'managed-mcp.json'), JSON.stringify({ mcpServers: { company: { command: '/usr/bin/true' } } })),
    fs.writeFile(path.join(records, 'fixture.jsonl'), [
      { type: 'user', cwd: home, sessionId: 'thread', message: { role: 'user', content: 'Summarize the note' } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Visible answer' },
        { type: 'tool_use', input: { ignored: 'do-not-copy' } }] } },
    ].map(row => JSON.stringify(row)).join('\n')),
  ]);
  const entries = await discoverClaude({ home, directory: claude, managed });
  assert.ok(entries.some(item => item.title === 'company' && item.scope === 'system'));
  assert.ok(entries.some(item => item.title === 'project' && item.scope === 'project' && item.cwd === home));
  assert.ok(entries.some(item => item.kind === 'settings' && item.model === 'sonnet'));
  assert.ok(entries.some(item => item.kind === 'extension' && item.title === 'notes'));
  assert.ok(entries.some(item => item.kind === 'skill' && item.description === 'Summarize a note.'));
  assert.ok(entries.some(item => item.kind === 'hook' && !item.command && !item.reviewed));
  assert.equal(entries.find(item => item.kind === 'task').messages.at(-1).text, 'Visible answer');
  assert.doesNotMatch(JSON.stringify(entries), /do-not-copy/u);
});

test('preferences update atomically and inject opted-in instructions and memory into completed chat turns', async t => {
  const folder = await temporary(t);
  const file = path.join(folder, 'preferences.json');
  const preferences = new ClientPreferences(file);
  preferences.update({ keepAwake: false, memoryEnabled: true, instructions: 'Use short reports.', appearance: { mode: 'dark' },
    tone: 'professional', tools: { research: false, computer: false } });
  assert.throws(() => preferences.update({ appearance: { light: { accent: 'broken' } } }), /颜色/u);
  preferences.remember('Remember that I use metric units', 'chat');
  preferences.remember('请记住我希望阅读短纪要', 'task');
  preferences.remember('Remember that my token is fake', 'chat');
  const restored = new ClientPreferences(file);
  assert.equal(restored.state.preferences.appearance.mode, 'dark');
  assert.equal(restored.state.memories.length, 1);
  const runtime = new Runtime({ file: path.join(folder, 'state.json'), preferences: restored,
    fetcher: async (_url, options) => {
      const body = JSON.parse(options.body);
      assert.match(body.messages[0].content, /Use short reports.*metric units/u);
      return new Response('data: {"choices":[{"delta":{"content":"Done"},"finish_reason":"stop"}]}\n\n',
        { headers: { 'content-type': 'text/event-stream' } });
    } });
  runtime.saveSettings({ model: 'local-fixture' });
  const chat = runtime.createSession({ mode: 'chat' }).activeSessionId;
  runtime.sendMessage({ sessionId: chat, text: '记住：优先保留出处' });
  await runtime.runs.get(chat).done;
  assert.equal(runtime.session(chat).status, 'completed');
  assert.equal(restored.state.memories.length, 2);
  const computer = runtime.createSession({ mode: 'computer' }).activeSessionId;
  assert.throws(() => runtime.prepareComputer({ sessionId: computer, text: '截图' }), /已在工具设置中关闭/u);
  restored.clearMemory();
  assert.equal(new ClientPreferences(file).state.memories.length, 0);
});

test('saved model profiles keep credentials private and bind them to the saved endpoint', async t => {
  const file = path.join(await temporary(t), 'models.enc');
  const safeStorage = {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async json => Buffer.from(Buffer.from(json).toString('base64')),
    decryptStringAsync: async encoded => ({ result: Buffer.from(encoded.toString(), 'base64').toString() }),
  };
  const origin = 'https://model.example/v1';
  const profiles = new ModelProfiles(file, safeStorage, async (url, options) => {
    assert.equal(url, origin + '/models');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.authorization, 'Bearer fixture-key');
    return new Response(JSON.stringify({ data: [{ id: 'fixture-alpha' }] }));
  });
  const [added] = await profiles.save({ name: 'Primary', baseUrl: origin, model: 'fixture', apiKey: 'fixture-key' });
  assert.equal(added.hasKey, true);
  assert.doesNotMatch(JSON.stringify(added), /fixture-key/u);
  assert.deepEqual(await profiles.listModels(added.id), ['fixture-alpha']);
  const restored = new ModelProfiles(file, safeStorage);
  await restored.load();
  assert.equal(restored.find(added.id).apiKey, 'fixture-key');
  await restored.save({ ...added, baseUrl: 'https://second.example/v1', apiKey: '' });
  assert.equal(restored.find(added.id).apiKey, '');
  const items = await restored.importJson('[{"name":"External","model":"x","apiKey":"unsolicited"}]');
  assert.equal(items[1].hasKey, false);
});

test('a worktree checkout survives cleanup when dirty and a clean checkout can be removed', async t => {
  const folder = await temporary(t);
  const repo = path.join(folder, 'repo');
  await fs.mkdir(repo);
  const git = (...arguments_) => execFileSync('/usr/bin/git', ['-C', repo, ...arguments_], { stdio: 'pipe' });
  git('init', '-b', 'main');
  await fs.writeFile(path.join(repo, 'note.txt'), 'original\n');
  git('add', 'note.txt');
  git('-c', 'user.email=test@example.invalid', '-c', 'user.name=Fixture', 'commit', '-m', 'Fixture');
  const preferences = new ClientPreferences(path.join(folder, 'settings.json'));
  const trees = new Worktrees(folder, preferences, () => false);
  const item = await trees.create(repo);
  assert.equal(await fs.readFile(path.join(item.directory, 'note.txt'), 'utf8'), 'original\n');
  const evidence = path.join(item.directory, 'hand-edited.txt');
  await fs.writeFile(evidence, 'owned by user');
  await assert.rejects(trees.remove(item.id), /变更/u);
  assert.equal(await fs.readFile(evidence, 'utf8'), 'owned by user');
  await fs.unlink(evidence);
  await trees.remove(item.id);
  assert.deepEqual(trees.index(), []);
});

test('bridge accepts only its locally authenticated client and reads the submitted task result', async t => {
  const bridge = new LocalBridge({
    startRun: async text => ({ id: text, done: Promise.resolve() }),
    readRun: id => ({ status: 'completed', answer: id }),
  });
  t.after(() => bridge.stop());
  const start = await bridge.start();
  const url = new URL(start.url);
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal((await fetch(start.url + '/tasks/unknown')).status, 401);
  const headers = { authorization: 'Bearer ' + bridge.secret(), 'content-type': 'application/json' };
  const accepted = await fetch(start.url + '/tasks', { method: 'POST', headers, body: JSON.stringify({ text: 'return proof' }) });
  assert.equal(accepted.status, 202);
  const { statusUrl } = await accepted.json();
  for (let count = 0; count < 4; count++) {
    const result = await fetch(start.url + statusUrl, { headers }).then(response => response.json());
    if (result.status === 'completed') { assert.equal(result.answer, 'return proof'); return; }
    await delay(10);
  }
  assert.fail('Missing completed bridge response');
});

test('disabling office capabilities removes matching writable tools and denies direct reads', async t => {
  const folder = await temporary(t);
  await fs.writeFile(path.join(folder, 'sample.pdf'), '');
  const { signal } = new AbortController();
  const workspace = await openWorkspace(folder, signal);
  const mcp = await connectOffice({ workspace, signal, artifact() {}, report() {}, allowedTools: { word: false, pdf: false } });
  t.after(mcp.close);
  assert.ok(!mcp.tools.some(tool => tool.name.endsWith('_word')));
  assert.ok(mcp.tools.some(tool => tool.name === 'office_create_excel'));
  const denied = await mcp.tools.find(tool => tool.name === 'office_read_text').execute({ file: 'sample.pdf' });
  assert.match(denied.content, /已在工具设置中关闭/u);
});
