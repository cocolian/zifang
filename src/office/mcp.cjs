'use strict';

const path = require('node:path');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
const { z } = require('zod');
const { officeName } = require('./workspace.cjs');
const { makeDocx, editWord, readDocument, makeSlides } = require('./documents.cjs');
const { makeWorkbook, editWorkbook, readWorkbook } = require('./spreadsheets.cjs');
const { validXmlText } = require('./ooxml.cjs');
const { version } = require('../../package.json');

const filename = z.string().min(1).max(240);
const readPath = z.string().min(1).max(1000);
const workbookName = z.string().min(1).max(31);
const cellValue = z.union([z.string().max(32767), z.number(), z.boolean(), z.null()]);
const documentTitle = z.string().trim().min(1).max(200);
const lockErrors = {
  ENOENT: '文件或任务目录不存在',
  ELOOP: '请选择目录中的普通文件',
  EEXIST: '已有同名文件，请使用新的输出文件名',
  EACCES: '子房没有访问该文件的权限',
  EPERM: '系统拒绝访问该文件或写入任务目录',
};

function ofType(file, extension, input = false) {
  const name = input ? file : officeName(file);
  if (path.extname(name).toLowerCase() !== extension) throw Error('请选择 ' + extension + ' 文件名');
  return name;
}

const resultText = (value, isError = false) => ({
  content: [{ type: 'text', text: JSON.stringify(value) }],
  ...(isError ? { isError: true } : {}),
});

async function connectOffice({ workspace, signal, artifact, report, allowedTools = {} }) {
  const server = new McpServer({ name: 'zifang-office', version });
  const client = new Client({ name: 'zifang-opencode', version });
  let busy = false;
  let hasSaved = false;
  let conflictingOutput;
  let reviewing = false;
  const unreadOutputs = new Set();
  const savedOutputs = new Set();
  const readMaterials = new Set();

  function add(name, description, inputSchema, execute, readOnlyHint = false) {
    const feature = name.split('_').at(-1);
    if (allowedTools[feature] === false) return;
    server.registerTool(name, {
      description, inputSchema: z.strictObject(inputSchema),
      annotations: { readOnlyHint, destructiveHint: false, openWorldHint: false },
    }, async input => {
      if (busy) return resultText({ error: '请逐个调用办公工具' }, true);
      if (reviewing && !readOnlyHint) return resultText({ error: '当前验收阶段只允许读取成品' }, true);
      busy = true;
      try {
        signal.throwIfAborted();
        return resultText(await execute(input));
      } catch (error) {
        return resultText({ error: lockErrors[error.code] ||
          (error.code ? '文件操作失败（' + error.code + '）' : error.message.slice(0, 250)) }, true);
      } finally {
        busy = false;
      }
    });
  }

  async function read(file, parse) {
    const result = await parse(await workspace.read(file));
    unreadOutputs.delete(file);
    readMaterials.add(file);
    report('已读取 ' + file);
    return { file, ...result };
  }

  async function save(file, bytes) {
    let name;
    try {
      name = await workspace.save(file, bytes);
    } catch (error) {
      if (error.code === 'EEXIST') conflictingOutput = file;
      throw error;
    }
    hasSaved = true;
    unreadOutputs.add(name);
    savedOutputs.add(name);
    artifact(name);
    return { file: name, saved: true };
  }

  add('office_list_files', '列出已授权目录内的办公文件和 nextOffset。开启子目录授权后返回相对路径，可传入 subdirectory 聚焦该子目录；truncated 表示部分目录未扫描。', {
    offset: z.number().int().min(0).optional(), subdirectory: readPath.optional(),
  }, ({ offset, subdirectory }) => workspace.list(offset, subdirectory), true);
  add('office_read_text', '读取 Word、PDF、PowerPoint 或 TXT、MD、CSV 的文本。编号从 1 开始，返回段落、页、幻灯片或行及 next。', {
    file: readPath, start: z.number().int().min(1).optional(), count: z.number().int().min(1).max(40).optional(),
  }, ({ file, start = 1, count = 16 }) => {
    const feature = { '.docx': 'word', '.pdf': 'pdf', '.pptx': 'powerpoint' }[path.extname(file).toLowerCase()];
    if (feature && allowedTools[feature] === false) throw Error('此文件类型已在工具设置中关闭');
    return read(file, bytes => readDocument(file, bytes, start, count, signal));
  }, true);
  add('office_create_word', '生成新的 Word 文件。正文支持以 ## 标记小标题、以短横线标记列表，及带表头分隔行的 Markdown 表格。表格可在 Word 中逐格编辑。', {
    file: filename, title: documentTitle, body: z.string().min(1).max(500000),
  }, ({ file, title, body }) => save(ofType(file, '.docx'), makeDocx({ title, body })));
  add('office_edit_word', '精确替换现有 Word 正文的文字，保留其他内容与格式，并另存为新文件。可用段落编号消歧。', {
    source: readPath, file: filename,
    replacements: z.array(z.strictObject({
      paragraph: z.number().int().min(1).optional(), find: z.string().min(1).max(2000), replace: z.string().max(4000),
    })).min(1).max(30),
  }, async ({ source, file, replacements }) =>
    save(ofType(file, '.docx'), editWord(await workspace.read(ofType(source, '.docx', true)), replacements)));
  add('office_read_excel', '按工作表和 A1 范围读取 Excel 单元格、公式及缓存状态，同时列出工作表。calculationPending 表示写入后还需重新计算。', {
    file: readPath, sheet: workbookName.optional(), range: z.string().max(30).optional(),
  }, ({ file, sheet, range = 'A1:L24' }) => read(ofType(file, '.xlsx', true), bytes => readWorkbook(bytes, sheet, range)), true);
  add('office_create_excel', '用按行排列的文本、数字、布尔值或空值创建新 Excel，可指定多个工作表。', {
    file: filename, sheets: z.array(z.strictObject({
      name: workbookName, rows: z.array(z.array(cellValue).max(80)).max(600),
    })).min(1).max(12),
  }, ({ file, sheets }) => {
    const size = sheets.flatMap(sheet => sheet.rows).reduce((count, row) => count + row.length, 0);
    if (size > 6000) throw Error('一次最多写入 6000 个单元格');
    return save(ofType(file, '.xlsx'), makeWorkbook(sheets));
  });
  add('office_edit_excel', '按地址改动现有 Excel 的普通单元格，保留原公式和样式并另存副本。改动后公式值待重算，打开 Excel 后按工作簿设置重新计算。', {
    source: readPath, file: filename, sheet: workbookName,
    edits: z.array(z.strictObject({ cell: z.string().max(10), value: cellValue })).min(1).max(120),
  }, async ({ source, file, sheet, edits }) =>
    save(ofType(file, '.xlsx'), editWorkbook(await workspace.read(ofType(source, '.xlsx', true)), sheet, edits)));
  add('office_create_powerpoint', '生成一份宽屏 PowerPoint，逐页指定标题和要点。', {
    file: filename, title: documentTitle,
    slides: z.array(z.strictObject({
      title: z.string().trim().min(1).max(100), points: z.array(z.string().trim().min(1).max(240)).min(1).max(8),
    })).min(1).max(30),
  }, async ({ file, title, slides }) => {
    if (![title, ...slides.flatMap(slide => [slide.title, ...slide.points])].every(validXmlText)) {
      throw Error('幻灯片文本包含无效字符');
    }
    return save(ofType(file, '.pptx'), await makeSlides(title, slides));
  });

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const close = () => Promise.allSettled([client.close(), server.close()]);
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const { tools } = await client.listTools(undefined, { signal });
    return {
      close,
      beginReview() { reviewing = true; },
      unreviewedFiles() { return [...unreadOutputs]; },
      budgetFallback() {
        const reads = [...readMaterials];
        const names = reads.slice(0, 12).join('、') + (reads.length > 12 ? ' 等 ' + reads.length + ' 份' : '');
        return [
          '本轮已达到模型请求上限，未能生成阶段总结。以下是本机确认的执行记录：',
          reads.length ? '成功读取过：' + names + '（不代表全文已核对）。' : '本轮没有成功读取材料。',
          savedOutputs.size ? '已保存成品：' + [...savedOutputs].join('、') + '。' : '本轮未保存成品。',
          unreadOutputs.size ? '尚未复读：' + [...unreadOutputs].join('、') + '。' : '',
          '可指定剩余材料或交付项后继续；这不是已完成的任务结果。',
        ].filter(Boolean).join('\n\n');
      },
      recovery() {
        if (hasSaved || !conflictingOutput) return null;
        return {
          prompt: '办公工具确认本轮尚未成功保存文件，已有同名文件 ' + JSON.stringify(conflictingOutput) +
            '。核对原任务和工具结果。如果原任务允许另存副本，请换一个新文件名保存，再按实际工具结果报告。需要保留指定文件名时，说明冲突和未完成事项。',
          error: '已有同名文件，本次未保存成品：' + conflictingOutput,
        };
      },
      tools: tools.map(definition => ({
        name: definition.name,
        description: definition.description,
        input: definition.inputSchema,
        options: { codemode: false },
        async execute(args) {
          const result = await client.callTool({ name: definition.name, arguments: args }, undefined, { signal });
          return { content: result.content.filter(part => part.type === 'text').map(part => part.text).join('\n') };
        },
      })),
    };
  } catch (error) {
    await close();
    throw error;
  }
}

module.exports = { connectOffice };
