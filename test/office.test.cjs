'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { unzipSync, strFromU8 } = require('fflate');
const { Runtime } = require('../src/runtime.cjs');
const { connectOffice } = require('../src/office/mcp.cjs');
const { prepareOfficePlan } = require('../src/office-plan.cjs');
const { openWorkspace } = require('../src/office/workspace.cjs');
const { makeDocx, readDocument } = require('../src/office/documents.cjs');
const { readWorkbook, editWorkbook, makeWorkbook } = require('../src/office/spreadsheets.cjs');
const { xml, saveXml, first, descendants, element, zip } = require('../src/office/ooxml.cjs');

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zifang-test-office-')));
  const directory = path.join(root, 'materials');
  fs.mkdirSync(directory);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, directory };
}

function samplePdf() {
  const body = 'BT /F1 12 Tf 50 80 Td (Budget approved) Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Length ' + body.length + ' >>\nstream\n' + body + '\nendstream',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = pdf.length;
    pdf += (index + 1) + ' 0 obj\n' + object + '\nendobj\n';
    return String(offset).padStart(10, '0') + ' 00000 n \n';
  });
  const start = pdf.length;
  pdf += 'xref\n0 6\n0000000000 65535 f \n' + offsets.join('') +
    'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n' + start + '\n%%EOF\n';
  return Buffer.from(pdf);
}

test('built-in office MCP reads and writes actual files inside the selected folder', { timeout: 15000 }, async t => {
  const { root, directory } = fixture(t);
  const signal = new AbortController().signal;
  const workspace = await openWorkspace(directory, signal);
  const target = path.join(root, 'external.txt');
  fs.writeFileSync(target, 'off-scope text');
  fs.symlinkSync(target, path.join(directory, 'outside.txt'));
  fs.writeFileSync(path.join(directory, 'report.pdf'), samplePdf());
  const fixturePath = path.join(__dirname, '../benchmarks/office-replay/ab/cases/excel/budget.xlsx');
  const workbook = fs.readFileSync(fixturePath);
  fs.writeFileSync(path.join(directory, '原始预算.xlsx'), workbook);
  const artifacts = [];
  const mcp = await connectOffice({ workspace, signal, artifact: name => artifacts.push(name), report: () => {} });
  t.after(mcp.close);
  const call = async (name, input) =>
    JSON.parse((await mcp.tools.find(tool => tool.name === 'office_' + name).execute(input)).content);

  const files = await call('list_files', {});
  assert.equal(files.total, 2);
  assert.ok(!files.files.includes('outside.txt'));
  assert.match((await call('read_text', { file: '../external.txt' })).error, /目录内/);
  assert.ok((await call('read_text', { file: 'outside.txt' })).error);
  assert.equal((await call('read_text', { file: 'report.pdf' })).items[0].text, 'Budget approved');

  assert.equal((await call('create_word', { file: '纪要.docx', title: '会议纪要', body: '项目延期到下周。' })).saved, true);
  assert.equal((await call('edit_word', { source: '纪要.docx', file: '纪要修订.docx',
    replacements: [{ paragraph: 2, find: '下周', replace: '下月' }] })).saved, true);
  assert.equal((await call('read_text', { file: '纪要修订.docx', start: 2 })).items[0].text, '项目延期到下月。');
  assert.equal((await call('read_text', { file: '纪要.docx', start: 2 })).items[0].text, '项目延期到下周。');
  assert.match((await call('create_word', { file: '纪要.docx', title: '其他', body: '不能覆盖' })).error, /同名/);

  assert.equal((await call('edit_excel', { source: '原始预算.xlsx', file: '更新预算.xlsx',
    sheet: '采购预算', edits: [{ cell: 'C7', value: 8 }, { cell: 'D7', value: 399.5 }] })).saved, true);
  const before = unzipSync(workbook);
  const updated = fs.readFileSync(path.join(directory, '更新预算.xlsx'));
  const after = unzipSync(updated);
  for (const [part, content] of Object.entries(before)) {
    if (part !== 'xl/workbook.xml' && part !== 'xl/worksheets/sheet1.xml') assert.deepEqual(after[part], content, part);
  }
  assert.match(strFromU8(after['xl/workbook.xml']), /fullCalcOnLoad="1"/);
  const result = readWorkbook(updated, '采购预算', 'C7:E7');
  assert.deepEqual(result.cells.slice(0, 2), [{ cell: 'C7', value: 8 }, { cell: 'D7', value: 399.5 }]);
  assert.equal(result.calculationPending, true);
  assert.deepEqual(result.cells[2], { cell: 'E7', value: null, formula: '=ROUND(C7*D7,2)', cached: false });
  assert.equal((await call('create_excel', { file: '台账.xlsx',
    sheets: [{ name: '项目', rows: [['编码', '金额'], ['003', 128.5], ['=文本', true]] }] })).saved, true);
  const created = await call('read_excel', { file: '台账.xlsx', sheet: '项目', range: 'A2:B3' });
  assert.deepEqual(created.cells.map(cell => cell.value), ['003', 128.5, '=文本', true]);

  assert.equal((await call('create_powerpoint', { file: '汇报.pptx', title: '季度汇报',
    slides: [{ title: '预算', points: ['已通过审批'] }] })).saved, true);
  assert.match((await call('read_text', { file: '汇报.pptx' })).items[0].text, /预算\n已通过审批/);
  assert.deepEqual(artifacts, ['纪要.docx', '纪要修订.docx', '更新预算.xlsx', '台账.xlsx', '汇报.pptx']);
});

test('OpenCode keeps office context and recovers a conflicting save with the consent-scoped MCP', { timeout: 20000 }, async t => {
  const { root, directory } = fixture(t);
  fs.mkdirSync(path.join(directory, '原材料'));
  fs.writeFileSync(path.join(directory, '原材料', '原始记录.docx'), makeDocx({
    title: '采购会议', body: '会期改为周四，负责人周晴。源材料测试。',
  }));
  const reservedName = '会议纪要.docx';
  const existing = makeDocx({ title: '已经存在', body: '这是原来的文件。' });
  fs.writeFileSync(path.join(directory, reservedName), existing);
  const deliverable = { title: '会议纪要', body: '会期周四。出处：原始记录.docx 第 2 段。' };
  const actions = [
    ['skill', { id: 'word' }],
    ['office_read_text', { file: '原材料/原始记录.docx' }],
    ['office_create_word', { file: reservedName, ...deliverable }],
    null,
    ['office_create_word', { file: '会议纪要副本.docx', ...deliverable }],
  ];
  const history = Array.from({ length: 4 }, (_, i) => [
    { role: 'user', content: '第 ' + (i + 1) + ' 轮历史要求' },
    { role: 'assistant', content: '确认第 ' + (i + 1) + ' 轮' },
  ]).flat();
  let requests = 0;
  const runtime = new Runtime({
    file: path.join(root, 'state.json'),
    async fetcher(url, options) {
      assert.equal(url, 'https://model.example/chat/completions');
      assert.equal(options.redirect, 'error');
      assert.equal(options.headers.authorization, 'Bearer fake-key');
      const body = JSON.parse(options.body);
      assert.equal(body.model, 'office-fixture');
      assert.ok(body.tools.some(tool => tool.function.name === 'skill'));
      assert.ok(body.tools.every(tool => /^(skill|office_[a-z_]+)$/.test(tool.function.name)));
      assert.doesNotMatch(JSON.stringify(body), /external_directory|exec_command/);
      assert.doesNotMatch(options.body, /超长历史应被略过/);
      assert.deepEqual(body.messages.slice(1, 1 + history.length), history);
      if (requests === 0) assert.equal(body.messages.at(-1).content, '生成带出处的 Word 纪要');
      if (requests === 1) assert.match(body.messages.at(-1).content, /用 office_read_text 查原文/);
      if (requests === 2) assert.match(body.messages.at(-1).content, /源材料测试/);
      if (requests === 3) assert.match(body.messages.at(-1).content, /已有同名文件/);
      if (requests === 4) assert.match(body.messages.at(-1).content, /本轮尚未成功保存文件/);
      const next = actions[requests++];
      const delta = next ? { role: 'assistant', tool_calls: [{ index: 0, id: 'tool-' + requests, type: 'function',
        function: { name: next[0], arguments: JSON.stringify(next[1]) } }] } : { role: 'assistant', content: '已交付。' };
      const event = (delta, finish_reason) => 'data: ' + JSON.stringify({
        id: 'model-' + requests, object: 'chat.completion.chunk', model: body.model, created: 1,
        choices: [{ index: 0, delta, finish_reason }],
      }) + '\n\n';
      return new Response(event(delta, null) + event({}, next ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  runtime.saveSettings({ baseUrl: 'https://model.example', model: 'office-fixture', apiKey: 'fake-key' });
  const { id } = runtime.createSession({ mode: 'task' }).sessions[0];
  const input = { sessionId: id, text: '生成带出处的 Word 纪要', includeSubdirectories: true };
  runtime.setWorkspace(id, directory);
  runtime.session(id).messages.push(
    { id: 'old-u', role: 'user', text: '超长历史应被略过' + '字'.repeat(33000) },
    { id: 'old-a', role: 'assistant', text: '不能留下孤立的这条答复' },
    ...history.map(({ role, content }, index) => ({ id: 'history-' + index, role, text: content })),
  );
  assert.throws(() => runtime.sendMessage(input), /安全门禁/);
  assert.throws(() => runtime.startTask(input), /授权已失效/);
  runtime.startTask(input, runtime.prepareTask(input));
  await runtime.runs.get(id).done;
  const session = runtime.session(id);
  assert.equal(session.status, 'completed', JSON.stringify(session.events));
  assert.deepEqual(session.artifacts.map(item => item.name), ['会议纪要副本.docx']);
  assert.equal(requests, 6);
  assert.deepEqual(fs.readFileSync(path.join(directory, reservedName)), existing);
  const output = await readDocument('会议纪要副本.docx', fs.readFileSync(path.join(directory, '会议纪要副本.docx')),
    1, 3, new AbortController().signal);
  assert.match(output.items[1].text, /原始记录.docx 第 2 段/);
  assert.doesNotMatch(fs.readFileSync(runtime.file, 'utf8'), /源材料测试|fake-key/);
});

function streamReply(model, delta, end = 'stop') {
  const frame = (data, finish_reason) => 'data: ' + JSON.stringify({
    id: 'office-plan-fixture', object: 'chat.completion.chunk', model, created: 1,
    choices: [{ index: 0, delta: data, finish_reason }],
  }) + '\n\n';
  return new Response(frame(delta, null) + frame({}, end) + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } });
}

test('the configured DeepSeek model plans without tools, and OpenCode reopens each saved office deliverable',
  { timeout: 30000 }, async t => {
    const { root, directory } = fixture(t);
    const budget = fs.readFileSync(path.join(__dirname, '../benchmarks/office-replay/ab/cases/excel/budget.xlsx'));
    fs.writeFileSync(path.join(directory, '采购预算.xlsx'), budget);
    fs.writeFileSync(path.join(directory, '会议原文.txt'), '同意 PC-02 数量 8 台。');
    const inputText = '对照会议原文.txt 和采购预算.xlsx，生成带出处的 Word 纪要和修改后的 Excel。';
    const plan = {
      inspect: ['读取会议原文.txt 和采购预算.xlsx，定位 PC-02。'],
      deliver: ['交付带出处的 Word 纪要和更新过的预算副本。'],
      verify: ['复读 Word 的出处，核对 Excel 数量及小计公式。'],
    };
    const actions = [
      ['office_read_text', { file: '会议原文.txt' }],
      ['office_read_excel', { file: '采购预算.xlsx', sheet: '采购预算', range: 'B7:E7' }],
      ['office_create_word', { file: '纪要.docx', title: '会议纪要', body: 'PC-02 批准 8 台。出处为会议原文.txt 第 1 行。' }],
      ['office_edit_excel', { source: '采购预算.xlsx', file: '更新预算.xlsx', sheet: '采购预算', edits: [{ cell: 'C7', value: 8 }] }],
      '已保存纪要和预算副本。',
      ['office_create_word', { file: '不应写入.docx', title: '验收', body: '验收阶段的写入必须被拒绝。' }],
      ['office_read_text', { file: '纪要.docx', start: 2, count: 1 }],
      ['office_read_excel', { file: '更新预算.xlsx', sheet: '采购预算', range: 'C7:E7' }],
      '复核完毕。PC-02 数量 8 台，见会议原文.txt 第 1 行。预算公式保留，待 Excel 重算。',
    ];
    let planned = 0;
    let executed = 0;
    const runtime = new Runtime({
      file: path.join(root, 'state.json'),
      async fetcher(url, options) {
        assert.equal(url, 'https://api.deepseek.com/chat/completions');
        assert.equal(options.headers.authorization, 'Bearer fixture-key');
        assert.equal(options.redirect, 'error');
        const body = JSON.parse(options.body);
        assert.equal(body.model, 'deepseek-flash');
        if (!body.tools) {
          assert.equal(++planned, 1);
          assert.equal(body.messages.at(-1).content, inputText);
          assert.deepEqual(body.thinking, { type: 'enabled' });
          assert.equal(body.reasoning_effort, 'high');
          return streamReply(body.model, { content: JSON.stringify(plan), reasoning_content: 'internal planning text' });
        }
        assert.equal(planned, 1);
        assert.deepEqual(body.thinking, { type: 'disabled' });
        assert.match(body.messages[0].content, /复读 Word 的出处/);
        assert.doesNotMatch(options.body, /internal planning text/);
        assert.ok(body.tools.every(tool => /^(skill|office_[a-z_]+)$/.test(tool.function.name)));
        if (executed === 5) assert.match(body.messages.at(-1).content, /仍需复读核对.*纪要\.docx.*更新预算\.xlsx/);
        if (executed === 6) assert.match(body.messages.at(-1).content, /当前验收阶段只允许读取成品/);
        const action = actions[executed++];
        if (typeof action === 'string') return streamReply(body.model, { role: 'assistant', content: action });
        return streamReply(body.model, { role: 'assistant', tool_calls: [{
          index: 0, id: 'op-' + executed, type: 'function',
          function: { name: action[0], arguments: JSON.stringify(action[1]) },
        }] }, 'tool_calls');
      },
    });
    runtime.saveSettings({ provider: 'deepseek', apiKey: 'fixture-key' });
    const sessionId = runtime.createSession({ mode: 'task' }).activeSessionId;
    runtime.setWorkspace(sessionId, directory);
    const input = { sessionId, text: inputText };
    runtime.startTask(input, runtime.prepareTask(input));
    await runtime.runs.get(sessionId).done;
    const session = runtime.session(sessionId);
    assert.equal(session.status, 'completed', JSON.stringify(session.events));
    assert.equal(planned, 1);
    assert.equal(executed, actions.length);
    assert.deepEqual(session.artifacts.map(item => item.name), ['纪要.docx', '更新预算.xlsx']);
    assert.equal(fs.existsSync(path.join(directory, '不应写入.docx')), false);
    for (const event of ['任务拆解 · deepseek-flash', '已读取 纪要.docx', '已读取 更新预算.xlsx']) {
      assert.ok(session.events.some(item => item.text === event), event);
    }
    assert.match(session.messages.at(-1).text, /复核完毕.*第 1 行.*待 Excel 重算/);
    const document = await readDocument('纪要.docx', fs.readFileSync(path.join(directory, '纪要.docx')), 2, 1, t.signal);
    assert.match(document.items[0].text, /8 台.*会议原文\.txt 第 1 行/);
    assert.deepEqual(fs.readFileSync(path.join(directory, '采购预算.xlsx')), budget);
    const workbook = readWorkbook(fs.readFileSync(path.join(directory, '更新预算.xlsx')), '采购预算', 'C7:E7');
    assert.equal(workbook.cells[0].value, 8);
    assert.equal(workbook.cells[2].formula, '=ROUND(C7*D7,2)');
    assert.equal(workbook.calculationPending, true);
  });

test('invalid planner output falls back locally and cancellation stops the planner', async () => {
  const controller = new AbortController();
  const events = [];
  const invalidPlan = JSON.stringify({ inspect: ['读取'], deliver: ['交付'], verify: [], write: 'invalid planner instruction' });
  const plan = await prepareOfficePlan({
    request: { url: 'https://model.example/v1/chat/completions', headers: {},
      body: { model: 'configured-text', stream: true, messages: [{ role: 'user', content: '对照材料' }] } },
    history: [], signal: controller.signal, materialCount: 2,
    fetcher: async () => streamReply('configured-text', { content: invalidPlan }),
    report: event => events.push(event),
  });
  assert.match(plan, /重新打开实际成品/);
  assert.doesNotMatch(plan, /invalid planner instruction/);
  assert.ok(events.includes('任务拆解使用本机基础计划'));
  controller.abort();
  await assert.rejects(prepareOfficePlan({
    signal: controller.signal,
    fetcher: () => assert.fail('an aborted planner made a network request'),
  }), { name: 'AbortError' });
});

test('an Excel edit invalidates dependent formula values on other sheets', () => {
  const parts = unzipSync(makeWorkbook([{ name: '输入', rows: [[6]] }, { name: '汇总', rows: [[12]] }]));
  const sheet = 'xl/worksheets/sheet2.xml';
  const summary = xml(parts, sheet);
  const cell = descendants(summary, 'c')[0];
  cell.insertBefore(element(cell, 'f', "'输入'!A1*2"), first(cell, 'v'));
  saveXml(parts, sheet, summary);
  const source = zip(parts);

  assert.deepEqual(readWorkbook(source, '汇总', 'A1').cells[0],
    { cell: 'A1', value: 12, formula: "='输入'!A1*2", cached: true });
  const output = editWorkbook(source, '输入', [{ cell: 'A1', value: 8 }]);
  assert.match(strFromU8(unzipSync(output)['xl/workbook.xml']), /calcCompleted="0"/);
  const calculated = readWorkbook(output, '汇总', 'A1');
  assert.equal(calculated.calculationPending, true);
  assert.deepEqual(calculated.cells[0], { cell: 'A1', value: null, formula: "='输入'!A1*2", cached: false });
  assert.equal(first(descendants(xml(unzipSync(output), sheet), 'c')[0], 'v'), undefined);
});

test('subdirectory consent covers nested reads, not links, hidden data or writes', async t => {
  const { root, directory } = fixture(t);
  const folder = path.join(directory, '项目资料');
  const nested = path.join(folder, '集成');
  const external = path.join(root, 'external');
  fs.mkdirSync(nested, { recursive: true });
  fs.mkdirSync(external);
  fs.mkdirSync(path.join(directory, '.hidden'));
  fs.writeFileSync(path.join(directory, '纪要.txt'), 'root input');
  fs.writeFileSync(path.join(nested, '纪要.txt'), 'nested input');
  fs.writeFileSync(path.join(external, '秘密.txt'), 'outside input');
  fs.writeFileSync(path.join(directory, '.hidden', '隐藏.txt'), 'hidden input');
  fs.symlinkSync(external, path.join(folder, '链接'), 'dir');
  fs.symlinkSync(path.join(external, '秘密.txt'), path.join(nested, '文件链接.txt'));
  fs.linkSync(path.join(external, '秘密.txt'), path.join(nested, '硬链接.txt'));
  fs.writeFileSync(path.join(nested, '台账.xlsx'), makeWorkbook([{ name: 'Sheet1', rows: [['x'], [20]] }]));
  const signal = new AbortController().signal;
  const plain = await openWorkspace(directory, signal);
  assert.deepEqual(await plain.list(), { files: ['纪要.txt'], total: 1, nextOffset: null });
  await assert.rejects(plain.list(0, '项目资料'), /未授权/);
  await assert.rejects(plain.read('项目资料/集成/纪要.txt'), /未授权/);

  const workspace = await openWorkspace(directory, signal, undefined, { includeSubdirectories: true });
  const files = (await workspace.list()).files;
  assert.ok(files.includes('项目资料/集成/纪要.txt'));
  assert.ok(!files.some(name => name.includes('链接/秘密') || name.includes('.hidden') || name.includes('文件链接')));
  assert.equal((await workspace.read('项目资料/集成/纪要.txt')).toString(), 'nested input');
  for (const input of ['../external/秘密.txt', external + '/秘密.txt', '项目资料/../纪要.txt',
    '项目资料//集成/纪要.txt', '项目资料\\集成\\纪要.txt', '.hidden/隐藏.txt',
    '项目资料/链接/秘密.txt', '项目资料/集成/文件链接.txt', '项目资料/集成/硬链接.txt']) {
    await assert.rejects(workspace.read(input), { message: /目录内|普通/ });
  }
  await assert.rejects(workspace.list(0, '项目资料/链接'), /普通子目录/);
  await assert.rejects(workspace.save('项目资料/集成/新文件.txt', Buffer.from('blocked')), /办公文件名/);
  assert.equal(await workspace.save('新文件.txt', Buffer.from('allowed')), '新文件.txt');
  await assert.rejects(workspace.save('新文件.txt', Buffer.from('no overwrite')), { code: 'EEXIST' });

  const mcp = await connectOffice({ workspace, signal, artifact() {}, report() {} });
  t.after(mcp.close);
  const call = async (name, args) => JSON.parse((await mcp.tools.find(x => x.name === 'office_' + name).execute(args)).content);
  const focused = await call('list_files', { subdirectory: '项目资料/集成' });
  assert.ok(focused.files.every(name => name.startsWith('项目资料/集成/')));
  assert.equal((await call('read_text', { file: '项目资料/集成/纪要.txt' })).items[0].text, 'nested input');
  assert.equal((await call('read_excel', { file: '项目资料/集成/台账.xlsx', range: 'A2:A2' })).cells[0].value, 20);
  assert.equal((await call('edit_excel', { source: '项目资料/集成/台账.xlsx', file: '台账副本.xlsx',
    sheet: 'Sheet1', edits: [{ cell: 'A2', value: 21 }] })).saved, true);
  assert.equal((await call('read_excel', { file: '台账副本.xlsx', range: 'A2:A2' })).cells[0].value, 21);
  assert.equal(fs.existsSync(path.join(nested, '台账副本.xlsx')), false);
});

test('directory read scope is part of each task approval and is disabled for attachment staging', t => {
  const { root, directory } = fixture(t);
  const runtime = new Runtime({ file: path.join(root, 'state.json') });
  runtime.saveSettings({ baseUrl: 'https://model.example', model: 'office-fixture', apiKey: 'fake-key' });
  const id = runtime.createSession({ mode: 'task' }).activeSessionId;
  runtime.setWorkspace(id, directory);
  const input = { sessionId: id, text: '整理工作区会议资料' };
  const off = runtime.prepareTask(input);
  const on = runtime.prepareTask({ ...input, includeSubdirectories: true });
  assert.equal(off.task.includeSubdirectories, false);
  assert.equal(on.task.includeSubdirectories, true);
  assert.throws(() => runtime.startTask({ ...input, includeSubdirectories: true }, off), /授权已失效/);
  assert.throws(() => runtime.startTask(input, on), /授权已失效/);
  runtime.session(id).workspaceKind = 'attachments';
  assert.equal(runtime.prepareTask({ ...input, includeSubdirectories: true }).task.includeSubdirectories, false);
});
