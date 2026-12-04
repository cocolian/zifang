'use strict';

const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const { createHash } = require('node:crypto');
const path = require('node:path');
const { publicUrl } = require('./web-reader.cjs');

const schema = 'zifang-replay/v1';
const maxImportBytes = 96 * 1024 * 1024;
const maxContext = 160000;
const maxAnswer = 500000;
const maxRuns = 10;
const pageSize = 100;
const missingContext = '此轮或前文依赖附件、工具结果或其他非文本内容。';
const incomplete = '此轮或前文缺少完整的可见问答。';

function string(value) {
  return typeof value === 'string' ? value : '';
}

function label(value) {
  return string(value).replace(/[\u202a-\u202e\u2066-\u2069]/g, '').replace(/\s+/g, ' ').trim().slice(0, 160) || '未命名会话';
}

function hasItems(value) {
  return Array.isArray(value) ? value.length > 0 : value && typeof value === 'object' && Object.keys(value).length > 0;
}

function hasArtifact(text) {
  return /(?:sandbox:\/|file-service:\/\/|sediment:\/\/)/i.test(text);
}

function chatgptConversation(record) {
  const { mapping, current_node: leaf } = record;
  if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping) || typeof leaf !== 'string') return null;
  const path = [];
  const seen = new Set();
  let id = leaf;
  while (id !== null) {
    if (typeof id !== 'string' || !Object.hasOwn(mapping, id) || seen.has(id)) return null;
    seen.add(id);
    const node = mapping[id];
    if (!node || !Object.hasOwn(node, 'parent')) return null;
    path.push(node.message);
    id = node.parent;
  }
  const turns = [];
  let pendingContext = false;
  let current;
  const flag = () => {
    if (current) current.issue ||= missingContext;
    else pendingContext = true;
  };
  for (const message of path.reverse()) {
    const role = message?.author?.role;
    if (!role || role === 'system' || role === 'developer') continue;
    const content = message.content;
    const meta = message.metadata;
    if (role === 'assistant' && (message.channel === 'analysis' ||
        ['thoughts', 'reasoning_recap'].includes(content?.content_type))) continue;
    if (['tool', 'function'].includes(role) || message.recipient && message.recipient !== 'all') {
      flag();
      continue;
    }
    if (role !== 'user' && role !== 'assistant') continue;
    if (meta?.is_visually_hidden_from_conversation) {
      if (role === 'user' && (hasItems(meta.attachments) || hasItems(meta.files))) flag();
      continue;
    }
    const parts = Array.isArray(content?.parts) ? content.parts : [];
    const text = parts.filter(part => typeof part === 'string').join('\n').trim();
    const blocked = content?.content_type !== 'text' || parts.some(part => typeof part !== 'string') ||
      hasItems(meta?.attachments) || hasItems(meta?.files) || hasItems(meta?.tool_calls) || hasArtifact(text);
    if (role === 'user') {
      current = { question: text, reference: '', issue: pendingContext || blocked ? missingContext : '' };
      turns.push(current);
      pendingContext = false;
    } else if (current) {
      if (blocked) flag();
      if (text) current.reference = [current.reference, text].filter(Boolean).join('\n\n');
    } else {
      pendingContext ||= blocked || Boolean(text);
    }
  }
  if (!turns.length) return null;
  return { source: 'chatgpt', title: label(record.title), sourceId: string(record.id || record.conversation_id), turns };
}

function codexConversation(record) {
  const thread = record?.result?.thread || record?.thread || record;
  if (!Array.isArray(thread?.turns) || !thread.turns.length) return null;
  const turns = [];
  for (const turn of thread.turns) {
    if (!Array.isArray(turn?.items)) return null;
    const user = [];
    const answers = [];
    const finalAnswers = [];
    let issue = turn.status && turn.status !== 'completed' ? incomplete : '';
    for (const item of turn.items) {
      if (item?.type === 'userMessage') {
        if (!Array.isArray(item.content) || item.content.some(part => part?.type !== 'text' || typeof part.text !== 'string')) {
          issue ||= missingContext;
        }
        user.push(...(Array.isArray(item.content) ? item.content.filter(part => part?.type === 'text').map(part => string(part.text)) : []));
      } else if (item?.type === 'agentMessage') {
        if (hasArtifact(string(item.text))) issue ||= missingContext;
        if (item.phase === 'final_answer') finalAnswers.push(string(item.text));
        else if (item.phase !== 'commentary') answers.push(string(item.text));
      } else if (item?.type !== 'reasoning') {
        issue ||= missingContext;
      }
    }
    if (user.length) {
      turns.push({ question: user.join('\n').trim(), reference: (finalAnswers.length ? finalAnswers : answers).join('\n\n').trim(), issue });
    } else if (turn.items.length) {
      if (turns.length) turns.at(-1).issue ||= missingContext;
      else return null;
    }
  }
  if (!turns.length) return null;
  return { source: 'codex', title: label(thread.name || thread.title || thread.preview), sourceId: string(thread.id), turns };
}

function inputHash(input) {
  return createHash('sha256').update(JSON.stringify(input.map(({ role, text }) => ({ role, text })))).digest('hex');
}

function officeRunMetadata(run) {
  if (run.mode !== 'task') return {};
  return {
    mode: 'task',
    files: (Array.isArray(run.files) ? run.files : []).slice(0, 12).filter(file =>
      typeof file?.name === 'string' && file.name.length <= 240 && /^[a-f0-9]{64}$/.test(file.sha256))
      .map(({ name, sha256 }) => ({ name, sha256 })),
    artifacts: (Array.isArray(run.artifacts) ? run.artifacts : []).slice(0, 30)
      .filter(name => typeof name === 'string' && name.length <= 240),
  };
}

function researchRunMetadata(run) {
  if (run.mode !== 'research' && !run.evidence) return {};
  const evidence = run.evidence || {};
  const sources = (Array.isArray(evidence.sources) ? evidence.sources : []).slice(0, 8).flatMap(source => {
    try {
      return [{
        url: publicUrl(source.url).href,
        title: string(source.title).slice(0, 220),
        locator: string(source.locator).slice(0, 120),
        excerpt: string(source.excerpt).slice(0, 640),
        fetchedAt: string(source.fetchedAt).slice(0, 40),
        official: source.official === true,
        ...(Number.isSafeInteger(source.year) && { year: source.year }),
        ...(Number.isSafeInteger(source.count) && { count: source.count }),
        ...(typeof source.effective === 'string' && { effective: source.effective.slice(0, 40) }),
        ...(/^[a-f0-9]{64}$/.test(source.digest) && { digest: source.digest }),
      }];
    } catch { return []; }
  });
  const comparison = evidence.comparison;
  const articles = value => Array.isArray(value) ? value.filter(x => typeof x === 'string' && /^第.{1,10}条$/u.test(x)).slice(0, 50) : [];
  return { ...(run.mode === 'research' && { mode: 'research' }), evidence: {
    sources, ...(evidence.automatic === true && { automatic: true, local: evidence.local === true }),
    ...(typeof comparison?.term === 'string' && {
    comparison: {
      verified: comparison.verified === true,
      term: comparison.term.slice(0, 30),
      ...(Number.isSafeInteger(comparison.previous) && { previous: comparison.previous }),
      ...(Number.isSafeInteger(comparison.latest) && { latest: comparison.latest }),
      ...(typeof comparison.added === 'boolean' && { added: comparison.added }),
      previousArticles: articles(comparison.previousArticles),
      latestArticles: articles(comparison.latestArticles),
    },
  }) } };
}

function reportConversation(report) {
  const input = report.input;
  const reference = report.reference;
  if (!Array.isArray(input) || !input.length || input.length % 2 !== 1 ||
      input.some((message, index) => message?.role !== (index % 2 ? 'assistant' : 'user') || !string(message.text).trim()) ||
      !string(reference).trim()) throw Error('回放报告缺少完整的问答');
  if (report.inputHash && inputHash(input) !== report.inputHash) {
    throw Error('报告中的输入已改变，请清除旧运行和输入校验值后作为新用例导入。');
  }
  const turns = [];
  for (let index = 0; index < input.length; index += 2) {
    const question = input[index].text;
    const answer = input[index + 1]?.text ?? reference;
    turns.push({ question, reference: answer, issue: hasArtifact(question) || hasArtifact(answer) ? missingContext : '' });
  }
  const runs = report.inputHash && Array.isArray(report.runs) ? report.runs.slice(-maxRuns).filter(run => run &&
    typeof run.answer === 'string' && run.answer.length <= maxAnswer).map(run => ({
      appVersion: string(run.appVersion).slice(0, 40),
      model: string(run.model).slice(0, 200),
      provider: string(run.provider).slice(0, 320),
      completedAt: string(run.completedAt).slice(0, 40),
      answer: run.answer,
      ...officeRunMetadata(run),
      ...researchRunMetadata(run),
    })) : [];
  const target = turns.at(-1);
  if (report.contextIssue === missingContext) target.issue ||= missingContext;
  Object.assign(target, { runs, notes: string(report.notes).slice(0, 8000) });
  const source = ['chatgpt', 'codex'].includes(report.source?.product) ? report.source.product : 'text';
  return { source, title: label(report.source?.title), sourceId: '', turns };
}

function markCases(conversation) {
  let inheritedIssue = '';
  let length = 0;
  let incompletePrefix = false;
  for (const turn of conversation.turns) {
    length += turn.question.length;
    inheritedIssue ||= turn.issue;
    incompletePrefix ||= turn.issue === incomplete || !turn.question || !turn.reference;
    const lengthIssue = length > maxContext ? '文字上下文超过 160,000 字符。' :
      turn.reference.length > maxAnswer ? '参照回复超过 500,000 字符。' : '';
    turn.officeIssue = incompletePrefix ? incomplete : lengthIssue;
    turn.issue = inheritedIssue || (!turn.question || !turn.reference ? incomplete : '') || lengthIssue;
    if (!turn.question || !turn.reference) inheritedIssue ||= incomplete;
    length += turn.reference.length;
  }
  return conversation;
}

function readVisibleConversation(record) {
  const item = record?.schema === schema ? reportConversation(record) :
    record?.mapping ? chatgptConversation(record) : codexConversation(record);
  return item ? markCases(item) : null;
}

async function readImport(filename, remaining) {
  const file = await fs.open(filename, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const before = await file.stat();
    if (!before.isFile() || !before.size) throw Error('请选择非空 JSON 文件');
    if (before.size > remaining) throw Error('单次导入最多 96 MiB。大型归档可以分批选择编号 JSON。');
    // Bounded reading from the already opened file, including if it grows after selection.
    const data = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await file.read(data, offset, data.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const after = await file.stat();
    if (offset !== data.length || before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
      throw Error('文件在导入期间发生变化，请重新选择');
    }
    let value;
    try {
      value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data));
    } catch {
      throw Error('无法读取 JSON。请选官方会话 JSON、Codex thread/read JSON 或子房回放报告。');
    }
    return { value, bytes: before.size };
  } finally {
    await file.close();
  }
}

class Replay {
  threads = new Map();
  active = null;
  skipped = 0;
  #officeLocations = new WeakMap();

  async import(paths) {
    if (this.active) throw Error('请先停止当前回放');
    const threads = new Map();
    const seen = new Set();
    let remaining = maxImportBytes;
    let skipped = 0;
    for (const path of paths) {
      const { value, bytes } = await readImport(path, remaining);
      remaining -= bytes;
      const records = Array.isArray(value) ? value : Array.isArray(value?.conversations) ? value.conversations : [value];
      for (const record of records) {
        const item = readVisibleConversation(record);
        if (!item) {
          skipped++;
          continue;
        }
        const identity = item.source + ':' + item.sourceId;
        if (item.sourceId && seen.has(identity)) continue;
        if (item.sourceId) seen.add(identity);
        threads.set('chat-' + (threads.size + 1), item);
      }
    }
    if (!threads.size) throw Error('文件中没有识别到会话。请解压归档并选择 conversations JSON。');
    if (this.active) throw Error('请先停止当前回放');
    this.threads = threads;
    this.skipped = skipped;
    return this.index();
  }

  index({ query = '', offset = 0 } = {}) {
    const search = string(query).trim().slice(0, 160).toLocaleLowerCase();
    const matches = [...this.threads].filter(([, item]) => item.title.toLocaleLowerCase().includes(search));
    const start = Number.isSafeInteger(offset) && offset >= 0 ? offset : 0;
    const entries = matches.slice(start, start + pageSize).map(([id, item]) =>
      ({ id, title: item.title, source: item.source, rounds: item.turns.length }));
    return { entries, total: matches.length, imported: this.threads.size, skipped: this.skipped, offset: start, pageSize };
  }

  thread({ threadId }) {
    const item = this.threads.get(threadId);
    if (!item) throw Error('未找到会话');
    return {
      title: item.title, source: item.source,
      rounds: item.turns.map((turn, index) =>
        ({ round: index, issue: turn.issue, hasRuns: !!turn.runs?.length,
          summary: turn.question.replace(/\s+/g, ' ').slice(0, 90) })),
    };
  }

  case({ threadId, round }, mode = 'chat') {
    const thread = this.threads.get(threadId);
    if (!thread || !Number.isSafeInteger(round) || round < 0 || round >= thread.turns.length) throw Error('未找到选中的轮次');
    const target = thread.turns[round];
    const issue = mode === 'task' ? target.officeIssue : target.issue;
    const input = issue ? [] : thread.turns.slice(0, round).flatMap(turn =>
      [{ role: 'user', text: turn.question }, { role: 'assistant', text: turn.reference }]);
    if (!issue) input.push({ role: 'user', text: target.question });
    const source = { product: thread.source, title: thread.title, round: round + 1 };
    const reference = target.reference.slice(0, maxAnswer);
    return { target, source, input, reference, issue };
  }

  preview(selection) {
    const { target, source, input, reference } = this.case(selection);
    return {
      source, reference, input, issue: target.issue, officeIssue: target.officeIssue,
      question: target.question.slice(0, maxContext),
      officeInput: target.issue && !target.officeIssue ? this.case(selection, 'task').input : [],
      runs: target.runs || [], notes: target.notes || '',
      revealableRuns: (target.runs || []).map(run => this.#officeLocations.has(run)),
    };
  }

  report(selection, notes) {
    const { target } = this.case(selection);
    const { source, input, reference, issue } = this.case(selection, target.runs?.at(-1)?.mode);
    if (issue || !target.runs?.length) throw Error('这轮还没有可导出的回放结果');
    target.notes = string(notes).slice(0, 8000);
    return {
      schema, source, input, reference, notes: target.notes, runs: target.runs,
      inputHash: inputHash(input),
      ...(target.issue && { contextIssue: target.issue }),
    };
  }

  officeLocation(selection, index) {
    const run = this.case(selection).target.runs?.[index];
    return this.#officeLocations.get(run);
  }

  async generate(input, { harness, config, appVersion, task, research = false, allowedTools, signal: runSignal }) {
    const mode = task ? 'task' : research ? 'research' : 'chat';
    const timeout = task ? 6 * 60 * 1000 : 5 * 60 * 1000;
    const signal = AbortSignal.any([runSignal, AbortSignal.timeout(timeout)]);
    const artifacts = [];
    let answer = '';
    let evidence;
    try {
      for await (const event of harness.run({
        mode, messages: input, config, signal, allowedTools,
        ...(task && {
          task: { ...task, preserveHistory: true },
          report() {},
          artifact: name => artifacts.push(name),
        }),
      })) {
        if (event.type === 'research') evidence = event.evidence;
        if (event.type !== 'text') continue;
        answer += event.text;
        if (answer.length > maxAnswer) throw Error('回放结果超过 500,000 字符');
      }
      signal.throwIfAborted();
    } catch (error) {
      if (signal.reason?.name === 'TimeoutError') throw Error('会话回放超时');
      throw error;
    }
    if (!answer.trim()) throw Error('回放没有返回文字');
    const local = research || evidence?.local;
    return {
      answer, appVersion, model: local ? '本地原文核对' : config.model,
      provider: local ? '' : new URL(config.baseUrl).origin,
      completedAt: new Date().toISOString(),
      ...(research && { mode }),
      ...(evidence && { evidence }),
      ...(task && { mode, files: task.files, artifacts }),
    };
  }

  run(selection, { harness, config, appVersion, task, research = false, allowedTools, setRunning = () => {} }) {
    if (this.active) throw Error('已有回放在执行');
    const mode = task ? 'task' : 'chat';
    const { target, source, input, reference, issue } = this.case(selection, mode);
    if (issue) throw Error(issue);
    if (!research) harness.prepareTurn({ mode, messages: input, config, task, allowedTools });
    const controller = new AbortController();
    const active = { controller, done: null };
    this.active = active;
    setRunning(true);
    active.done = (async () => {
      const result = await this.generate(input, { harness, config, appVersion, task, research, allowedTools, signal: controller.signal });
      if (task) {
        const filename = path.join(task.directory, 'replay.json');
        const report = { schema, source, input, reference, inputHash: inputHash(input), runs: [result],
          ...(target.issue && { contextIssue: target.issue }) };
        await fs.writeFile(filename, JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
        this.#officeLocations.set(result, filename);
      }
      target.runs = [...(target.runs || []), result].slice(-maxRuns);
      return this.preview(selection);
    })().catch(error => {
      if (controller.signal.aborted && error.name === 'AbortError') throw Error('回放已停止');
      throw error;
    }).finally(() => {
      this.active = null;
      setRunning(false);
    });
    return active.done;
  }

  stop() {
    const active = this.active;
    active?.controller.abort();
    return active?.done;
  }
}

module.exports = { Replay, inputHash, readVisibleConversation };
