'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createCipheriv, createDecipheriv, randomBytes } = require('node:crypto');
const { Runtime } = require('../src/runtime.cjs');
const { ModelSettingsStore } = require('../src/model-settings.cjs');

async function fixture(t) {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'zifang-encrypted-models-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const key = randomBytes(32);
  const storage = {
    available: true,
    async isAsyncEncryptionAvailable() { return this.available; },
    async encryptStringAsync(text) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const data = Buffer.concat([cipher.update(text), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), data]);
    },
    async decryptStringAsync(bytes) {
      const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
      decipher.setAuthTag(bytes.subarray(12, 28));
      return { result: Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString() };
    },
  };
  const state = path.join(folder, 'state.json');
  const encrypted = path.join(folder, 'model-settings.enc');
  const load = async () => {
    const runtime = new Runtime({ file: state, settingsStore: new ModelSettingsStore(encrypted, storage) });
    await runtime.restoreSettings();
    return runtime;
  };
  return { state, encrypted, storage, load };
}

const input = {
  baseUrl: 'https://text.example/v1', model: 'fixture-text-model', apiKey: 'fixture-text-key',
  image: { baseUrl: 'https://images.example/v1', model: 'fixture-image-model', reviewModel: 'fixture-review-model' },
  imageApiKey: 'fixture-image-key',
};
const chatKey = runtime => runtime.harness.prepare({
  mode: 'chat', messages: [{ role: 'user', text: 'fixture' }], config: runtime.state.settings,
}).headers.authorization;

test('encrypted configuration restores both model profiles without exposing credentials in session state', async t => {
  const { state, encrypted, load } = await fixture(t);
  let runtime = await load();
  await runtime.saveSettings(input);
  const session = runtime.createSession({ mode: 'chat' }).sessions[0];
  const cipher = await fs.readFile(encrypted);
  assert.equal((await fs.stat(encrypted)).mode & 0o777, 0o600);
  assert.doesNotMatch(cipher.toString(), /fixture-.*-(?:key|model)|text\.example|images\.example/);
  assert.equal(JSON.parse(await fs.readFile(state, 'utf8')).settings, undefined);
  runtime = await load();
  const view = runtime.public();
  assert.equal(view.activeSessionId, session.id);
  assert.equal(view.settings.model, input.model);
  assert.deepEqual(view.settings.image, input.image);
  assert.ok(view.settings.persisted && view.settings.hasApiKey && view.settings.hasImageApiKey);
  assert.doesNotMatch(JSON.stringify(view), /fixture-.*-key/);
  assert.equal(chatKey(runtime), 'Bearer fixture-text-key');
  await runtime.saveSettings({ baseUrl: 'https://new.example/v1', apiKey: '', imageApiKey: '' });
  assert.equal(chatKey(runtime), undefined);
  assert.ok(runtime.public().settings.hasImageApiKey);
  await runtime.saveSettings({ clearImageApiKey: true });
  assert.equal((await load()).public().settings.hasImageApiKey, false);
});

test('legacy settings migrate with the session data and failed writes keep the encrypted configuration', async t => {
  const { state, encrypted, storage, load } = await fixture(t);
  await fs.writeFile(state, JSON.stringify({ sessions: [], activeSessionId: null, settings: {
    provider: 'deepseek', baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash',
  } }));
  let runtime = await load();
  assert.equal(runtime.public().settings.model, 'deepseek-flash');
  assert.equal(runtime.public().settings.hasApiKey, false);
  assert.equal(JSON.parse(await fs.readFile(state, 'utf8')).settings, undefined);
  await runtime.saveSettings({ provider: 'deepseek', apiKey: 'fixture-deepseek-key' });
  const saved = await fs.readFile(encrypted);
  storage.available = false;
  await assert.rejects(runtime.saveSettings({ ...input, provider: 'custom' }), /无法保存加密配置/);
  assert.equal(chatKey(runtime), 'Bearer fixture-deepseek-key');
  assert.deepEqual(await fs.readFile(encrypted), saved);
  runtime = await load();
  assert.ok(runtime.public().settings.storageError);
  assert.equal(runtime.public().settings.model, '');
  assert.deepEqual(await fs.readFile(encrypted), saved);
  storage.available = true;
  assert.equal(chatKey(await load()), 'Bearer fixture-deepseek-key');
});
