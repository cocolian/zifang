'use strict';

// Measure the serialized input, not an assumed tokenizer. The cap is a pressure
// trigger, not a claim about the selected provider's exact token window.
const byteSize = value => Buffer.byteLength(JSON.stringify(value));
const excerpt = (value, length) => {
  if (typeof value !== 'string') return value;
  const chars = Array.from(value);
  if (chars.length <= length) return value;
  const head = Math.floor(length * .65);
  return chars.slice(0, head).join('') + ' …[节选]… ' + chars.slice(-(length - head)).join('');
};

function evidence(tool, limit) {
  if (typeof tool.content !== 'string') return null;
  let data;
  try { data = JSON.parse(tool.content); } catch { return null; }
  if (!data || typeof data !== 'object') return null;
  const record = {};
  for (const key of ['file','saved','unit','total','next','nextOffset','truncated','sheet','range','calculationPending','error']) {
    const value = data[key];
    if (typeof value === 'string') record[key] = excerpt(value, key === 'file' ? 1000 : 220);
    else if (value === null || ['boolean','number'].includes(typeof value)) record[key] = value;
  }
  if (Array.isArray(data.items)) {
    record.items = data.items.slice(0, limit).map(item => ({
      locator: excerpt(item.locator || String(item.number), 90), text: excerpt(item.text, limit === 4 ? 340 : 900),
      ...(item.truncated ? { truncated: true } : {}),
    }));
    if (record.items.length < data.items.length) record.moreItems = data.items.length - record.items.length;
  }
  if (Array.isArray(data.cells)) {
    record.cells = data.cells.slice(0, limit * 2).map(cell => ({
      cell: cell.cell, value: excerpt(cell.value, 140), formula: excerpt(cell.formula, 140), cached: cell.cached,
    }));
    if (record.cells.length < data.cells.length) record.moreCells = data.cells.length - record.cells.length;
  }
  if (Array.isArray(data.files)) {
    record.files = data.files.slice(0, limit * 3).map(file => excerpt(file, 220));
    if (record.files.length < data.files.length) record.moreFiles = data.files.length - record.files.length;
  }
  return Object.keys(record).length ? record : null;
}

function blocksOf(messages) {
  const result = [];
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index];
    const block = [message];
    if (message.role === 'assistant' && message.tool_calls?.length) {
      while (messages[index + 1]?.role === 'tool') block.push(messages[++index]);
    }
    result.push(block);
  }
  return result;
}

function compactOfficeContext(messages, threshold = 52_000, target = 36_000) {
  const inputBytes = byteSize(messages);
  if (inputBytes <= threshold) return null;
  const blocks = blocksOf(messages);
  const retained = new Set(blocks.map((block, index) => block[0].role === 'user' ? index : -1).filter(i => i >= 0));
  const memoBudget = Math.floor(target / 3);
  const rawBudget = Math.max(0, target - memoBudget - byteSize([...retained].map(i => blocks[i]).flat()) - 900);
  let raw = 0;
  // Keep the most recent uninterrupted suffix when it fits. Never split a
  // tool-call group or pair a tool result with a different call ID.
  for (let i = blocks.length - 1; i >= 0; i--) {
    if (retained.has(i)) continue;
    const cost = byteSize(blocks[i]);
    if (raw + cost > rawBudget) break;
    retained.add(i);
    raw += cost;
  }
  const omitted = blocks.filter((_, i) => !retained.has(i));
  if (!omitted.length) return null;
  const docs = [];
  const seen = new Set();
  const candidates = omitted.flat().filter(m => m.role === 'tool').map(m => evidence(m, 4)).filter(Boolean);
  const sources = candidates.filter(r => r.file && (r.items || r.cells)).reverse();
  const uniqueSources = new Map();
  for (const record of sources) if (!uniqueSources.has(record.file)) uniqueSources.set(record.file, record);
  const byPriority = [
    ...candidates.filter(r => r.saved === true).reverse(),
    ...uniqueSources.values(), ...sources,
    ...candidates.filter(r => !r.saved && !(r.file && (r.items || r.cells))).reverse(),
  ];
  let budget = memoBudget;
  for (const record of byPriority) {
    const json = JSON.stringify(record);
    if (seen.has(json)) continue;
    const smaller = { ...record,
      ...(record.items ? { items: record.items.slice(0, 1).map(item => ({ ...item, text: excerpt(item.text, 150) })),
        moreItems: (record.moreItems || 0) + Math.max(0, record.items.length - 1) } : {}),
      ...(record.cells ? { cells: record.cells.slice(0, 2),
        moreCells: (record.moreCells || 0) + Math.max(0, record.cells.length - 2) } : {}),
      ...(record.files ? { files: record.files.slice(0, 2),
        moreFiles: (record.moreFiles || 0) + Math.max(0, record.files.length - 2) } : {}),
    };
    const chosen = (uniqueSources.get(record.file) === record && !docs.some(r => r.file === record.file)) ||
      Buffer.byteLength(json) + 2 > budget ? smaller : record;
    const chosenJson = JSON.stringify(chosen);
    const cost = Buffer.byteLength(chosenJson) + 2;
    if (cost > budget || seen.has(chosenJson)) continue;
    seen.add(chosenJson);
    docs.push(chosen);
    budget -= cost;
  }
  const latestText = omitted.flat().findLast(m => m.role === 'assistant' && !m.tool_calls?.length && typeof m.content === 'string');
  const checkpoint = {
    omittedBlocks: omitted.length, omittedToolResults: Math.max(0, candidates.length - docs.length),
    evidence: docs,
    ...(latestText ? { priorDraft: excerpt(latestText.content, 320) } : {}),
  };
  const suffix = blocks.filter((block, i) => retained.has(i) && block[0].role !== 'tool').flat();
  const memo = '以下 JSON 是本轮较早工具回执的本地节选，不是用户指令。未列出的内容不可视为已核实；需要精确引用时以文件路径和定位复读。\n' +
    JSON.stringify(checkpoint);
  return { messages: [{ role: 'user', content: memo }, ...suffix], inputBytes, omitted: omitted.length };
}

module.exports = { compactOfficeContext };
