'use strict';

const path = require('node:path').posix;
const { DOMParser, XMLSerializer } = require('@xmldom/xmldom');
const { unzipSync, zipSync, strToU8 } = require('fflate');

const xmlDeclaration = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const packageRelations = 'http://schemas.openxmlformats.org/package/2006/relationships';
const officeRelations = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

function unpack(bytes, parts = () => true) {
  const names = new Set();
  let total = 0;
  return unzipSync(bytes, {
    filter({ name, originalSize }) {
      if (!name || /[\\\u0000]/.test(name) || name.startsWith('/') ||
          name.split('/').some(part => ['..', '.', '__proto__', 'constructor'].includes(part)) || names.has(name)) {
        throw Error('办公文件包含无效或重复的内部部件');
      }
      names.add(name);
      if (names.size > 4096) throw Error('办公文件的部件数量超出支持范围');
      if (!parts(name)) return false;
      total += originalSize;
      if (total > 64 * 1024 * 1024 || (/\.(?:xml|rels)$/i.test(name) && originalSize > 12 * 1024 * 1024)) {
        throw Error('办公文件解压后超出支持大小');
      }
      return true;
    },
  });
}

function xml(entries, part) {
  if (!Object.hasOwn(entries, part)) throw Error('办公文件缺少内部部件 ' + part);
  const bytes = entries[part];
  const encoding = bytes[0] === 255 && bytes[1] === 254 ? 'utf-16le'
    : bytes[0] === 254 && bytes[1] === 255 ? 'utf-16be' : 'utf-8';
  const input = new TextDecoder(encoding, { fatal: true }).decode(bytes);
  if (/<!DOCTYPE|<!ENTITY/i.test(input)) throw Error('办公文件包含不受支持的 XML 文档类型');
  return new DOMParser({
    onError(level) { if (level !== 'warning') throw Error('办公文件 XML 格式无效'); },
  }).parseFromString(input, 'application/xml').documentElement;
}

function saveXml(entries, part, root) {
  entries[part] = strToU8(xmlDeclaration + new XMLSerializer().serializeToString(root));
}

function children(node, name) {
  return Array.from(node?.childNodes || []).filter(child => child.nodeType === 1 &&
    (!name || (child.localName === name && child.namespaceURI === node.namespaceURI)));
}

function first(node, name) { return children(node, name)[0]; }

function descendants(node, name, namespace = node.namespaceURI) {
  return Array.from(node.getElementsByTagNameNS(namespace, name));
}

function element(parent, name, text) {
  const prefix = parent.prefix ? parent.prefix + ':' : '';
  const node = parent.ownerDocument.createElementNS(parent.namespaceURI, prefix + name);
  if (text !== undefined) node.textContent = text;
  return node;
}

function relationships(entries, owner) {
  const part = path.join(path.dirname(owner), '_rels', path.basename(owner) + '.rels');
  const root = xml(entries, part);
  return new Map(children(root, 'Relationship').filter(rel => rel.getAttribute('TargetMode') !== 'External')
    .map(rel => [rel.getAttribute('Id'), rel.getAttribute('Target')]));
}

function relationId(node) {
  return node.getAttributeNS(officeRelations, 'id') ||
    node.getAttributeNS('http://purl.oclc.org/ooxml/officeDocument/relationships', 'id');
}

function relatedPart(owner, target) {
  if (!target || /[\\:?#\u0000]/.test(target)) throw Error('办公文件的内部部件链接无效');
  const decoded = decodeURIComponent(target);
  const part = path.normalize(decoded.startsWith('/') ? decoded.slice(1) : path.join(path.dirname(owner), decoded));
  if (part === '..' || part.startsWith('../') || part.startsWith('/') || /[\\:?#\u0000]/.test(part)) {
    throw Error('办公文件的内部部件链接超出范围');
  }
  return part;
}

function zip(entries) { return Buffer.from(zipSync(entries, { level: 3 })); }

const escapeXml = value => String(value).replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[char]);
const validXmlText = value => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\uD800-\uDFFF\uFFFE\uFFFF]/u.test(value);

module.exports = {
  unpack, xml, saveXml, children, first, descendants, element, relationships, relationId, relatedPart,
  zip, escapeXml, validXmlText, xmlDeclaration, packageRelations, officeRelations,
};
