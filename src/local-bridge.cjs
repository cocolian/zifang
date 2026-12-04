'use strict';

const http = require('node:http');
const { randomBytes, randomUUID, timingSafeEqual } = require('node:crypto');

class LocalBridge {
  #server;
  #token;
  #jobs = new Map();

  constructor({ startRun, readRun, notify }) {
    this.startRun = startRun;
    this.readRun = readRun;
    this.notify = notify;
  }

  status() {
    const address = this.#server?.address();
    return { running: !!address, url: address ? 'http://127.0.0.1:' + address.port : '' };
  }

  secret() {
    if (!this.#token) throw Error('请先启动桥接');
    return this.#token;
  }

  authorized(value) {
    const provided = Buffer.from(value || '');
    const expected = Buffer.from('Bearer ' + this.#token);
    return !!this.#token && provided.length === expected.length && timingSafeEqual(provided, expected);
  }

  async start() {
    if (this.#server) return this.status();
    const server = http.createServer({ requestTimeout: 12000, headersTimeout: 7000, keepAliveTimeout: 1500,
      maxHeaderSize: 8192 }, (request, response) => this.handle(request, response));
    this.#server = server;
    this.#token = randomBytes(32).toString('base64url');
    server.maxConnections = 12;
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
    } catch (error) {
      this.#server = undefined;
      this.#token = undefined;
      throw error;
    }
    return this.status();
  }

  stop() {
    this.#server?.close();
    this.#server?.closeAllConnections();
    this.#server = undefined;
    this.#token = undefined;
    this.#jobs.clear();
    return this.status();
  }

  async handle(request, response) {
    const reply = (status, body) => {
      response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      response.end(JSON.stringify(body));
    };
    if (request.headers.host !== this.status().url.slice('http://'.length) || !this.authorized(request.headers.authorization)) {
      return reply(401, { error: '需要本机桥接令牌' });
    }
    if (request.method === 'GET') {
      const id = /^\/tasks\/([a-z0-9-]+)$/u.exec(request.url)?.[1];
      const job = this.#jobs.get(id);
      if (!job) return reply(404, { error: '找不到桥接任务' });
      return reply(200, job.run ? this.readRun(job.run) : { status: job.error ? 'error' : 'awaiting', ...(job.error && { error: job.error }) });
    }
    if (request.method !== 'POST' || request.url !== '/tasks') return reply(404, { error: '找不到桥接接口' });
    if (!request.headers['content-type']?.startsWith('application/json')) return reply(415, { error: '只接受 JSON' });
    if ([...this.#jobs.values()].some(job => !job.done)) return reply(409, { error: '请等待上一个桥接任务完成' });
    try {
      let raw = '';
      for await (const chunk of request.setEncoding('utf8')) {
        raw += chunk;
        if (raw.length > 64000) return reply(413, { error: '任务描述过长' });
      }
      const input = JSON.parse(raw);
      if (typeof input?.text !== 'string' || !input.text.trim() || input.text.length > 12000) throw Error('无效的任务描述');
      if ([...this.#jobs.values()].some(job => !job.done)) return reply(409, { error: '请等待上一个桥接任务完成' });
      if (this.#jobs.size >= 80) this.#jobs.delete(this.#jobs.keys().next().value);
      const id = randomUUID();
      const job = { done: false };
      this.#jobs.set(id, job);
      reply(202, { id, statusUrl: '/tasks/' + id });
      try {
        const run = await this.startRun(input.text.trim());
        job.run = run.id;
        await run.done;
        this.notify?.(this.readRun(run.id).status);
      } catch {
        job.error = '桥接任务未启动。请检查子房中的模型、权限及确认窗口。';
      } finally { job.done = true; }
    } catch {
      if (!response.headersSent) reply(400, { error: '无效的桥接任务请求' });
    }
  }
}

module.exports = { LocalBridge };
