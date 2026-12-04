'use strict';

const { strToU8 } = require('fflate');
const { unpack, xml, saveXml, children, first, descendants, element, relationships, relationId, relatedPart,
  zip, escapeXml, validXmlText, xmlDeclaration, packageRelations, officeRelations } = require('./ooxml.cjs');

const workbookPart = 'xl/workbook.xml';
const workbookLinks = 'xl/_rels/workbook.xml.rels';
const sheetNamespace = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';

function cellAddress(value) {
  const match = /^([A-Z]{1,3})([1-9]\d{0,6})$/.exec(String(value).toUpperCase());
  if (!match) throw Error('请输入有效的 Excel 单元格地址');
  const column = [...match[1]].reduce((current, char) => current * 26 + char.charCodeAt(0) - 64, 0);
  const row = Number(match[2]);
  if (column > 16384 || row > 1048576) throw Error('Excel 单元格地址超出范围');
  return { row, column, label: match[0] };
}

function columnName(index) {
  let result = '';
  for (let n = index; n > 0; n = Math.floor((n - 1) / 26)) {
    result = String.fromCharCode(65 + (n - 1) % 26) + result;
  }
  return result;
}

function readRange(range) {
  const parts = range.split(':');
  if (parts.length > 2) throw Error('范围请输入 A1 或 A1:D20 的形式');
  const start = cellAddress(parts[0]);
  const end = cellAddress(parts[1] || parts[0]);
  if (end.row < start.row || end.column < start.column ||
      (end.row - start.row + 1) * (end.column - start.column + 1) > 500) {
    throw Error('每次最多读取 500 个单元格，请缩小范围');
  }
  return { start, end };
}

function openWorkbook(bytes, edit) {
  const entries = unpack(bytes, name => edit || [workbookPart, workbookLinks, 'xl/sharedStrings.xml'].includes(name) ||
    /^xl\/worksheets\/[^/]+\.xml$/.test(name));
  const workbook = xml(entries, workbookPart);
  const links = relationships(entries, workbookPart);
  const sheets = children(first(workbook, 'sheets'), 'sheet').map(sheet => ({
    name: sheet.getAttribute('name'),
    target: links.get(relationId(sheet)),
    hidden: ['hidden', 'veryHidden'].includes(sheet.getAttribute('state')),
  }));
  return { entries, workbook, sheets };
}

function openSheet(book, name) {
  const details = name === undefined ? book.sheets.find(sheet => !sheet.hidden) || book.sheets[0] :
    book.sheets.find(sheet => sheet.name === name);
  if (!details) throw Error('找不到指定工作表，使用读取工具核对工作表名称');
  const part = relatedPart(workbookPart, details.target);
  const sheet = xml(book.entries, part);
  const data = first(sheet, 'sheetData');
  if (!data) throw Error('该部件不是可读写的工作表');
  return { part, sheet, data, name: details.name };
}

function richText(node) {
  return node ? descendants(node, 't').filter(text => text.parentNode.localName !== 'rPh')
    .map(text => text.textContent).join('') : '';
}

function readCell(node, strings) {
  const kind = node.getAttribute('t');
  const raw = first(node, 'v')?.textContent;
  if (kind === 'inlineStr') return richText(first(node, 'is'));
  if (raw === undefined) return null;
  if (kind === 's') return strings[Number(raw)] ?? '';
  if (kind === 'b') return raw === '1';
  if ((!kind || kind === 'n') && Number.isFinite(Number(raw)) && raw.trim()) return Number(raw);
  return raw;
}

function readWorkbook(bytes, name, range) {
  const book = openWorkbook(bytes, false);
  const { data, name: sheet } = openSheet(book, name);
  const calc = first(book.workbook, 'calcPr');
  const calculationPending = ['0', 'false'].includes(calc?.getAttribute('calcCompleted'));
  const { start, end } = readRange(range);
  const stringPart = 'xl/sharedStrings.xml';
  const strings = Object.hasOwn(book.entries, stringPart)
    ? children(xml(book.entries, stringPart), 'si').map(richText) : [];
  const cells = [];
  let size = 0;
  for (const row of children(data, 'row')) {
    const number = Number(row.getAttribute('r'));
    if (number && (number < start.row || number > end.row)) continue;
    for (const cell of children(row, 'c')) {
      if (!cell.hasAttribute('r')) continue;
      const address = cellAddress(cell.getAttribute('r'));
      if (address.row < start.row || address.row > end.row || address.column < start.column ||
          address.column > end.column) continue;
      const formula = first(cell, 'f');
      const raw = formula && calculationPending ? null : readCell(cell, strings);
      const value = typeof raw === 'string' ? raw.slice(0, 600) : raw;
      if (value === null && !formula) continue;
      const item = { cell: address.label, value, ...(raw !== value ? { truncated: true } : {}),
        ...(formula ? { formula: formula.textContent ? '=' + formula.textContent : null, cached: raw !== null } : {}) };
      size += JSON.stringify(item).length;
      if (size > 28000) throw Error('范围内文本太长，请分次读取更小的区域');
      cells.push(item);
    }
  }
  return { sheet, range, sheets: book.sheets.map(({ name, hidden }) => ({ name, hidden })), cells,
    ...(calculationPending ? { calculationPending: true } : {}) };
}

function setCellValue(cell, value) {
  for (const tag of ['v', 'is']) {
    const old = first(cell, tag);
    if (old) cell.removeChild(old);
  }
  cell.removeAttribute('t');
  if (value === null) return;
  let node;
  if (typeof value === 'string') {
    if (!validXmlText(value)) throw Error('单元格文本包含无效字符');
    cell.setAttribute('t', 'inlineStr');
    node = element(cell, 'is');
    const text = element(node, 't', value);
    text.setAttributeNS('http://www.w3.org/XML/1998/namespace', 'xml:space', 'preserve');
    node.appendChild(text);
  } else {
    if (typeof value === 'boolean') cell.setAttribute('t', 'b');
    else cell.setAttribute('t', 'n');
    node = element(cell, 'v', typeof value === 'boolean' ? (value ? '1' : '0') : String(value));
  }
  cell.insertBefore(node, first(cell, 'extLst') || null);
}

function findOrInsertCell(data, address) {
  const rows = children(data, 'row');
  let row = rows.find(entry => Number(entry.getAttribute('r')) === address.row);
  if (!row) {
    row = element(data, 'row');
    row.setAttribute('r', address.row);
    data.insertBefore(row, rows.find(entry => Number(entry.getAttribute('r')) > address.row) || null);
  }
  const cells = children(row, 'c');
  const existing = cells.find(cell => cell.getAttribute('r').toUpperCase() === address.label);
  if (existing) return existing;
  const cell = element(row, 'c');
  cell.setAttribute('r', address.label);
  row.insertBefore(cell, cells.find(entry => entry.hasAttribute('r') &&
    cellAddress(entry.getAttribute('r')).column > address.column) || first(row, 'extLst') || null);
  return cell;
}

function invalidateFormulaValues(data) {
  let changed = false;
  for (const cell of descendants(data, 'c')) {
    if (!first(cell, 'f')) continue;
    const value = first(cell, 'v');
    if (!value) continue;
    cell.removeChild(value);
    changed = true;
  }
  return changed;
}

function editWorkbook(bytes, sheetName, edits) {
  const book = openWorkbook(bytes, true);
  const { part, sheet, data } = openSheet(book, sheetName);
  const seen = new Set();
  for (const { cell: label, value } of edits) {
    const address = cellAddress(label);
    if (seen.has(address.label)) throw Error('同一单元格请只提交一次修改');
    seen.add(address.label);
    const cell = findOrInsertCell(data, address);
    if (first(cell, 'f')) throw Error('该单元格含公式，请改动它引用的输入值');
    setCellValue(cell, value);
  }
  const dimension = first(sheet, 'dimension');
  if (dimension) {
    // Excel derives the used range from sheetData when the optional dimension is absent.
    sheet.removeChild(dimension);
  }
  const workbook = book.workbook;
  const nextAfterCalc = new Set(['oleSize', 'customWorkbookViews', 'pivotCaches', 'smartTagPr',
    'smartTagTypes', 'webPublishing', 'fileRecoveryPr', 'webPublishObjects', 'extLst']);
  let calc = first(workbook, 'calcPr');
  if (!calc) {
    calc = element(workbook, 'calcPr');
    workbook.insertBefore(calc, children(workbook).find(node => nextAfterCalc.has(node.localName)) || null);
  }
  calc.setAttribute('fullCalcOnLoad', '1');
  calc.setAttribute('calcCompleted', '0');
  // A workbook may reference an edited input from a formula on another sheet.
  invalidateFormulaValues(data);
  for (const other of book.sheets) {
    if (!other.target) continue;
    const otherPart = relatedPart(workbookPart, other.target);
    if (otherPart === part || !Object.hasOwn(book.entries, otherPart)) continue;
    const doc = xml(book.entries, otherPart);
    const otherData = first(doc, 'sheetData');
    if (otherData && invalidateFormulaValues(otherData)) saveXml(book.entries, otherPart, doc);
  }
  saveXml(book.entries, workbookPart, workbook);
  saveXml(book.entries, part, sheet);
  return zip(book.entries);
}

function makeWorkbook(sheets) {
  const names = new Set();
  const entries = {};
  const sheetTypes = [];
  const sheetList = [];
  const links = [];
  for (const [index, { name, rows }] of sheets.entries()) {
    if (!name.trim() || /[\\/:?*\[\]]|^'|'$/.test(name) || !validXmlText(name) || names.has(name.toLowerCase())) {
      throw Error('Excel 工作表名称无效或重复');
    }
    names.add(name.toLowerCase());
    const id = index + 1;
    const part = 'xl/worksheets/sheet' + id + '.xml';
    sheetTypes.push('<Override PartName="/' + part + '" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>');
    sheetList.push('<sheet name="' + escapeXml(name) + '" sheetId="' + id + '" r:id="rId' + id + '"/>');
    links.push('<Relationship Id="rId' + id + '" Type="' + officeRelations + '/worksheet" Target="worksheets/sheet' + id + '.xml"/>');
    entries[part] = strToU8('<worksheet xmlns="' + sheetNamespace + '"><sheetData/></worksheet>');
    const worksheet = xml(entries, part);
    const data = first(worksheet, 'sheetData');
    for (const [r, cells] of rows.entries()) {
      const row = element(data, 'row');
      row.setAttribute('r', r + 1);
      for (const [c, value] of cells.entries()) {
        if (value === null) continue;
        const cell = element(row, 'c');
        cell.setAttribute('r', columnName(c + 1) + (r + 1));
        setCellValue(cell, value);
        row.appendChild(cell);
      }
      data.appendChild(row);
    }
    saveXml(entries, part, worksheet);
  }
  entries['[Content_Types].xml'] = strToU8(xmlDeclaration +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    sheetTypes.join('') + '</Types>');
  entries['_rels/.rels'] = strToU8(xmlDeclaration + '<Relationships xmlns="' + packageRelations +
    '"><Relationship Id="rId1" Type="' + officeRelations + '/officeDocument" Target="xl/workbook.xml"/></Relationships>');
  entries[workbookPart] = strToU8(xmlDeclaration + '<workbook xmlns="' + sheetNamespace + '" xmlns:r="' +
    officeRelations + '"><sheets>' + sheetList.join('') + '</sheets></workbook>');
  entries[workbookLinks] = strToU8(xmlDeclaration + '<Relationships xmlns="' + packageRelations + '">' +
    links.join('') + '</Relationships>');
  return zip(entries);
}

module.exports = { readWorkbook, editWorkbook, makeWorkbook };
