'use strict';

const path = require('node:path');
const { makeDocx } = require('../docx.cjs');
const { unpack, xml, saveXml, children, first, descendants, relationships, relationId, relatedPart,
  zip, validXmlText } = require('./ooxml.cjs');

const wordPart = 'word/document.xml';
const presentationPart = 'ppt/presentation.xml';
const drawing = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const strictDrawing = 'http://purl.oclc.org/ooxml/drawingml/main';

function textPage(total, start, count, label, read) {
  const items = [];
  let budget = 24000;
  for (let index = start; index <= total && items.length < count && budget >= 2500; index++) {
    const original = read(index);
    const text = original.slice(0, 2500);
    items.push({ number: index, locator: label + ' ' + index, text, ...(text.length < original.length ? { truncated: true } : {}) });
    budget -= text.length;
  }
  const next = start + items.length;
  return { unit: label, total, items, next: next <= total ? next : null };
}

function wordParagraphs(entries) {
  const document = xml(entries, wordPart);
  const body = first(document, 'body');
  if (!body) throw Error('找不到 Word 正文');
  return { document, paragraphs: descendants(body, 'p') };
}

const wordSeparators = { tab: '\t', br: '\n', cr: '\n', noBreakHyphen: '\u2011', softHyphen: '\u00ad' };

function wordPieces(paragraph) {
  return descendants(paragraph, '*').filter(node => {
    if (node.localName !== 't' && !Object.hasOwn(wordSeparators, node.localName)) return false;
    let parent = node.parentNode;
    while (parent && !(parent.namespaceURI === paragraph.namespaceURI && parent.localName === 'p')) {
      parent = parent.parentNode;
    }
    return parent === paragraph;
  }).map(node => node.localName === 't' ? { node, text: node.textContent } : { text: wordSeparators[node.localName] });
}

function readWord(bytes, start, count) {
  const { paragraphs } = wordParagraphs(unpack(bytes, name => name === wordPart));
  return textPage(paragraphs.length, start, count, '段落', index =>
    wordPieces(paragraphs[index - 1]).map(piece => piece.text).join(''));
}

function replaceRuns(pieces, start, end, replacement) {
  let position = 0;
  for (const { node, text } of pieces) {
    if (!node && position + text.length > start && position < end) {
      throw Error('请分开修改跨越换行或制表符的文字');
    }
    position += text.length;
  }
  let offset = 0;
  let inserted = false;
  for (const { node, text: original } of pieces) {
    const next = offset + original.length;
    if (node && next > start && offset < end) {
      node.textContent = original.slice(0, Math.max(0, start - offset)) + (inserted ? '' : replacement) +
        original.slice(Math.max(0, end - offset));
      node.setAttributeNS('http://www.w3.org/XML/1998/namespace', 'xml:space', 'preserve');
      inserted = true;
    }
    offset = next;
  }
}

function editWord(bytes, replacements) {
  const entries = unpack(bytes);
  const { document, paragraphs } = wordParagraphs(entries);
  for (const { paragraph, find, replace } of replacements) {
    if (!find || /[\r\n\t]/.test(find + replace) || !validXmlText(find + replace)) {
      throw Error('Word 替换须使用单段有效文本');
    }
    const candidates = paragraph === undefined ? paragraphs : paragraphs.slice(paragraph - 1, paragraph);
    const matches = [];
    for (const candidate of candidates) {
      const runs = wordPieces(candidate);
      const text = runs.map(piece => piece.text).join('');
      const start = text.indexOf(find);
      if (start >= 0) matches.push({ runs, start, unique: text.indexOf(find, start + 1) < 0 });
    }
    if (matches.length !== 1 || !matches[0].unique) throw Error('待替换文本须唯一，请核对原文和段落编号');
    const { runs, start } = matches[0];
    replaceRuns(runs, start, start + find.length, replace);
  }
  saveXml(entries, wordPart, document);
  return zip(entries);
}

function readSlides(bytes, start, count) {
  const entries = unpack(bytes, name => name === presentationPart ||
    name === 'ppt/_rels/presentation.xml.rels' || /^ppt\/slides\/[^/]+\.xml$/.test(name));
  const presentation = xml(entries, presentationPart);
  const links = relationships(entries, presentationPart);
  const slides = children(first(presentation, 'sldIdLst'), 'sldId');
  return textPage(slides.length, start, count, '幻灯片', index => {
    const part = relatedPart(presentationPart, links.get(relationId(slides[index - 1])));
    const slide = xml(entries, part);
    const namespace = slide.namespaceURI?.startsWith('http://purl.oclc.org/') ? strictDrawing : drawing;
    return descendants(slide, 'p', namespace).map(paragraph =>
      descendants(paragraph, 't', namespace).map(node => node.textContent).join('')).filter(Boolean).join('\n');
  });
}

async function makeSlides(title, slides) {
  const PptxGenJS = require('pptxgenjs');
  const deck = new PptxGenJS();
  deck.layout = 'LAYOUT_WIDE';
  deck.title = title;
  deck.author = 'Zifang';
  deck.lang = 'zh-CN';
  for (const entry of slides) {
    const slide = deck.addSlide();
    slide.background = { color: 'F8F9FB' };
    slide.addText(entry.title, {
      x: 0.64, y: 0.47, w: 12.0, h: 0.78, fontFace: 'PingFang SC',
      fontSize: 29, bold: true, color: '14283B', margin: 0, fit: 'shrink',
    });
    slide.addText(entry.points.map(point => ({ text: point, options: { bullet: { indent: 19 }, breakLine: true } })), {
      x: 0.78, y: 1.55, w: 11.8, h: 5.30, fontFace: 'PingFang SC', fontSize: 21,
      color: '253951', paraSpaceAfter: 12, valign: 'top', margin: 0, fit: 'shrink',
    });
  }
  return Buffer.from(await deck.write({ outputType: 'nodebuffer' }));
}

async function readPdf(bytes, start, count, signal) {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  signal.throwIfAborted();
  const assets = path.dirname(require.resolve('pdfjs-dist/package.json'));
  const loading = getDocument({
    data: new Uint8Array(bytes),
    cMapUrl: path.join(assets, 'cmaps') + path.sep,
    cMapPacked: true,
    standardFontDataUrl: path.join(assets, 'standard_fonts') + path.sep,
    isEvalSupported: false,
    useWasm: false,
    disableFontFace: true,
  });
  const cancel = () => { void loading.destroy().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const pdf = await loading.promise;
    const pages = new Map();
    for (let number = start; number <= pdf.numPages && number < start + count; number++) {
      signal.throwIfAborted();
      const page = await pdf.getPage(number);
      const content = await page.getTextContent();
      pages.set(number, content.items.map(item => item.str ? item.str + (item.hasEOL ? '\n' : ' ') : '').join('').trim());
      page.cleanup();
    }
    return { ...textPage(pdf.numPages, start, count, '页', index => pages.get(index)), extraction: 'text-layer' };
  } finally {
    signal.removeEventListener('abort', cancel);
    await loading.destroy();
  }
}

async function readDocument(file, bytes, start, count, signal) {
  switch (path.extname(file).toLowerCase()) {
    case '.docx': return readWord(bytes, start, count);
    case '.pptx': return readSlides(bytes, start, count);
    case '.pdf': return readPdf(bytes, start, Math.min(count, 12), signal);
    case '.txt':
    case '.md':
    case '.csv': {
      const encoding = bytes[0] === 255 && bytes[1] === 254 ? 'utf-16le'
        : bytes[0] === 254 && bytes[1] === 255 ? 'utf-16be' : 'utf-8';
      const lines = new TextDecoder(encoding, { fatal: true }).decode(bytes).split(/\r\n?|\n/);
      return textPage(lines.length, start, count, '行', index => lines[index - 1]);
    }
    default: throw Error('请使用对应的办公文件读取工具');
  }
}

module.exports = { readDocument, makeDocx, editWord, makeSlides };
