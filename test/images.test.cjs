'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { drawPlan, drawCounted, renderCounted, inspectDrawnRows, checkPng, imageRoute } = require('../src/images.cjs');
const { prepareImageBrief, generationPrompt } = require('../src/image-workflow.cjs');
const { Harness } = require('../src/harness.cjs');
const { Runtime } = require('../src/runtime.cjs');

const example = { baseUrl: 'https://images.example/v1', model: 'fixture-image' };
const config = image => ({ provider: 'custom', baseUrl: 'https://text.example/v1', model: 'text', image });
const accept = { subject: 'pass', appearance: 'pass', requirements: 'pass', checks: [], fixes: [] };
const emptyPlan = { genre: 'other', criteria: [] };
const observed = (id, observedCount) => ({ id, observedCount, verdict: 'pass', evidence: '画面内可以逐个辨认' });
const reviewResponse = review => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(review) } }] }));
const imageResponse = png => new Response(JSON.stringify({ data: [{ b64_json: png.toString('base64') }] }));

async function tempState(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'zifang-image-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return path.join(root, 'state.json');
}

async function run(harness, image, text, report) {
  const output = [];
  for await (const event of harness.run({
    mode: 'image', config: config(image), signal: new AbortController().signal, report,
    messages: [{ role: 'user', text: 'private past history' }, { role: 'user', text }],
  })) output.push(event);
  return output;
}

test('exact geometric pictures still render and verify locally', async t => {
  const text = '生成一张有13颗星星的图。';
  assert.deepEqual(drawPlan(text), { motif: '星星', count: 13 });
  assert.deepEqual(drawPlan('请绘制十三个方块的示意图。'), { motif: '方块', count: 13 });
  assert.equal(drawPlan('做13个方块'), null);
  const runtime = new Runtime({ file: await tempState(t), fetcher: () => assert.fail('local image made a network request') });
  const sessionId = runtime.createSession({ mode: 'image' }).activeSessionId;
  const input = { sessionId, text };
  const approval = runtime.prepareImage(input);
  assert.throws(() => runtime.startImage({ ...input, text: '画12个星星' }, approval), /重新开始/);
  runtime.startImage(input, approval);
  await runtime.runs.get(sessionId).done;
  const session = runtime.session(sessionId);
  assert.equal(session.status, 'completed', JSON.stringify(session.events));
  const [file] = session.artifacts;
  const png = await fs.readFile(runtime.imageLocation(file));
  checkPng(png);
  assert.deepEqual(await inspectDrawnRows(png, 3), [5, 4, 4]);
  assert.deepEqual(session.events, ['本机计数绘图 · 星星', '已复核画面 · 13 个可分辨的星星（5+4+4）', '已保存图片']
    .map(text => ({ text, messageId: session.messages.at(-1).id })));
});

test('an incorrect local layout is redrawn, and unresolved images are rejected', async () => {
  const signal = new AbortController().signal;
  const plan = drawPlan('画四个圆点');
  const incomplete = drawCounted({ ...plan, count: 3 });
  assert.deepEqual(await inspectDrawnRows(incomplete, 2), [2, 1]);
  const attempts = [];
  const corrected = await renderCounted(plan, {
    signal,
    draw(drawing, spacing) {
      attempts.push(spacing);
      return attempts.length === 1 ? incomplete : drawCounted(drawing, spacing);
    },
  });
  assert.ok(attempts[1] > attempts[0]);
  assert.deepEqual(await inspectDrawnRows(corrected, 2), [2, 2]);
  await assert.rejects(renderCounted(plan, { signal, draw: () => incomplete }), /重绘后仍无法核对/);
});

test('image routing distinguishes real subjects and different media from office tasks and geometric shapes', () => {
  for (const text of [
    '生成一张有13个鸡蛋的图。', '画十三枚鸡蛋', '画七只野鸭', '绘制 四辆复古自行车',
    '生成一张有7只陶瓷杯的木桌产品照。', '生成一张雨后街道的水彩插画。', 'Generate a photograph of exactly 8 pine cones.',
  ]) {
    assert.equal(drawPlan(text), null, text);
    assert.equal(imageRoute({ mode: 'chat', text }), 'remote', text);
  }
  assert.equal(imageRoute({ mode: 'chat', text: '画七颗星星' }), 'local');
  assert.equal(imageRoute({ mode: 'image', text: '广角的写实海岸摄影' }), 'remote');
  assert.equal(imageRoute({ mode: 'chat', text: '分析这张照片里的鸡蛋。' }), null);
  assert.equal(imageRoute({ mode: 'task', text: '生成一张图，插入 PPT。' }), null);
  assert.equal(imageRoute({ mode: 'task', text: '生成一张显示采购数据的折线图。' }), null);
  assert.equal(imageRoute({ mode: 'computer', text: '生成一张有13个鸡蛋的图。' }), null);
});

test('explicit counts and style guidance apply across subjects', () => {
  const subjects = text => prepareImageBrief(text).countedSubjects.map(({ subject, exactCount }) => [subject, exactCount]);
  assert.deepEqual(subjects('生成一张有13个鸡蛋的图。'), [['鸡蛋', 13]]);
  assert.deepEqual(subjects('生成一张有七个杯子和四本书的插画。'), [['杯子', 7], ['书', 4]]);
  assert.deepEqual(subjects('画一张有四只白杯和四只黑杯的图。'), [['白杯', 4], ['黑杯', 4]]);
  assert.deepEqual(subjects('Create an image with exactly 8 pine cones.'), [['pine cones', 8]]);
  assert.deepEqual(subjects('生成一张有大约十个路人的水彩街景。'), []);
  const brief = prepareImageBrief('画一张猫在屋顶的复古海报。');
  assert.match(generationPrompt(brief), /^画一张猫在屋顶的复古海报。/);
  assert.match(generationPrompt(brief), /保留用户指定的媒介和构图/);
  assert.doesNotMatch(generationPrompt(prepareImageBrief('生成一张有13个鸡蛋的图。')), /5\+4\+4/);
  const long = prepareImageBrief('画'.repeat(32000));
  assert.equal(generationPrompt(long), long.prompt);
});

test('a generation-only endpoint gets the current prompt and its own key', async () => {
  const future = { ...example, baseUrl: 'https://another.example/v1' };
  const png = drawCounted({ count: 2, motif: '圆点' });
  let request;
  const activity = [];
  const harness = new Harness({ async fetcher(url, details) {
    request = { url, ...details };
    return imageResponse(png);
  } });
  harness.configure(config(example), { apiKey: 'fixture-text-key', imageApiKey: 'fixture-drawing-key' });
  const text = '广角的写实海岸摄影';
  const [output, message] = await run(harness, example, text, event => activity.push(event));
  assert.deepEqual(activity, ['正在生成候选图 · fixture-image', '已验证 PNG 可打开 · 336 × 208', '画面验收待确认']);
  assert.match(message.text, /待核对/);
  assert.deepEqual(output.bytes, png);
  assert.equal(request.url, 'https://images.example/v1/images/generations');
  assert.equal(request.redirect, 'error');
  assert.equal(request.headers.authorization, 'Bearer fixture-drawing-key');
  assert.deepEqual(JSON.parse(request.body), {
    model: 'fixture-image', prompt: generationPrompt(prepareImageBrief(text)), n: 1, size: '1024x1024', output_format: 'png',
  });
  await run(harness, future, text);
  assert.equal(request.headers.authorization, undefined);
});

test('the consent-gated workflow redraws a visible count mismatch then only saves the accepted candidate', async t => {
  const first = drawCounted({ count: 6, motif: '圆点' });
  const second = drawCounted({ count: 7, motif: '圆点' });
  const image = { ...example, reviewModel: 'fixture-vision' };
  const text = '生成一张木桌上摆有七个陶瓷杯的产品照片。';
  const requests = [];
  let generations = 0;
  const runtime = new Runtime({ file: await tempState(t), async fetcher(url, request) {
    const body = JSON.parse(request.body);
    assert.equal(request.headers.authorization, 'Bearer image-key');
    assert.equal(request.redirect, 'error');
    requests.push({ url, body });
    if (body.model === image.model) return imageResponse(++generations === 1 ? first : second);
    assert.equal(body.model, image.reviewModel);
    const content = body.messages.at(-1).content;
    if (typeof content === 'string') return reviewResponse({ genre: 'product', criteria: [{
      subject: '陶瓷杯', quote: '七个陶瓷杯', requirement: '七只陶瓷杯完整可见', exactCount: 7,
    }] });
    const visible = generations === 1 ? 6 : 7;
    assert.equal(content[1].image_url.url, 'data:image/png;base64,' + (visible === 6 ? first : second).toString('base64'));
    return reviewResponse({ ...accept, checks: [observed(1, visible)], fixes: visible === 6 ? ['让七个杯子分别完全可见'] : [] });
  } });
  runtime.saveSettings({ ...config(image), apiKey: 'text-key', imageApiKey: 'image-key' });
  const sessionId = runtime.createSession({ mode: 'image' }).activeSessionId;
  const input = { sessionId, text };
  runtime.startImage(input, runtime.prepareImage(input));
  await runtime.runs.get(sessionId).done;
  const session = runtime.session(sessionId);
  assert.equal(session.status, 'completed', JSON.stringify(session.events));
  assert.equal(session.artifacts.length, 1);
  assert.deepEqual(await fs.readFile(runtime.imageLocation(session.artifacts[0])), second);
  assert.deepEqual(requests.map(x => x.url), ['chat/completions', 'images/generations', 'chat/completions', 'images/generations', 'chat/completions']
    .map(route => example.baseUrl + '/' + route));
  assert.ok(requests[3].body.prompt.startsWith(text));
  assert.match(requests[3].body.prompt, /陶瓷杯应有 7 个，画面可辨认 6 个/);
  assert.match(requests[3].body.prompt, /让七个杯子分别完全可见/);
  assert.ok(session.events.some(event => event.text === '视觉验收通过 · 候选 2 · 陶瓷杯 7'));
});

test('a style mismatch is bounded to three attempts, and the judge cannot omit a known count', async () => {
  const png = drawCounted({ count: 1, motif: '圆点' });
  const image = { ...example, reviewModel: 'fixture-vision' };
  for (const [text, review, error] of [
    ['画一张雨后街道的水彩插画。', { ...accept, appearance: 'fail', fixes: ['使用水彩纸质感'] }, /质感与媒介/],
    ['Draw a photograph of exactly 8 pine cones.', accept, /未核对.*8 pine cones/],
  ]) {
    let generations = 0;
    const harness = new Harness({ async fetcher(url, { body }) {
      if (url.endsWith('/images/generations')) {
        generations++;
        return imageResponse(png);
      }
      return reviewResponse(typeof JSON.parse(body).messages.at(-1).content === 'string' ? emptyPlan : review);
    } });
    await assert.rejects(run(harness, image, text), error);
    assert.equal(generations, 3);
  }
});

test('the delivery count is a medium requirement and depicted images still require a count', async () => {
  const png = drawCounted({ count: 1, motif: '圆点' });
  const image = { ...example, reviewModel: 'fixture-vision' };
  for (const [prompt, artwork, wallPicture] of [
    ['绘制一张黑白版画，墙上挂着一幅照片。', '一张黑白版画', '一幅照片'],
    ['Create an illustration of a hallway with one framed poster on the wall.', 'an illustration', 'one framed poster'],
  ]) {
    const draft = { genre: 'illustration', criteria: [
      { subject: '插画媒介', quote: artwork, requirement: '呈现题目要求的媒介', exactCount: 1 },
      { subject: '墙面图像', quote: wallPicture, requirement: '墙面挂一幅可辨认的图像', exactCount: 1, countScope: 'scene' },
    ] };
    const harness = new Harness({ async fetcher(url, { body }) {
      if (url.endsWith('/images/generations')) return imageResponse(png);
      const content = JSON.parse(body).messages.at(-1).content;
      if (typeof content === 'string') return reviewResponse(draft);
      if (content.length > 2) return reviewResponse({ winner: 'tie', reason: '两张图像相同' });
      const { criteria } = JSON.parse(content[0].text);
      assert.deepEqual(criteria.map(({ exactCount }) => exactCount), [null, 1]);
      return reviewResponse({ ...accept, checks: [observed(1, null), observed(2, 1)] });
    } });
    const [output] = await run(harness, image, prompt);
    assert.deepEqual(output.bytes, png);
  }
});

test('equal counts for distinct subjects require separately observed results', async () => {
  const png = drawCounted({ count: 4, motif: '圆点' });
  const image = { ...example, reviewModel: 'fixture-vision' };
  const oneSubject = { genre: 'photo', criteria: [{
    subject: '白杯', quote: '四只白杯', requirement: '四只白杯清晰可见', exactCount: 4,
  }] };
  const harness = new Harness({ async fetcher(url, { body }) {
    if (url.endsWith('/images/generations')) return imageResponse(png);
    const content = JSON.parse(body).messages.at(-1).content;
    if (typeof content === 'string') return reviewResponse(oneSubject);
    const { criteria } = JSON.parse(content[0].text);
    assert.deepEqual(criteria.map(({ id, subject, exactCount }) => [id, subject, exactCount]), [[1, '白杯', 4], [2, '黑杯', 4]]);
    return reviewResponse({ ...accept, checks: [observed(1, 4)] });
  } });
  await assert.rejects(run(harness, image, '画一张图，图中有四只白杯和四只黑杯。'), /未核对.*黑杯/);
});

test('a better second qualified candidate is saved after anonymous comparison', async () => {
  const first = drawCounted({ count: 2, motif: '圆点' });
  const second = drawCounted({ count: 2, motif: '星星' });
  const image = { ...example, reviewModel: 'fixture-vision' };
  let generations = 0;
  let comparisons = 0;
  const harness = new Harness({ async fetcher(url, { body }) {
    if (url.endsWith('/images/generations')) return imageResponse(++generations === 1 ? first : second);
    const content = JSON.parse(body).messages.at(-1).content;
    if (typeof content === 'string') return reviewResponse(emptyPlan);
    if (content.length === 2) return reviewResponse(accept);
    assert.deepEqual([content[1].text, content[3].text], ['A', 'B']);
    const secondImage = 'data:image/png;base64,' + second.toString('base64');
    assert.ok([content[2].image_url.url, content[4].image_url.url].includes(secondImage));
    comparisons++;
    return reviewResponse({ winner: content[2].image_url.url === secondImage ? 'A' : 'B', reason: '笔触更清楚' });
  } });
  const [selected] = await run(harness, image, '画一张星夜的水彩插画。');
  assert.deepEqual(selected.bytes, second);
  assert.equal(generations, 2);
  assert.equal(comparisons, 1);
});

test('image quota and rate limits are distinguishable without relaying provider messages', async () => {
  for (const [error, expected] of [
    [{ type: 'insufficient_quota' }, /额度不可用/],
    [{ code: 'rate_limit_exceeded' }, /请求频率达到上限/],
  ]) {
    let attempts = 0;
    const harness = new Harness({ async fetcher() {
      attempts++;
      return new Response(JSON.stringify({ error: { ...error, message: 'provider-private-detail' } }), { status: 429 });
    } });
    await assert.rejects(run(harness, example, '拍摄一张自然光下的风景照。'), exception => {
      assert.match(exception.message, /HTTP 429/);
      assert.match(exception.message, expected);
      assert.doesNotMatch(exception.message, /provider-private-detail/);
      return true;
    });
    assert.equal(attempts, 1);
  }
});
