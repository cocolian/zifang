"use strict";

// Minimal ECMA-376 Word package. Only plain text is accepted; no external
// relationships, macros, HTML or executable fields are ever generated.
const xml = (s) => Array.from(String(s ?? "")).filter(c => {
  const n=c.codePointAt(0);
  return n === 9 || n === 10 || n === 13 || (n >= 32 && n <= 0xd7ff) ||
    (n >= 0xe000 && n <= 0xfffd) || (n >= 0x10000 && n <= 0x10ffff);
}).join("").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&apos;"}[c]));
const declaration = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const w = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const rel = "http://schemas.openxmlformats.org/package/2006/relationships";
const office = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const table = Uint32Array.from({length:256},(_,n)=>{
  for(let i=0;i<8;i++) n=(n>>>1)^((n&1)?0xedb88320:0);
  return n>>>0;
});
const crc32 = (bytes) => {
  let v=0xffffffff;
  for(const b of bytes) v=(v>>>8)^table[(v^b)&255];
  return (v^0xffffffff)>>>0;
};
function zip(files) {
  const local=[], central=[];
  let offset=0;
  for(const [name,value] of Object.entries(files)){
    const filename=Buffer.from(name), data=Buffer.from(declaration+value), crc=crc32(data);
    const a=Buffer.alloc(30), b=Buffer.alloc(46);
    a.writeUInt32LE(0x04034b50,0); a.writeUInt16LE(20,4); a.writeUInt16LE(33,12);
    a.writeUInt32LE(crc,14); a.writeUInt32LE(data.length,18); a.writeUInt32LE(data.length,22);
    a.writeUInt16LE(filename.length,26);
    b.writeUInt32LE(0x02014b50,0); b.writeUInt16LE(20,4); b.writeUInt16LE(20,6);
    b.writeUInt16LE(33,14); b.writeUInt32LE(crc,16); b.writeUInt32LE(data.length,20);
    b.writeUInt32LE(data.length,24); b.writeUInt16LE(filename.length,28); b.writeUInt32LE(offset,42);
    local.push(a,filename,data); central.push(b,filename);
    offset+=a.length+filename.length+data.length;
  }
  const directory=Buffer.concat(central), end=Buffer.alloc(22), count=Object.keys(files).length;
  end.writeUInt32LE(0x06054b50,0); end.writeUInt16LE(count,8); end.writeUInt16LE(count,10);
  end.writeUInt32LE(directory.length,12); end.writeUInt32LE(offset,16);
  return Buffer.concat([...local,directory,end]);
}
function paragraph(text, style){
  return '<w:p>'+(style?'<w:pPr><w:pStyle w:val="'+style+'"/></w:pPr>':'')+
    '<w:r><w:t xml:space="preserve">'+xml(text)+'</w:t></w:r></w:p>';
}
const pageWidth = 11906;
const pageMargin = 1440;
const contentWidth = pageWidth - 2 * pageMargin;

function tableCells(line) {
  if (!line?.includes('|')) return null;
  const value = line.trim();
  const fields = [];
  let cell = '';
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (char === '\\' && (value[i + 1] === '|' || value[i + 1] === '\\')) {
      cell += value[++i];
    } else if (char === '|') {
      fields.push(cell.trim());
      cell = '';
    } else {
      cell += char;
    }
  }
  if (!fields.length) return null;
  fields.push(cell.trim());
  if (value.startsWith('|')) fields.shift();
  if (value.endsWith('|') && !fields.at(-1)) fields.pop();
  return fields;
}

function columnWidths(rows) {
  const weights = rows[0].map(() => 8);
  for (const row of rows) {
    for (const [column, value] of row.entries()) {
      const wideCharacters = value.match(/[^\x00-\xff]/g)?.length ?? 0;
      weights[column] = Math.max(weights[column], Math.min(42, value.length + wideCharacters));
    }
  }
  const sum = weights.reduce((total, weight) => total + weight, 0);
  const widths = weights.map(weight => Math.floor(contentWidth * weight / sum));
  widths[widths.length - 1] += contentWidth - widths.reduce((total, width) => total + width, 0);
  return widths;
}

function wordTable(rows, separator) {
  const widths = columnWidths(rows);
  const alignments = separator.map(marker => marker.endsWith(':') ? (marker.startsWith(':') ? 'center' : 'right') : 'left');
  const borders = ['top', 'left', 'bottom', 'right', 'insideH', 'insideV']
    .map(side => '<w:' + side + ' w:val="single" w:sz="5" w:color="D9D9D9"/>').join('');
  const margins = ['top', 'left', 'bottom', 'right']
    .map(side => '<w:' + side + ' w:w="90" w:type="dxa"/>').join('');
  const grid = widths.map(width => '<w:gridCol w:w="' + width + '"/>').join('');
  const content = rows.map((row, rowIndex) => {
    const header = rowIndex === 0;
    const cells = row.map((text, column) =>
      '<w:tc><w:tcPr><w:tcW w:w="' + widths[column] + '" w:type="dxa"/>' +
      (header ? '<w:shd w:val="clear" w:color="auto" w:fill="E9EEF3"/>' : '') +
      '<w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:spacing w:after="0" w:line="276" w:lineRule="auto"/>' +
      '<w:jc w:val="' + alignments[column] + '"/></w:pPr><w:r><w:rPr>' +
      (header ? '<w:b/><w:bCs/>' : '') + '<w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr>' +
      '<w:t xml:space="preserve">' + xml(text) + '</w:t></w:r></w:p></w:tc>').join('');
    return '<w:tr><w:trPr><w:cantSplit/>' + (header ? '<w:tblHeader/>' : '') +
      '</w:trPr>' + cells + '</w:tr>';
  }).join('');
  return '<w:tbl><w:tblPr><w:tblW w:w="' + contentWidth + '" w:type="dxa"/><w:tblBorders>' + borders +
    '</w:tblBorders><w:tblLayout w:type="fixed"/><w:tblCellMar>' + margins + '</w:tblCellMar></w:tblPr>' +
    '<w:tblGrid>' + grid + '</w:tblGrid>' + content + '</w:tbl>';
}

function bodyXml(body) {
  const lines = body.replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  let fence;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const delimiter = line.match(/^ {0,3}(\x60{3,}|~{3,})(.*)$/);
    if (fence || delimiter) {
      if (!fence) fence = delimiter[1];
      else if (delimiter && delimiter[1][0] === fence[0] && delimiter[1].length >= fence.length && !delimiter[2].trim()) {
        fence = undefined;
      }
      blocks.push(paragraph(line));
      continue;
    }
    const separator = lines[index + 1] && /^[\s|:-]+$/.test(lines[index + 1]) ? tableCells(lines[index + 1]) : null;
    const header = separator && tableCells(line);
    if (header?.length && header.length <= 63 && header.length === separator.length &&
        separator.every(cell => /^:?-{3,}:?$/.test(cell))) {
      const rows = [header];
      index++;
      while (index + 1 < lines.length) {
        const row = tableCells(lines[index + 1]);
        if (!row || row.length !== header.length) break;
        rows.push(row);
        index++;
      }
      blocks.push(wordTable(rows, separator));
      continue;
    }
    const heading = line.match(/^\s*(#{1,6})\s+(.+)$/);
    blocks.push(heading ? paragraph(heading[2], heading[1].length < 3 ? 'Heading1' : 'Heading2') :
      paragraph(line.replace(/^\s*[-*+]\s+/, '• ')));
  }
  return blocks.join('');
}

function makeDocx({title="",body=""}={}){
  if(typeof title!=="string"||typeof body!=="string") throw new TypeError("title and body must be text");
  if(title.length>250||body.length>500_000) throw new RangeError("文本超出当前导出范围");
  if(!body.trim()) throw new TypeError("没有可导出的正文");
  const h=(id,name,size,level)=>'<w:style w:type="paragraph" w:styleId="'+id+'"><w:name w:val="'+name+'"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:keepLines/><w:spacing w:before="240" w:after="100"/>'+(level===null?'':'<w:outlineLvl w:val="'+level+'"/>')+'</w:pPr><w:rPr><w:b/><w:sz w:val="'+size+'"/></w:rPr></w:style>';
  return zip({
    "[Content_Types].xml":'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>',
    "_rels/.rels":'<Relationships xmlns="'+rel+'"><Relationship Id="rId1" Type="'+office+'/officeDocument" Target="word/document.xml"/></Relationships>',
    "word/_rels/document.xml.rels":'<Relationships xmlns="'+rel+'"><Relationship Id="rId1" Type="'+office+'/styles" Target="styles.xml"/></Relationships>',
    "word/styles.xml":'<w:styles xmlns:w="'+w+'"><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/><w:pPr><w:spacing w:after="125" w:line="340" w:lineRule="auto"/></w:pPr><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:eastAsia="PingFang SC"/><w:sz w:val="24"/><w:lang w:val="en-US" w:eastAsia="zh-CN"/></w:rPr></w:style>'+h("Title","Title",40,null)+h("Heading1","heading 1",30,0)+h("Heading2","heading 2",26,1)+'</w:styles>',
    "word/document.xml":'<w:document xmlns:w="'+w+'"><w:body>'+(title.trim()?paragraph(title.trim(),"Title"):"")+bodyXml(body)+'<w:sectPr><w:pgSz w:w="'+pageWidth+'" w:h="16838"/><w:pgMar w:top="1440" w:right="'+pageMargin+'" w:bottom="1440" w:left="'+pageMargin+'" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:body></w:document>',
  });
}
module.exports={makeDocx};
