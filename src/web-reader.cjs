'use strict';

const https = require('node:https');
const dns = require('node:dns/promises');
const { BlockList, isIP } = require('node:net');
const { parseDocument, DomUtils } = require('htmlparser2');

const limit = 2 * 1024 * 1024;
const blocked = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) blocked.addSubnet(address, prefix, 'ipv4');
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
const virtualDns = new BlockList();
virtualDns.addSubnet('198.18.0.0', 15, 'ipv4');
for (const [address, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) {
  blocked.addSubnet(address, prefix, 'ipv6');
}

function publicAddress(address, family) {
  if (family === 4) return !blocked.check(address, 'ipv4');
  return family === 6 && globalV6.check(address, 'ipv6') && !blocked.check(address, 'ipv6');
}

function publicUrl(value) {
  const url = new URL(value);
  const name = url.hostname.replace(/\.$/, '');
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      !name.includes('.') || isIP(name.replace(/^\[|\]$/g, '')) ||
      /(?:^|\.)(?:localhost|local|internal|test|invalid|onion|example|home\.arpa)$/.test(name) ||
      url.href.length > 4096) throw Error('只接受公开 HTTPS 网页');
  url.hostname = name;
  url.hash = '';
  return url;
}

const virtualAddress = ({ address, family }) => family === 4 && virtualDns.check(address, 'ipv4');

function pinned(records, options, callback) {
  if (!records.length) callback(Error('网页地址未解析到公网'));
  else if (options.all) callback(null, records);
  else callback(null, records[0].address, records[0].family);
}

async function publicRecords(host, signal) {
  const records = await dns.lookup(host, { all: true, order: 'ipv4first' });
  if (records.every(({ address, family }) => publicAddress(address, family))) return records;
  if (!records.length || !records.every(virtualAddress)) return [];

  // Some VPNs return synthetic addresses. Resolve again over HTTPS and pin the public answer.
  const resolver = new URL('https://cloudflare-dns.com/dns-query');
  resolver.search = new URLSearchParams({ name: host, type: 'A' });
  const response = await request(resolver, signal, {
    accept: 'application/dns-json', content: /^application\/dns-json(?:[;\s]|$)/i,
    lookup(name, options, callback) {
      dns.lookup(name, { all: true }).then(values => pinned(values.filter(
        value => publicAddress(value.address, value.family) || virtualAddress(value)
      ), options, callback), callback);
    },
  });
  const reply = JSON.parse(response.bytes?.toString('utf8') || '{}');
  if (reply.Status !== 0 || !Array.isArray(reply.Answer)) return [];
  const answers = reply.Answer.filter(item => item.type === 1)
    .map(item => ({ address: item.data, family: 4 }));
  return answers.every(({ address }) => isIP(address) === 4 && publicAddress(address, 4)) ? answers : [];
}

function request(url, signal, {
  accept = 'text/html, application/xml, application/rss+xml, text/plain',
  content = /^(?:text\/(?:html|plain|xml)|application\/(?:xhtml\+xml|rss\+xml|xml))(?:[;\s]|$)/i,
  lookup = (host, options, callback) => publicRecords(host, signal)
    .then(records => pinned(records, options, callback), callback),
} = {}) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      lookup, agent: false, signal,
      headers: { 'user-agent': 'Zifang (public source reader)', accept },
    }, response => {
      if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
        response.resume();
        resolve({ redirect: response.headers.location });
        return;
      }
      const contentType = response.headers['content-type'] || '';
      if (response.statusCode !== 200 || !content.test(contentType)) {
        response.resume();
        reject(Error('网页正文无法读取'));
        return;
      }
      response.on('error', reject);
      const chunks = [];
      let size = 0;
      response.on('data', chunk => {
        size += chunk.length;
        if (size > limit) {
          response.destroy(Error('网页正文过大'));
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => resolve({ bytes: Buffer.concat(chunks), contentType }));
    });
    req.on('error', reject);
  });
}

function decode(bytes, contentType) {
  const charset = /charset\s*=\s*["']?([\w-]+)/i.exec(contentType)?.[1] ||
    /charset\s*=\s*["']?([\w-]+)/i.exec(bytes.subarray(0, 4096).toString('latin1'))?.[1] || 'utf-8';
  try { return new TextDecoder(/^(?:gbk|gb2312)$/i.test(charset) ? 'gb18030' : charset).decode(bytes); }
  catch { return bytes.toString('utf8'); }
}

async function readPublic(value, { signal, allow = () => true }) {
  const lifetime = AbortSignal.any([signal, AbortSignal.timeout(9000)]);
  let url = publicUrl(value);
  for (let attempt = 0; attempt < 4; attempt++) {
    if (!allow(url)) throw Error('网页不在本次查找的来源范围内');
    const response = await request(url, lifetime);
    if (!response.redirect) {
      return { url: url.href, html: decode(response.bytes, response.contentType), fetchedAt: new Date().toISOString() };
    }
    const next = new URL(response.redirect, url);
    if (next.protocol === 'http:') next.protocol = 'https:';
    url = publicUrl(next);
  }
  throw Error('网页跳转过多');
}

const omitted = new Set(['head', 'script', 'style', 'noscript', 'svg', 'template', 'iframe', 'nav', 'footer', 'header', 'form', 'aside']);
const blocks = new Set(['p', 'div', 'br', 'li', 'section', 'article', 'tr', 'blockquote', 'pre', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
function visibleText(root) {
  const chunks = [];
  const visit = node => {
    if (node.type === 'text') chunks.push(node.data);
    else if (!omitted.has(node.name) && node.attribs?.['aria-hidden'] !== 'true' && !Object.hasOwn(node.attribs || {}, 'hidden')) {
      if (blocks.has(node.name)) chunks.push('\n');
      for (const child of node.children || []) visit(child);
      if (blocks.has(node.name)) chunks.push('\n');
    }
  };
  visit(root);
  return chunks.join('').normalize('NFKC').split(/\n+/).map(line => line.trim().replace(/[\p{Z}\t]+/gu, ' ')).filter(Boolean).join('\n');
}

function extractPage({ html, url, fetchedAt }) {
  const root = parseDocument(html);
  const meta = DomUtils.getElementsByTagName('meta', root.children);
  const headerTitle = meta.find(tag => /^(articleTitle|og:title)$/i.test(tag.attribs.name || tag.attribs.property || ''))?.attribs.content;
  const heading = DomUtils.getElementsByTagName('h1', root.children, true, 1)[0];
  const docTitle = DomUtils.getElementsByTagName('title', root.children, true, 1)[0];
  const title = String(headerTitle || (heading && DomUtils.textContent(heading).trim()) ||
    (docTitle && DomUtils.textContent(docTitle)) || new URL(url).hostname).trim().slice(0, 220);
  const content = DomUtils.findOne(tag =>
    /^(?:UCAP-CONTENT|zoom|articleContent|article-content)$/i.test(tag.attribs?.id || '') ||
    /(?:^|\s)(?:trs_editor_view|article-content|markdown)(?:\s|$)/i.test(tag.attribs?.class || ''), root.children) ||
    DomUtils.findOne(tag => ['article', 'main'].includes(tag.name), root.children);
  const text = visibleText(content || root).slice(0, 90000);
  return { url, title, text, fetchedAt };
}

function searchLinks(html) {
  const root = parseDocument(html);
  const hits = DomUtils.findAll(tag => tag.attribs?.['data-type'] === 'web', root.children).slice(0, 10);
  return hits.flatMap(hit => {
    const first = DomUtils.findOne(tag => tag.name === 'a' && typeof tag.attribs?.href === 'string', hit.children);
    if (!first) return [];
    try {
      const link = new URL(first.attribs.href, 'https://search.brave.com');
      if (link.protocol === 'http:') link.protocol = 'https:';
      if (link.hostname === 'search.brave.com' && !link.pathname.startsWith('/go/v1/')) return [];
      return [publicUrl(link).href];
    } catch { return []; }
  });
}

function rssLinks(xml) {
  const root = parseDocument(xml, { xmlMode: true });
  return DomUtils.getElementsByTagName('item', root.children, true, 10).flatMap(item => {
    const entry = DomUtils.getElementsByTagName('link', item.children, true, 1)[0];
    if (!entry) return [];
    try {
      const address = new URL(DomUtils.textContent(entry));
      if (address.protocol === 'http:') address.protocol = 'https:';
      return [publicUrl(address).href];
    } catch { return []; }
  });
}

function sitemapLinks(xml) {
  const root = parseDocument(xml, { xmlMode: true });
  const entries = DomUtils.getElementsByTagName('url', root.children);
  return entries.flatMap(entry => {
    const address = DomUtils.getElementsByTagName('loc', entry.children, false, 1)[0];
    if (!address) return [];
    try { return [publicUrl(DomUtils.textContent(address)).href]; }
    catch { return []; }
  });
}

module.exports = { publicUrl, publicAddress, readPublic, extractPage, searchLinks, rssLinks, sitemapLinks };
