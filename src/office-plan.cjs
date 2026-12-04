'use strict';

const { z } = require('zod');
const { sse } = require('./opencode.cjs');

const step = z.string().trim().min(1).max(180).regex(/^[^\p{Cc}\p{Cf}]+$/u);
const steps = z.array(step).min(1).max(5);
const schema = z.strictObject({ inspect: steps, deliver: steps, verify: steps });
const stages = { inspect: '材料与范围', deliver: '执行与交付', verify: '验收清单' };
const defaultPlan = {
  inspect: ['确定要求和材料范围，读取相关原文、段落或单元格。'],
  deliver: ['按用户要求逐一产出。使用副本保存修改，在需要的结论旁附可定位的出处。'],
  verify: ['重新打开实际成品，核对交付物、内容和引用。报告证据缺口与未完成项。'],
};

function needsOfficePlan(text, materialCount) {
  if (materialCount > 1 || /对照|对比|交叉核对|汇总|合并|分别|逐项|分步骤|逐步|cross[- ]check|compare|reconcile/i.test(text)) {
    return true;
  }
  const formats = text.match(/\b(?:word|docx|excel|xlsx|powerpoint|pptx?)\b|纪要|工作簿|讲稿|幻灯片/giu);
  return new Set(formats?.map(format => ({
    docx: 'word', 纪要: 'word', 讲稿: 'word', xlsx: 'excel', 工作簿: 'excel',
    ppt: 'powerpoint', pptx: 'powerpoint', 幻灯片: 'powerpoint',
  })[format.toLowerCase()] ?? format.toLowerCase())).size > 1;
}

async function* bounded(body, signal) {
  let size = 0;
  for await (const chunk of body) {
    signal.throwIfAborted();
    size += chunk.byteLength;
    if (size > 4 * 1024 * 1024) throw Error('任务拆解响应过大');
    yield chunk;
  }
}

async function askPlan({ request, fetcher, signal, history, materialCount, hasResearch }) {
  const lifetime = AbortSignal.any([signal, AbortSignal.timeout(45000)]);
  const deepseek = request.url === 'https://api.deepseek.com/chat/completions' && request.body.thinking?.type === 'disabled';
  const system = [
    '为本轮办公任务给出简短的工作计划。输出 JSON 对象，只有 inspect、deliver、verify 三个字段，各为一至五条简短中文字符串。',
    'inspect 写出要核对的材料和范围。只有用户提供了具体文件名、单元格或段落时才能写入这些名称或编号，待执行时用工具确认。',
    'deliver 逐项列出用户要的成品及约束，包括数量、格式和出处。verify 写出可核对的验收条件，例如成品重新读取、数字、引用与未修改公式。',
    '只规划当前任务。在已授权的办公能力内规划读取文本/表格、创建或另存 Word、Excel、PowerPoint，或直接答复。计划本身无法访问文件或调用工具。',
    '本轮选定的附件数：' + materialCount + '。' + (hasResearch ? '执行阶段还有已获取的官方出处资料。' : ''),
  ].join('\n');
  const response = await fetcher(request.url, {
    method: 'POST', headers: request.headers, redirect: 'error', signal: lifetime,
    body: JSON.stringify({
      ...request.body, max_tokens: deepseek ? 8192 : 1600,
      ...(deepseek && { thinking: { type: 'enabled' }, reasoning_effort: 'high' }),
      messages: [{ role: 'system', content: system }, ...history, request.body.messages.at(-1)],
    }),
  });
  if (!response.ok || !response.body || !response.headers.get('content-type')?.includes('text/event-stream')) {
    await response.body?.cancel();
    throw Error('任务拆解服务响应异常');
  }
  let content = '';
  let finish;
  for await (const chunk of sse(bounded(response.body, lifetime))) {
    if (chunk.error) throw Error('任务拆解服务返回错误');
    const choice = chunk.choices?.[0];
    if (choice?.finish_reason) finish = choice.finish_reason;
    if (typeof choice?.delta?.content === 'string') content += choice.delta.content;
    if (content.length > 10000) throw Error('任务拆解内容过长');
  }
  lifetime.throwIfAborted();
  if (finish !== 'stop') throw Error('任务拆解响应未完成');
  const json = content.trim().replace(/^```(?:json)?\s*([\s\S]+?)\s*```$/i, '$1');
  return schema.parse(JSON.parse(json));
}

async function prepareOfficePlan(input) {
  const { request, report, signal } = input;
  signal.throwIfAborted();
  report?.('任务拆解 · ' + request.body.model);
  let plan;
  try {
    plan = await askPlan(input);
  } catch {
    signal.throwIfAborted();
    report?.('任务拆解使用本机基础计划');
    plan = defaultPlan;
  }
  for (const [key, stage] of Object.entries(stages)) {
    report?.(stage + ' · ' + plan[key].join(' / '));
  }
  return '以下 JSON 是本轮的执行计划草稿。以用户指令、工具实际返回和授权范围为准。按需修正计划，逐个核对交付物；' +
    '保存后读取成品的相关范围，区分已核验的内容和待重算或待确认的内容。最终回复报告成品与结果。' +
    '\n' + JSON.stringify(plan);
}

module.exports = { needsOfficePlan, prepareOfficePlan };
