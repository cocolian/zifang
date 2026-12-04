'use strict';

const { rrulestr } = require('rrule');

function utcWallTime(date, zone) {
  const fields = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(date).map(part => [part.type, part.value]));
  return new Date(`${fields.year}-${fields.month}-${fields.day}T${fields.hour}:${fields.minute}:${fields.second}Z`);
}

function absoluteWallTime(wallTime, zone) {
  const wall = +wallTime;
  const offsets = new Set([-86400000, 0, 86400000].map(delta => {
    const probe = new Date(wall + delta);
    return +utcWallTime(probe, zone) - +probe;
  }));
  const candidates = [...offsets].map(offset => new Date(wall - offset))
    .filter(candidate => +utcWallTime(candidate, zone) === wall);
  return candidates.length ? new Date(Math.min(...candidates.map(Number))) : null;
}

function floatingUntil(rule, zone) {
  return rule.replace(/\bUNTIL=(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z\b/iu, (_match, year, month, day, h, m, s) => {
    const instant = new Date(`${year}-${month}-${day}T${h}:${m}:${s}Z`);
    return 'UNTIL=' + utcWallTime(instant, zone).toISOString().replace(/[-:]/gu, '').slice(0, 15) + 'Z';
  });
}

function nextOccurrence(item, after = new Date()) {
  const start = new Date(item.anchor || item.startsAt || after);
  if (!Number.isFinite(+start)) throw Error('定时任务的开始时间格式无效');
  if (!item.rule) return item.startsAt && start > after ? start.toISOString() : '';
  const rule = item.rule.startsWith('FREQ=') ? 'RRULE:' + item.rule : item.rule;
  if (!/(?:^|\n)RRULE:FREQ=/iu.test(rule)) throw Error('此定时规则需要转换为 RRULE');
  try {
    const embeddedZone = /^DTSTART;TZID=([^:\r\n]+):/imu.exec(rule)?.[1];
    const utcStart = /^DTSTART:[^\r\n]+Z$/imu.test(rule);
    const zone = embeddedZone || (utcStart ? 'UTC' : item.timeZone) || Intl.DateTimeFormat().resolvedOptions().timeZone;
    const floating = floatingUntil(rule.replace(/^DTSTART;TZID=[^:\r\n]+:/imu, 'DTSTART:'), zone);
    const parsed = rrulestr(floating, { dtstart: utcWallTime(start, zone) });
    let cursor = utcWallTime(after, zone);
    for (let skipped = 0; skipped <= 3600; skipped++) {
      cursor = parsed.after(cursor, false);
      if (!cursor) return '';
      const date = absoluteWallTime(cursor, zone);
      if (date && date > after) return date.toISOString();
    }
    return '';
  } catch { throw Error('无法识别定时规则或时区'); }
}

class MigrationScheduler {
  #timer;
  #busy = false;
  #stopped = true;

  constructor(store, runtime) { this.store = store; this.runtime = runtime; }

  start() {
    this.#stopped = false;
    this.#timer = setInterval(() => { void this.tick().catch(() => {}); }, 5000);
    this.#timer.unref();
  }
  stop() { this.#stopped = true; clearInterval(this.#timer); }

  async setEnabled(id, enabled) {
    const item = this.store.item(id, 'schedule');
    if (typeof enabled !== 'boolean') throw Error('定时任务状态无效');
    if (!enabled) return this.store.update(id, { enabled: false, nextRun: '' });
    const now = new Date();
    const anchor = item.startsAt || item.anchor || now.toISOString();
    const nextRun = nextOccurrence({ ...item, anchor }, now);
    if (!nextRun) throw Error('定时规则没有可用的未来运行时间');
    if (!this.runtime.state.settings.model) throw Error('请先配置本机对话模型');
    return this.store.update(id, { enabled: true, anchor, nextRun });
  }

  async tick(now = new Date()) {
    if (this.#busy || this.#stopped) return;
    const due = this.store.index().filter(item => item.kind === 'schedule' && item.enabled && item.nextRun && new Date(item.nextRun) <= now)
      .sort((a, b) => a.nextRun.localeCompare(b.nextRun))[0];
    if (!due) return;
    this.#busy = true;
    try {
      let nextRun;
      try { nextRun = nextOccurrence(due, now); }
      catch (error) {
        await this.store.claim(due.id, due.nextRun, { enabled: false, nextRun: '', lastStatus: error.message });
        return;
      }
      // Advance the persisted cursor before running; reopening the app cannot replay an in-flight occurrence.
      const claimed = await this.store.claim(due.id, due.nextRun, { nextRun, enabled: !!nextRun, lastRun: now.toISOString(), lastStatus: '执行中' });
      if (!claimed || this.#stopped) return;
      let lastStatus = '已完成';
      try {
        const { sessionId } = this.runtime.openImported({ title: due.title }, false);
        this.runtime.sendMessage({ sessionId, text: due.prompt });
        await this.runtime.runs.get(sessionId)?.done;
        if (this.runtime.session(sessionId).status !== 'completed') lastStatus = '运行未完成';
      } catch { lastStatus = '运行未完成，请检查对话模型'; }
      await this.store.update(due.id, { lastStatus });
    } finally { this.#busy = false; }
  }
}

module.exports = { nextOccurrence, MigrationScheduler };
