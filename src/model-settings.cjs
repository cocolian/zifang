'use strict';

const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const defaultSettings = { baseUrl: 'https://api.openai.com/v1', model: '' };
const maxBytes = 64 * 1024;

function serviceUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw Error('请输入有效的模型服务地址');
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) throw Error('模型地址必须 HTTPS 或本机 HTTP');
  if (url.username || url.password || url.search || url.hash) throw Error('模型地址不能包含凭据、查询或片段');
  return url.href.replace(/\/+$/, '');
}

function modelSettings(input, current = defaultSettings) {
  const provider = input.provider ?? current.provider ?? 'custom';
  if (!['deepseek', 'custom'].includes(provider)) throw Error('未知模型预设');
  const baseUrl = serviceUrl(provider === 'deepseek' ? 'https://api.deepseek.com' : input.baseUrl || current.baseUrl);
  const model = provider === 'deepseek' ? 'deepseek-flash' : String(input.model ?? current.model).trim().slice(0, 200);
  const picture = Object.hasOwn(input, 'image') ? input.image : current.image;
  const imageModel = String(picture?.model ?? '').trim().slice(0, 200);
  const reviewModel = String(picture?.reviewModel ?? '').trim().slice(0, 200);
  return {
    provider, baseUrl, model,
    ...(imageModel && { image: {
      baseUrl: serviceUrl(picture.baseUrl || defaultSettings.baseUrl), model: imageModel,
      ...(reviewModel && { reviewModel }),
    } }),
  };
}

class ModelSettingsStore {
  constructor(file, safeStorage) {
    this.file = file;
    this.safeStorage = safeStorage;
  }

  async ensureEncryption() {
    if (process.platform === 'linux' && this.safeStorage.getSelectedStorageBackend &&
        ['basic_text', 'unknown'].includes(this.safeStorage.getSelectedStorageBackend())) {
      throw Error('需要系统密钥服务');
    }
    if (!await this.safeStorage.isAsyncEncryptionAvailable()) throw Error('系统密钥服务暂不可用');
  }

  async load() {
    let handle;
    try {
      handle = await fs.open(this.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
    let encrypted;
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size === 0 || info.size > maxBytes) throw Error('加密配置文件无效');
      encrypted = Buffer.alloc(info.size);
      const { bytesRead } = await handle.read(encrypted, 0, info.size, 0);
      if (bytesRead !== info.size) throw Error('加密配置文件未完整读取');
    } finally {
      await handle.close();
    }
    await this.ensureEncryption();
    const decrypted = await this.safeStorage.decryptStringAsync(encrypted);
    if (decrypted.isTemporarilyUnavailable) throw Error('系统密钥服务暂不可用');
    const value = JSON.parse(decrypted.result);
    if (value?.version !== 1 || !value.settings || typeof value.settings !== 'object' ||
        !value.credentials || typeof value.credentials !== 'object') throw Error('加密配置格式无效');
    return { ...value, shouldReEncrypt: decrypted.shouldReEncrypt };
  }

  async save(settings, credentials) {
    await this.ensureEncryption();
    const encrypted = await this.safeStorage.encryptStringAsync(JSON.stringify({ version: 1, settings, credentials }));
    if (!Buffer.isBuffer(encrypted) || !encrypted.length || encrypted.length > maxBytes) throw Error('无法加密模型配置');
    await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const temporary = this.file + '.' + randomUUID() + '.tmp';
    try {
      await fs.writeFile(temporary, encrypted, { flag: 'wx', mode: 0o600, flush: true });
      await fs.rename(temporary, this.file);
    } finally {
      await fs.unlink(temporary).catch(() => {});
    }
  }
}

module.exports = { ModelSettingsStore, defaultSettings, modelSettings, serviceUrl };
