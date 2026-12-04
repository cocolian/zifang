'use strict';

const { randomUUID } = require('node:crypto');
const { modelSettings, ModelSettingsStore } = require('./model-settings.cjs');

class ModelProfiles {
  #models = [];
  #queue = Promise.resolve();

  constructor(file, safeStorage, fetcher = fetch) {
    this.storage = new ModelSettingsStore(file, safeStorage);
    this.fetch = fetcher;
  }

  async load() {
    try {
      const value = await this.storage.load();
      if (value) this.#models = value.settings.models.map(model =>
        ({ ...model, apiKey: value.credentials[model.id] || '' }));
    } catch { this.error = '无法读取加密的供应商配置'; }
  }

  index() { return this.#models.map(({ apiKey, ...model }) => ({ ...model, hasKey: !!apiKey })); }

  find(id) {
    const model = this.#models.find(model => model.id === id);
    if (!model) throw Error('找不到保存的模型');
    return model;
  }

  change(transform) {
    const job = this.#queue.then(async () => {
      if (this.error) throw Error(this.error);
      const list = transform(this.#models);
      if (list.length > 30) throw Error('最多保存 30 个模型');
      const credentials = Object.fromEntries(list.filter(item => item.apiKey).map(item => [item.id, item.apiKey]));
      await this.storage.save({ models: list.map(({ apiKey, ...model }) => model) }, credentials);
      this.#models = list;
      return this.index();
    });
    this.#queue = job.catch(() => {});
    return job;
  }

  define(input, previous) {
    const name = typeof input.name === 'string' && input.name.trim().slice(0, 80);
    const { provider, baseUrl, model } = modelSettings(input);
    if (!name || !model) throw Error('请输入名称与模型 ID');
    if (input.apiKey !== undefined && (typeof input.apiKey !== 'string' || (input.apiKey && !/^[\x21-\x7e]{1,4096}$/u.test(input.apiKey)))) throw Error('API Key 格式无效');
    const same = previous?.provider === provider && previous?.baseUrl === baseUrl;
    const apiKey = input.clearKey === true ? '' : input.apiKey || (same && previous.apiKey) || '';
    return { id: previous?.id || randomUUID(), name, provider, baseUrl, model, apiKey };
  }

  save(input) {
    return this.change(list => {
      const old = input.id && this.find(input.id);
      const next = this.define(input, old);
      return old ? list.map(item => item === old ? next : item) : [...list, next];
    });
  }

  remove(id) {
    return this.change(list => list.filter(model => model.id !== id));
  }

  importJson(raw) {
    if (typeof raw !== 'string' || raw.length > 40000) throw Error('模型 JSON 内容过长');
    let inputs;
    try { inputs = JSON.parse(raw); } catch { throw Error('请输入有效的模型 JSON'); }
    if (!Array.isArray(inputs) || inputs.length > 30 || inputs.some(item => !item || typeof item !== 'object')) throw Error('模型 JSON 需为数组');
    return this.change(list => {
      const batch = [...list];
      for (const input of inputs) {
        const { name, provider, baseUrl, model } = input;
        const parsed = this.define({ name, provider, baseUrl, model });
        const existing = batch.find(item => item.name === parsed.name && item.baseUrl === parsed.baseUrl &&
          item.model === parsed.model && item.provider === parsed.provider);
        if (!existing) batch.push(parsed);
      }
      return batch;
    });
  }

  async listModels(id) {
    const model = this.find(id);
    const response = await this.fetch(model.baseUrl + '/models', { redirect: 'error', signal: AbortSignal.timeout(12000),
      headers: model.apiKey ? { authorization: 'Bearer ' + model.apiKey } : {} });
    try {
      if (!response.ok || !response.body) throw Error('供应商没有返回可用的模型列表');
      let size = 0;
      const parts = [];
      for await (const chunk of response.body) {
        size += chunk.byteLength;
        if (size > 1024 * 1024) throw Error('模型列表超过支持大小');
        parts.push(chunk);
      }
      const data = JSON.parse(Buffer.concat(parts).toString('utf8')).data;
      if (!Array.isArray(data)) throw Error('供应商模型列表格式无效');
      return [...new Set(data.map(item => item?.id).filter(id => typeof id === 'string' && id.length <= 200))].slice(0, 100);
    } finally {
      await response.body?.cancel().catch(() => {});
    }
  }
}

module.exports = { ModelProfiles };
