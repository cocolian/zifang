'use strict';

const slideCue = /^(?:首先|先|再|随后|然后|接着)看(?:左侧|右侧|左边|右边|上方|下方)(?:的[^。\n]{0,14})?[。！]?$/u;
const stageHeading = /^第一层是安全底座。$/u;
const recap = [
  /^但是，通过等保和密评，并不意味着工作秘密防护已经完成。$/u,
  /^(?:所以|因此)，在等保三级和密评底座之上，还需要建设第[一二三]层，也就是工作秘密专项防护能力。$/u,
  /^(?:所以|因此)，(?:这一页|本页)(?:最)?核心的结论是[：:]$/u,
  /^等保和密评解决的是“系统底座是否安全”，工作秘密专项防护解决的是“敏感文件进入系统以后，能否被识别、控制和追溯”。$/u,
];

const sections = [
  ['close', /(?:专项测评|专项评估).{0,10}(?:发现|找出|识别|定位).{0,8}(?:差距|短板|缺口)/u],
  ['measures', /可信身份|终端隔离|文件标识|传播追溯|流转追溯|监管联动/u],
  ['gap', /(?:谁|哪些人).{0,10}查看和下载|文件.{0,10}转发和打印/u],
  ['foundation', /等级保护加信息保密|(?:等级保护|等保)三级|商用密码应用安全性评估/u],
  ['context', /非涉密|日常办公流程|机关正常履职|内部文件|领导批示/u],
];

function removeSlideCues(blocks) {
  return blocks.filter(block => !slideCue.test(block) && !stageHeading.test(block));
}

function businessContext(block) {
  return block
    .replace(/^这里需要特别说明[，,]工作秘密不等于国家秘密。/u, '')
    .replace(/([^，。\n]+)是非涉密办公系统，不能存储、处理和传输国家秘密。/u,
      '$1承担非涉密办公业务。国家秘密的存储、处理和传输应在相应的涉密环境中进行。')
    .replace(/但是在日常政务办公中/u, '日常政务办公中')
    .replace(/同样可能影响机关/u, '可能影响机关')
    .replace(/^(?:因此|所以)，工作秘密保护不能再只依赖制度规定、人员承诺和用户自觉，还需要把/u,
      '因此，需要把');
}

function safetyFoundation(block) {
  return block.replace(/^对于[^。\n]{1,25}这类依托非涉密网络运行的政务办公系统，[\s]*(?=《)/u, '')
    .replace(/提出的是“等级保护加信息保密”的总体思路/u, '提出了“等级保护加信息保密”的防护思路')
    .replace(/^系统首先要达到([^，。]+)要求，保证/u, '本项目以$1为建设基础，保障')
    .replace(/涉及密码技术和密码产品的，还要开展/u, '涉及密码技术和产品时，还要开展')
    .replace(/，也就是我们通常讲的密评，/u, '，简称密评，用于');
}

function protectionGap(block) {
  return block.replace(/^等保主要回答[^。]+。它们不能直接回答[：:]/u,
    '在安全基础之上，防护要求还要落实到每份文件。需要明确')
    .replace(/一个文件是不是工作秘密，谁可以查看和下载，能不能转发和打印，文件传播到了哪里，发生风险后如何处置/u,
      '文件是否属于工作秘密、谁可以查看和下载、是否允许转发和打印，以及如何追溯文件流向和处置风险');
}

function protectionMeasures(block) {
  return block.replace(/^这部分包括([^；]+?)，保证([^；]+)；包括([^；]+?)，保证([^；]+)；还包括([^；]+?)，保证(.+)$/u,
    '用$1保障$2。用$3让$4。通过$5，让$6')
    .replace(/从进入系统开始，到使用、流转和处置，全过程持续受控/u,
      '从进入系统到使用、流转和处置都受到持续保护');
}

function implementationPlan(block) {
  return block.replace(/的建设不是推倒重来，而是在已有安全底座上，/u, '将依托现有安全基础，')
    .replace(/通过专项测评发现差距，再有针对性地补齐/u, '先通过专项测评找出差距，再有针对性地补齐')
    .replace(/下一页我们就看([^。]+)围绕这些差距，建立了怎样的业务安全总体框架。$/u,
      '接下来汇报$1围绕这些差距形成的业务安全总体框架。');
}

function mergeParagraphs(paragraphs, edit) {
  return paragraphs.map(paragraph => {
    const text = edit(paragraph).trim();
    return /[。！？；.!?]$/u.test(text) ? text : text + '。';
  }).join('');
}

// Regroup a complete briefing. Unrecognized content stays in its original order.
function reorganizeSpeech({ opening, body, term, verifiedBasis }) {
  const greeting = /^((?:各位|大家好)[^，,。！？：:\n]{0,28})[，,：:]/u.exec(opening);
  const groups = new Map(sections.map(([name]) => [name, []]));
  if (!greeting) return null;
  for (const block of removeSlideCues(body)) {
    if (recap.some(pattern => pattern.test(block))) continue;
    const section = sections.find(([, pattern]) => pattern.test(block));
    if (!section) return null;
    groups.get(section[0]).push(block);
  }
  if ([...groups.values()].some(blocks => !blocks.length)) return null;

  const announcesQuestions = /^(?:这一页|本页)主要回答两个问题[：:][^。；\n]{0,140}。$/u.test(
    opening.slice(greeting[0].length).trim());
  const intro = announcesQuestions
    ? greeting[1] + '，今天汇报' + term + '保护的要求，以及在现有安全基础上怎样开展专项防护。'
    : opening;
  return [
    intro,
    verifiedBasis,
    '落实到具体业务，' + mergeParagraphs(groups.get('context'), businessContext),
    mergeParagraphs(groups.get('foundation'), safetyFoundation),
    mergeParagraphs(groups.get('gap'), protectionGap),
    mergeParagraphs(groups.get('measures'), protectionMeasures),
    mergeParagraphs(groups.get('close'), implementationPlan),
  ].join('\n\n');
}

module.exports = { removeSlideCues, reorganizeSpeech };
