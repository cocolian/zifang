const test = require("node:test"), assert=require("node:assert/strict");
const {makeDocx}=require("../src/docx.cjs");
const {unzipSync,strFromU8}=require("fflate");
test("Word export escapes untrusted XML and strips invalid code points",()=>{
  const result=makeDocx({title:"中文💡 <计划>",body:"## 目标\nA&B <w:altChunk/>\u0000\uD800\n- 记录"});
  const chunks=[];
  for(let offset=0;result.readUInt32LE(offset)===0x04034b50;){
    const size=result.readUInt32LE(offset+18), start=offset+30+result.readUInt16LE(offset+26)+result.readUInt16LE(offset+28);
    chunks.push(result.toString('utf8',start,start+size));
    offset=start+size;
  }
  const decoded=chunks.join('');
  assert.equal(result.readUInt32LE(0),0x04034b50);
  assert.equal(result.readUInt32LE(result.length-22),0x06054b50);
  assert.match(decoded, /<w:document xmlns:w=/);
  assert.match(decoded, /<w:styles xmlns:w=/);
  assert.match(decoded,/中文💡 &lt;计划&gt;/);
  assert.match(decoded,/A&amp;B &lt;w:altChunk\/&gt;/);
  assert.match(decoded,/w:val="Heading1"/);
  assert.match(decoded,/• 记录/);
  assert.doesNotMatch(decoded,/<w:altChunk|�|TargetMode="External"/);
});
test("rejects empty and oversized exports",()=>{
  assert.throws(()=>makeDocx({body:"  "}), /没有可导出/);
  assert.throws(()=>makeDocx({body:"a".repeat(500001)}), /超出/);
});

test("turns a Markdown table into editable Word cells and preserves literal fenced examples",()=>{
  const body = [
    '## 行动项',
    '| 事项 | 出处 |',
    '| --- | :---: |',
    '| A\\|B & C | [M2-2] |',
    '| <w:altChunk/> | [M3-1] |',
    '',
    '~~~md',
    '| 例子 | 文本 |',
    '| --- | --- |',
    '~~~',
  ].join('\n');
  const doc = makeDocx({title:'会议纪要',body});
  const xml = strFromU8(unzipSync(doc)['word/document.xml']);
  assert.equal((xml.match(/<w:tbl>/g)||[]).length,1);
  assert.equal((xml.match(/<w:tr>/g)||[]).length,3);
  assert.equal((xml.match(/<w:tc>/g)||[]).length,6);
  assert.match(xml,/<w:tblHeader\/>/);
  assert.match(xml,/w:val="center"/);
  assert.match(xml,/A\|B &amp; C/);
  assert.match(xml,/&lt;w:altChunk\/&gt;/);
  assert.match(xml,/\| 例子 \| 文本 \|/);
});
