'use strict';

const { createHash } = require('node:crypto');
const { publicUrl, readPublic, extractPage, searchLinks, rssLinks, sitemapLinks } = require('./web-reader.cjs');
const { removeSlideCues, reorganizeSpeech } = require('./speech.cjs');

// Official full-text entry points. Content, dates, and conclusions are checked live.
const secrecyLaw = '中华人民共和国保守国家秘密法';
const civilServiceLaw = '中华人民共和国公务员法';
const secrecyRegulation = secrecyLaw + '实施条例';
const lawSources = new Map([[secrecyLaw, [
  'https://www.gov.cn/yaowen/liebiao/202402/content_6934648.htm',
  'https://tjj.beijing.gov.cn/zwgkai/lzyj_31357/fl/202002/t20200216_1637811.html',
  'https://www.beijing.gov.cn/zhengce/zhengcefagui/202402/t20240228_3571751.html',
  'https://www.12339.gov.cn/article/h5_law_con/6',
]], [civilServiceLaw, [
  'https://www.samr.gov.cn/zw/zfxxgk/fdzdgknr/bgt/art/2023/art_6af2e9cf52224593b4dc15258bb34860.html',
  'https://whhlyt.nx.gov.cn/zwgk/fdzdgknr/flfg/201909/t20190924_3644655.html',
]], [secrecyRegulation, [
  'https://www.gov.cn/zhengce/content/202407/content_6963933.htm',
  'https://www.mee.gov.cn/zcwj/gwywj/202407/t20240723_1082257.shtml',
]]]);
const vendorDomains = [
  [/OpenAI|ChatGPT|Codex/i, 'openai.com'],
  [/macOS|MacBook|Apple|苹果/i, 'apple.com'],
  [/DeepSeek/i, 'deepseek.com'],
  [/Excel|Office|Microsoft|微软/i, 'microsoft.com'],
  [/Electron/i, 'electronjs.org'],
];
const documentIndexes = new Map([['electronjs.org', 'https://www.electronjs.org/sitemap.xml']]);
const hostIs = (host, domain) => host === domain || host.endsWith('.' + domain);
const officialGovernment = host => ['gov.cn', 'gov.uk', 'gov', 'europa.eu'].some(domain => hostIs(host, domain));
const officialHost = host => officialGovernment(host) || vendorDomains.some(([, domain]) => hostIs(host, domain));
const safeLabel = value => String(value).replace(/[\[\]()\r\n]/g, ' ').trim();
const link = (label, address) => '[' + safeLabel(label) + '](' + address.replace(/[()]/g, s => s === '(' ? '%28' : '%29') + ')';
const literal = text => text.replace(/\[/g, '［').replace(/\]/g, '］').replace(/[`*]/g, '');
const withoutSpace = value => value.normalize('NFKC').replace(/\s/gu, '');
const hash = text => createHash('sha256').update(text).digest('hex');

function planResearch(text) {
  const heading = String(text || '').trim().split(/\r?\n/, 1)[0].slice(0, 540);
  if (!heading) throw Error('请输入要查找的问题或公开网页地址');
  const title = /《([^》]{3,80})》/.exec(heading)?.[1] || '';
  const term = /[“「"]([^”」"]{2,24})[”」"]\s*(?:是不是|是否|有无).*?(?:新增|增加|出现)/u.exec(heading)?.[1] ||
    /(?:检查|核对|确认|判断)(?:一下|下)?[\s，,：:]*(\p{Script=Han}{2,18}?)\s*(?:是不是|是否|有无).*?(?:新增|增加|出现)/u.exec(heading)?.[1] || '';
  const law = /(?:法|条例|办法|规定|规则|规程|名录)$/.test(title);
  const years = [...new Set(heading.match(/\b(?:19|20)\d{2}(?=年|\b)/g) || [])].map(Number).sort((a, b) => b - a).slice(0, 2);
  const direct = [];
  for (const address of heading.match(/https:\/\/[^\s<>，。；、）]+/g) || []) {
    try { direct.push(publicUrl(address).href); } catch {}
  }
  const domain = law ? 'gov.cn' : vendorDomains.find(([pattern]) => pattern.test(heading))?.[1] ||
    (/政府|国务院|政策|公告|法规|通知/.test(heading) ? 'gov.cn' : '');
  const query = (title || heading.replace(/https:\/\/[^\s<>，。；、）]+/g, '')
    .replace(/^(?:请|帮我|搜索|查找|核对|查一下|查询)+\s*/u, '').trim()).slice(0, 180);
  if (!direct.length && !query) throw Error('请输入公开网址或检索关键词');
  if (!title && /(?:\bsk-(?:proj-)?[A-Za-z0-9_-]{16,}\b|\bBearer\s+|API\s*Key\s*[=:：]|\bgh[pousr]_[A-Za-z0-9]{20,})/i.test(query)) {
    throw Error('请仅输入可公开发送的检索词');
  }
  const compare = Boolean(law && term && /新增|增加|老版|旧版|上一个版本|修订前|版本|修订/.test(heading));
  const officialQueries = direct.length && !compare ? [] : (domain ? [
    'site:' + domain + ' ' + query + (years[0] ? ' ' + years[0] : ''),
    ...(compare ? ['site:' + domain + ' ' + query + (years[1] ? ' ' + years[1] : ' 旧版 全文')] : []),
  ] : [query]);
  return { query, title, term, years, domain, direct: [...new Set(direct)].slice(0, 4), compare, officialQueries,
    secondaryQuery: domain && !law && !direct.length ? query : '' };
}

const numeral = '零一二三四五六七八九';
function articleNumber(raw) {
  if (/^\d+$/.test(raw)) return Number(raw);
  const [hundreds, rest] = raw.includes('百') ? raw.split('百') : ['', raw];
  const [tens, ones] = rest.includes('十') ? rest.split('十') : ['', rest];
  return (hundreds ? numeral.indexOf(hundreds) * 100 : 0) +
    (rest.includes('十') ? (tens ? numeral.indexOf(tens) : 1) * 10 : 0) +
    (ones ? numeral.indexOf(ones.replace(/^零/, '')) : 0);
}

function statute(page, title) {
  if (!page.title.includes(title) || /草案|解读|释义|答记者问|征求意见/.test(page.title) ||
      !officialGovernment(new URL(page.url).hostname)) return null;
  const matches = [...page.text.matchAll(/^(第([一二三四五六七八九十百零\d]+)条)(?=\s|[^款之\d])/gm)];
  if (matches.length < 3 || matches.some((match, index) => articleNumber(match[2]) !== index + 1)) return null;
  const articles = matches.map((match, index) => ({
    label: match[1],
    body: page.text.slice(match.index, matches[index + 1]?.index).trim()
      .replace(/\n第[一二三四五六七八九十百零]+章[^\n]*$/u, ''),
  }));
  const final = articles.at(-1);
  const duration = /自\s*((?:19|20)\d{2})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日\s*起施行/.exec(final.body);
  if (!duration) return null;
  const close = final.body.indexOf('。', duration.index + duration[0].length);
  if (close !== -1) final.body = final.body.slice(0, close + 1);
  const year = Number(duration[1]);
  const effective = year + '年' + Number(duration[2]) + '月' + Number(duration[3]) + '日';
  const operative = articles.map(article => article.body);
  return { ...page, year, effective, articles,
    digest: hash(operative.join('\n')), finalArticle: final.label };
}

function citation(page, locator, excerpt, extra = {}) {
  return {
    url: page.url,
    title: page.title,
    fetchedAt: page.fetchedAt,
    official: officialGovernment(new URL(page.url).hostname) || Boolean(page.official),
    locator,
    excerpt: excerpt.slice(0, 640),
    ...extra,
  };
}

function quoteAnchor(url, start) {
  return url + '#:~:text=' + encodeURIComponent(start.slice(0, 46));
}

function sourceLink(source) {
  const article = /^第[一二三四五六七八九十百零\d]+条$/u.test(source.locator);
  return link(source.title + (article ? ' ' + source.locator : ''),
    article ? quoteAnchor(source.url, source.locator) : source.url);
}

function speechDraft(prompt, title, term, year) {
  const [instruction, ...lines] = prompt.split(/\r?\n/);
  if (!/讲稿|讲话稿|发言稿|汇报稿/.test(instruction) || !year || title !== secrecyLaw ||
      term !== '工作秘密') return null;
  const blocks = lines.join('\n').trim().split(/\n\s*\n/).map(block => block.trim());
  const start = blocks.findIndex(block => /^(?:各位|大家好)[^。\n]{0,30}[，,:：]/.test(block));
  const index = blocks.findIndex((block, i) => i > start && block.includes('保守国家秘密法') &&
    block.includes(String(year)) && block.includes(term));
  return start < 0 || index < 0 ? null : { blocks, start, index };
}

function revisedSpeech(prompt, doc, before, article, { title, term }, implementation) {
  const draft = speechDraft(prompt, title, term, doc.year);
  if (!draft || !article || !article.body.includes('不属于国家秘密') || !article.body.includes('必要的保护措施')) return '';
  const { blocks, start, index } = draft;
  const links = [
    link(before.year + ' 年版全文', before.url),
    link('保密法' + article.label, quoteAnchor(doc.url, article.label)),
  ];
  const method = article.body.includes('工作秘密管理办法') ? '按工作秘密管理办法' : '';
  let basis = '与' + before.year + '年版相比，' + doc.effective + '施行的《' + title + '》' + article.label +
    '增列了工作秘密保护要求。机关、单位履职时产生或获取的事项，如果属于国家秘密之外，且泄露后会造成一定不利影响，应' +
    method + '采取必要的保护措施。';
  if (implementation) {
    basis += implementation.effective + '施行的配套条例' + implementation.locator +
      '进一步明确了技术防护和自监管等措施。';
    links.push(link('实施条例' + implementation.locator, quoteAnchor(implementation.url, implementation.locator)));
  }
  const verifiedBasis = basis + ' ' + links.join(' · ');
  const body = blocks.slice(start + 1).filter((_, offset) => offset + start + 1 !== index);
  const reorganized = reorganizeSpeech({ opening: blocks[start], body, term, verifiedBasis });
  if (reorganized) return reorganized;
  blocks[index] = verifiedBasis;
  return removeSlideCues(blocks.slice(start)).join('\n\n');
}

function compareVersions(pages, plan, prompt, relatedLaws) {
  const versions = new Map();
  for (const page of pages) {
    const law = statute(page, plan.title);
    if (law && !versions.has(law.year)) versions.set(law.year, law);
  }
  const years = [...versions.keys()].sort((a, b) => b - a);
  const latest = versions.get(plan.years[0] || years[0]);
  const previous = latest && versions.get(plan.years[1] || years.find(year => year < latest.year));
  if (!latest || !previous) {
    const known = [...versions.values()].map(doc =>
      link(doc.year + ' 年官方全文', doc.url)).join('、');
    return {
      answer: '尚缺可核对的两版官方全文，暂无法判断“' + plan.term + '”是否新增。' +
        (known ? '\n\n已读到的版本 ' + known : ''),
      sources: [...versions.values()].map(doc => citation(doc, doc.finalArticle, doc.articles.at(-1).body)),
      comparison: { verified: false, term: plan.term },
    };
  }
  const matches = doc => doc.articles.filter(article => withoutSpace(article.body).includes(withoutSpace(plan.term)));
  const olderHits = matches(previous);
  const newerHits = matches(latest);
  const found = hits => hits.length ? '“' + plan.term + '”见于' + hits.map(item => item.label).join('、') :
    '全文未见“' + plan.term + '”';
  const olderReference = olderHits[0] || previous.articles.at(-1);
  const newerReference = newerHits[0] || latest.articles.at(-1);
  const documents = [
    citation(previous, '全文第 1 至 ' + previous.articles.length + ' 条', olderReference.body,
      { year: previous.year, effective: previous.effective, count: previous.articles.length, digest: previous.digest }),
    citation(latest, newerReference.label, newerReference.body,
      { year: latest.year, effective: latest.effective, count: latest.articles.length, digest: latest.digest }),
  ];
  const added = olderHits.length === 0 && newerHits.length > 0;
  let answer = '已核对《' + plan.title + '》两版官方全文。\n\n' +
    '- ' + link(previous.year + ' 年版全文', previous.url) + '自 ' + previous.effective + '起施行，共 ' +
    previous.articles.length + ' 条，' + found(olderHits) + '。\n' +
    '- ' + link(latest.year + ' 年版' + newerReference.label, quoteAnchor(latest.url, newerReference.label)) +
    '自 ' + latest.effective + '起施行，共 ' + latest.articles.length + ' 条，' + found(newerHits) + '。';
  if (added) {
    answer += '\n\n相较于核对的旧版，“' + plan.term + '”是新版新增的明确条文表述。';
    const relatedVersions = relatedLaws.map(({ page, title }) => statute(page, title)).filter(Boolean);
    for (const related of relatedVersions.filter(law => law.year < latest.year)) {
      const article = matches(related)[0];
      if (!article) continue;
      const matchingLine = article.body.split('\n').find(line => line.includes(plan.term)) || article.body;
      documents.push(citation(related, article.label, matchingLine, { year: related.year, effective: related.effective }));
      answer += '\n\n' + related.effective + '施行的《' + civilServiceLaw + '》' + article.label + '已有“' +
        plan.term + '”的表述。' + link('《' + civilServiceLaw + '》' + article.label, quoteAnchor(related.url, article.label));
      break;
    }
    let implementation;
    for (const related of relatedVersions.filter(law => law.title.includes(secrecyRegulation) && law.year >= latest.year)) {
      const article = matches(related).find(item => item.body.includes('技术防护') && item.body.includes('自监管'));
      if (!article) continue;
      implementation = citation(related, article.label, article.body, { year: related.year, effective: related.effective });
      documents.push(implementation);
      answer += '\n\n' + related.effective + '施行的配套条例进一步明确，机关、单位应对工作秘密采取技术防护、自监管等措施。' +
        link('实施条例' + article.label, quoteAnchor(related.url, article.label));
      break;
    }
    const edited = revisedSpeech(prompt, latest, previous, newerHits[0], plan, implementation);
    if (edited) answer = '## 讲稿修订\n\n' + edited + '\n\n## 法规核对\n\n' + answer;
  }
  return {
    answer, sources: documents,
    comparison: { verified: true, term: plan.term, previous: previous.year, latest: latest.year,
      previousArticles: olderHits.map(article => article.label), latestArticles: newerHits.map(article => article.label), added },
  };
}

function termsOf({ title, term, query }) {
  if (title) return [title, term].filter(Boolean);
  const significant = query.replace(/官方(?:原文|文档|网站|说明|来源|公告)?|有出处|请提供|相关|如何|怎么/gu, ' ');
  return [...new Set(significant.toLocaleLowerCase().match(/[a-z\d]{2,}|\p{Script=Han}{2,}/gui) || [])];
}

function bestPassage(page, terms) {
  const score = text => terms.reduce((total, term) =>
    total + (text.toLocaleLowerCase().includes(term.toLocaleLowerCase()) ? Math.min(term.length, 12) : 0), 0);
  const lines = page.text.split('\n').filter(line => line.length > 35);
  const eligible = (lines.length ? lines : [page.text]).map(line => ({ line, score: score(line) }));
  eligible.sort((a, b) => b.score - a.score);
  return { excerpt: eligible[0].line, score: score(page.title) * 2 + eligible[0].score };
}

async function runResearch({ plan, prompt, signal, reader = readPublic, officialOnly = false }) {
  const official = url => officialHost(url.hostname) || Boolean(plan.domain && hostIs(url.hostname, plan.domain));
  const brave = url => url.hostname === 'search.brave.com';
  const bing = url => ['cn.bing.com', 'www.bing.com'].includes(url.hostname);
  const permittedOfficial = url => official(url) || brave(url) && url.pathname.startsWith('/go/v1/');
  const getLinks = async (address, allow, extract) => {
    try { return extract((await reader(address, { signal, allow })).html); }
    catch { return []; }
  };
  const search = async query => {
    const first = await getLinks('https://search.brave.com/search?' + new URLSearchParams({ q: query }), brave, searchLinks);
    if (first.length) return first;
    signal.throwIfAborted();
    return getLinks('https://cn.bing.com/search?' + new URLSearchParams({ q: query, format: 'rss' }), bing, rssLinks);
  };
  const load = async (urls, allow) => {
    const candidates = [...new Set(urls)].slice(0, 8);
    const results = await Promise.allSettled(candidates.map(async url => {
      const page = extractPage(await reader(url, { signal, ...(allow && { allow }) }));
      if (page.text.length < 100) return null;
      return { ...page, official: official(new URL(page.url)) };
    }));
    signal.throwIfAborted();
    return results.flatMap(result => result.status === 'fulfilled' && result.value ? [result.value] : []);
  };
  const terms = termsOf(plan);
  const topic = terms.filter(term => term.length >= 4 && !plan.domain.split('.')[0].includes(term));
  const index = documentIndexes.get(plan.domain);
  const catalog = async () => {
    if (!index || !topic.length || !plan.officialQueries.length) return [];
    const normalize = value => value.toLocaleLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
    const matches = (await getLinks(index, official, sitemapLinks)).filter(address => {
      const name = new URL(address).pathname.split('/').filter(Boolean).at(-1) || '';
      return topic.some(term => normalize(name) === normalize(term));
    });
    return load(matches, permittedOfficial);
  };
  const relatedTitles = plan.compare && plan.title === secrecyLaw && plan.term === '工作秘密'
    ? [civilServiceLaw, secrecyRegulation] : [];
  const [direct, known, indexed, context] = await Promise.all([
    load(plan.direct, officialOnly ? permittedOfficial : undefined),
    load(lawSources.get(plan.title) || [], permittedOfficial),
    catalog(),
    Promise.all(relatedTitles.map(async title =>
      (await load(lawSources.get(title), permittedOfficial)).map(page => ({ page, title })))),
  ]);
  const relatedLaws = context.flat();
  if (plan.compare) {
    const result = compareVersions([...direct, ...known], plan, prompt, relatedLaws);
    if (result.comparison.verified) return result;
  }
  const alternatives = indexed.length ? [] : await Promise.all(plan.officialQueries.map(search));
  const found = await load(alternatives.flat(), plan.domain || officialOnly ? permittedOfficial : undefined);
  const gathered = [...direct, ...known, ...indexed, ...found];
  if (plan.compare) return compareVersions(gathered, plan, prompt, relatedLaws);
  const rank = pages => pages.map(page => ({ page, ...bestPassage(page, terms) }))
    .filter(({ page, score }) => score || terms.length === 0 || direct.includes(page));
  let pages = rank(gathered);
  if (!pages.length && plan.secondaryQuery) pages = rank(await load(await search(plan.secondaryQuery)));
  const unique = [...new Map(pages.map(item => [item.page.url, item])).values()]
    .sort((a, b) => Number(b.page.official) - Number(a.page.official) || b.score - a.score).slice(0, 5);
  const sources = unique.map(({ page, excerpt }) => citation(page, '网页正文摘录', excerpt.slice(0, 360)));
  const answer = sources.length ? sources.map(item =>
    '- ' + link(item.title, item.url) + (item.official ? ' · 官方来源' : '') + '\n  ' + literal(item.excerpt)).join('\n\n') :
    '本次没有读到可引用的正文。可以缩短检索词，或输入能公开访问的官方 HTTPS 原文链接。';
  return { answer, sources };
}

module.exports = { planResearch, runResearch, statute, officialHost, speechDraft, sourceLink };
