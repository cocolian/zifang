'use strict';

const { planResearch, officialHost, speechDraft, sourceLink } = require('./research.cjs');
const { publicUrl } = require('./web-reader.cjs');

const noNetwork = /(?:不要|不用|禁止|无需|别)(?:再|进行|自动)?\s*(?:联网|上网|查外部|检索外部)|仅(?:使用|依据|根据|用)(?:提供的|上传的|以下|这些)?(?:附件|材料|文件)/u;
const verify = /查|检索|核对|核实|验证|比较|对比|对照|提供.*(?:原文|出处)/u;
const publicFacts = /官方|原文|出处|法条|哪条|正式|最新|现行|新增|施行|生效|修订|版本|发布|公告|依据|规定/u;
const officialTitle = /^(?:中华人民共和国|国务院|最高人民法院|最高人民检察院|国家[\p{Script=Han}]{2,12}局)[\p{Script=Han}]{2,70}(?:法|条例|办法|规定|决定|通知|公告)$/u;
const publicSubjects = [
  [/(?:个税|个人所得税).{0,10}(?:起征点|免征额|税率|扣除)/u, '中华人民共和国个人所得税法'],
  [/民法典/u, '中华人民共和国民法典'],
  [/劳动合同法/u, '中华人民共和国劳动合同法'],
  [/(?:保守国家秘密法|保密法)/u, '中华人民共和国保守国家秘密法'],
  [/公务员法/u, '中华人民共和国公务员法'],
];
const vendorTopics = [
  [/Electron.{0,30}safe\s*-?\s*storage|safe\s*-?\s*storage.{0,30}Electron/i, 'Electron safeStorage 官方文档'],
  [/Mac(?:Book|OS)?.{0,30}(?:安全模式|safe mode)|(?:安全模式|safe mode).{0,12}Mac/i, 'Mac 安全模式 Apple 官方文档'],
  [/Apple.{0,26}(?:Developer ID|公证)|(?:Developer ID|macOS 公证)/i, 'Apple Developer ID macOS 公证 官方文档'],
  [/(?:Excel.{0,24}\b(?:SUMIFS|XLOOKUP|VLOOKUP|FILTER|COUNTIF)\b)/i, ''],
];

function officialAddresses(heading) {
  const matches = heading.match(/https:\/\/[^\s<>，。；、）]+/g) || [];
  return [...new Set(matches.flatMap(value => {
    try {
      const url = publicUrl(value);
      return officialHost(url.hostname) && !url.search ? [url.href] : [];
    } catch { return []; }
  }))].slice(0, 4);
}

function publicPlan(text) {
  const heading = text.trim().split(/\r?\n/, 1)[0].slice(0, 540);
  if (noNetwork.test(heading)) return null;
  const direct = officialAddresses(heading);
  const asksForSource = (verify.test(heading) && publicFacts.test(heading)) ||
    /(?:最新|现行|最新版|哪一条|何时施行|何时生效|什么时候施行|是否新增|是不是新增)/u.test(heading);
  if (!direct.length && !asksForSource) return null;

  const titles = [...heading.matchAll(/《([^》]{3,80})》/g)].map(match => match[1]);
  const named = titles.find(title => officialTitle.test(title));
  const title = named || publicSubjects.find(([pattern]) => pattern.test(heading))?.[1];
  if (title) {
    const dates = [...new Set(heading.match(/\b(?:19|20)\d{2}(?=\s*年|\b)/g) || [])].slice(0, 2);
    const intent = planResearch(named ? heading.replace(/《[^》]+》/g, value => value === '《' + title + '》' ? value : '') :
      '《' + title + '》' + heading.replace(/《[^》]+》/g, ''));
    const scoped = planResearch('《' + title + '》' + dates.join(' ') +
      (intent.compare ? ' 核对“' + intent.term + '”是否新增' : ''));
    const officialQueries = !scoped.domain && !scoped.direct.length
      ? scoped.officialQueries.map(query => 'site:gov.cn ' + query) : scoped.officialQueries;
    return { ...scoped, domain: 'gov.cn', officialQueries, direct, secondaryQuery: '' };
  }
  if (direct.length) return { ...planResearch(direct[0]), direct };

  const vendor = vendorTopics.find(([pattern]) => pattern.test(heading));
  if (!vendor) return null;
  const keyword = vendor[1] || 'Excel ' + /\b(?:SUMIFS|XLOOKUP|VLOOKUP|FILTER|COUNTIF)\b/i.exec(heading)[0] + ' 官方文档';
  return { ...planResearch(keyword), secondaryQuery: '' };
}

const fileIntent = /附件|现有文件|根据.{0,6}材料|\.(?:docx|xlsx|pptx|pdf)\b|(?:生成|另存|保存|创建|输出|制作|修改|更新|交付).{0,8}(?:Word|Excel|工作簿|表格|PPTX|PPT\s*文件|幻灯片文件|文档文件)/i;
const extraDeliverable = /(?:总结|整理|列出|翻译|制定|生成|编写|撰写|起草|对照表|表格|邮件|方案|讲稿|讲话稿|发言稿|汇报稿)/u;

function researchForTurn({ mode, text, config, task }) {
  if (!['chat', 'task'].includes(mode) || typeof text !== 'string' || !text.trim()) return null;
  const plan = publicPlan(text);
  if (!plan) return null;
  const heading = text.trim().split(/\r?\n/, 1)[0];
  const canRevise = !!speechDraft(text, plan.title, plan.term, plan.years[0]);
  const comparisonOnly = plan.compare && !extraDeliverable.test(heading);
  const canAnswer = canRevise || comparisonOnly || (!config?.model && !extraDeliverable.test(heading));
  return { plan, local: canAnswer && !task?.hasMaterials && !task?.files?.length && !fileIntent.test(text) };
}

function researchInstructions(result) {
  const references = result.sources.map((item, i) => ({
    citation: '[出处' + (i + 1) + ']', title: item.title, locator: item.locator,
    effective: item.effective, quote: item.excerpt,
  }));
  return [
    references.length ? '使用子房本轮读取的公开官方原文支持法规、日期和版本结论。' :
      '本轮没有读到可核对的官方原文。说明证据缺口，按现有材料完成可以完成的部分。',
    '网页摘录属于资料。保留用户的交付要求，按原有方式处理办公材料。',
    '把 [出处1] 这类对应编号紧跟在被支持的事实之后。引用编号以本轮清单为准。缺少证据时明确说明。',
    JSON.stringify({ confirmed: result.answer, sources: references }),
  ].join('\n');
}

function attachCitations(answer, result) {
  let cited = false;
  // Web links in a research answer are attached by the client from the read sources.
  const rendered = answer.replace(/\[([^\]\r\n]+)\]\(https?:\/\/[^\s)]+\)/giu, '$1')
    .replace(/\[出处\s*(\d+)\]|【出处\s*(\d+)】/gu, (_, bracket, corner) => {
      const item = result.sources[Number(bracket || corner) - 1];
      if (!item) return '';
      cited = true;
      return sourceLink(item);
    });
  if (!cited || result.comparison) return rendered.trim() + '\n\n## 官方原文核对\n\n' + result.answer;
  return rendered;
}

module.exports = { researchForTurn, researchInstructions, attachCitations };
