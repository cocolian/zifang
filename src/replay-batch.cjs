'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { inputHash } = require('./replay.cjs');

const credentials = /(?:\bsk-(?:proj-)?[A-Za-z0-9_-]{24,}\b|\bgh[pousr]_[A-Za-z0-9]{30,}\b|\bAKIA[A-Z0-9]{16}\b|-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----|\bAuthorization\s*:\s*Bearer\s+[A-Za-z0-9_.-]{26,})/i;
const format = 'zifang-batch-replay/v1';

function eligible(replay) {
  const queue = [];
  const counts = { conversations: replay.threads.size, rounds: 0, eligible: 0, blocked: 0, redaction: 0 };
  for (const [threadId, thread] of replay.threads) {
    for (const [round, turn] of thread.turns.entries()) {
      counts.rounds++;
      if (turn.issue) {
        counts.blocked++;
        continue;
      }
      const selection = { threadId, round };
      const { input } = replay.case(selection);
      if (input.some(message => credentials.test(message.text))) {
        counts.redaction++;
        continue;
      }
      queue.push(selection);
    }
  }
  counts.eligible = queue.length;
  return { queue, counts };
}

function retryable(error) {
  return /\bHTTP (?:408|429|5\d\d)\b/.test(error.message);
}

async function generateWithRetry(replay, input, options) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await replay.generate(input, options);
    } catch (error) {
      if (options.signal.aborted || !retryable(error) || attempt === 2) throw error;
      await delay(2000 * 2 ** attempt, undefined, { signal: options.signal });
    }
  }
}

class ReplayBatch {
  active = null;
  reportFile = '';

  plan(replay) {
    return eligible(replay).counts;
  }

  run(replay, { harness, config, appVersion, allowedTools, directory, update, setRunning = () => {} }) {
    if (this.active || replay.active) throw Error('已有回放在执行');
    const { queue, counts } = eligible(replay);
    if (!queue.length) throw Error('当前没有可批量重放的纯文本轮次');
    harness.prepare({ mode: 'chat', messages: replay.case(queue[0]).input, config });
    const controller = new AbortController();
    const active = { controller, done: null };
    this.active = active;
    setRunning(true);
    active.done = this.execute(replay, { queue, counts, harness, config, appVersion, allowedTools, directory, update, controller })
      .finally(() => {
        this.active = null;
        setRunning(false);
      });
    return active.done;
  }

  async execute(replay, { queue, counts, harness, config, appVersion, allowedTools, directory, update, controller }) {
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const file = path.join(directory, 'batch-' + new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomUUID().slice(0, 8) + '.jsonl');
    const handle = await fs.open(file, 'wx', 0o600);
    this.reportFile = file;
    const status = { phase: 'running', total: queue.length, completed: 0, failed: 0, file };
    let next = 0;
    let pending = Promise.resolve();
    const write = value => {
      pending = pending.then(async () => {
        await handle.appendFile(JSON.stringify(value) + '\n');
        await handle.sync();
      });
      return pending;
    };

    const work = async () => {
      while (!controller.signal.aborted && next < queue.length) {
        const index = next++;
        const { input, source, reference } = replay.case(queue[index]);
        let outcome;
        try {
          const run = await generateWithRetry(replay, input, { harness, config, appVersion, allowedTools, signal: controller.signal });
          outcome = { status: 'completed', run };
        } catch (error) {
          if (controller.signal.aborted) return;
          const message = String(error?.message || error).slice(0, 300);
          outcome = { status: 'failed', error: message };
          if (/\bHTTP (?:401|403|429)\b/.test(message)) {
            status.reason = message;
            controller.abort();
          }
        }
        await write({ kind: 'case', index: index + 1, source, inputHash: inputHash(input), input, reference, ...outcome });
        if (outcome.status === 'completed') status.completed++;
        else status.failed++;
        update({ ...status });
      }
    };

    try {
      await write({
        kind: 'start', format, counts, appVersion, model: config.model, provider: new URL(config.baseUrl).origin,
        startedAt: new Date().toISOString(),
      });
      update({ ...status });
      const workerResults = await Promise.allSettled(Array.from({ length: Math.min(queue.length, 4) }, () =>
        work().catch(error => { controller.abort(); throw error; })));
      const failure = workerResults.find(result => result.status === 'rejected');
      if (failure) throw failure.reason;
      status.phase = status.reason ? 'blocked' : controller.signal.aborted ? 'stopped' : 'finished';
      await write({ kind: 'end', phase: status.phase, completed: status.completed, failed: status.failed,
        total: status.total, ...(status.reason ? { reason: status.reason } : {}), finishedAt: new Date().toISOString() });
      update({ ...status });
      return status;
    } finally {
      await handle.close();
    }
  }

  stop() {
    this.active?.controller.abort();
    return this.active?.done;
  }
}

module.exports = { ReplayBatch };
