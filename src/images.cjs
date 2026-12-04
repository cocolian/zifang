'use strict';

const { createCanvas, loadImage } = require('@napi-rs/canvas');
const maxImageBytes = 16 * 1024 * 1024;
const maxResponseBytes = Math.ceil(maxImageBytes / 3) * 4 + 8192;
const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const countPattern = /^(?:请帮我|请|帮我)?\s*(画出?|绘制|生成|做)\s*(?:(?:一|1)[张幅]\s*(?:有|包含|带有)?\s*)?([0-9]{1,2}|[一二三四五六七八九]?十[一二三四五六七八九]?|[一二两三四五六七八九])\s*[个枚颗]\s*(圆点|圆形|方块|星星)\s*(?:的)?\s*(图片|图画|插画|示意图|图)?[。！!.]?$/u;
const digits = '一二三四五六七八九';
const imageRequest = /^(?:请帮我|请|帮我)?\s*(?:生成|绘制|画出?|设计|做|创作|拍摄)\s*[^。!?\n]{0,160}(?:图片|图画|插画|示意图|海报|照片|产品照|人像照|摄影|图)(?=$|[。!,:])/u;
const drawingRequest = /^(?:请帮我|请|帮我)?\s*(?:(?:画出|绘制)\s*\S|画\s*[一二两三四五六七八九十0-9])/u;
const englishImageRequest = /^(?:please\s+)?(?:(?:generate|create|make|design)\b.{0,64}\b(?:image|picture|illustration|poster|photo(?:graph)?|drawing)\b|draw\s+\S)/iu;
const officeContext = /附件|电子表格|工作簿|幻灯片|原文|折线图|柱状图|饼图|散点图|\b(?:excel|word|powerpoint|pptx?|pdf|docx|xlsx|csv)\b/iu;

function cardinal(numeral) {
  const units = value => digits.indexOf(value) + 1;
  let count = Number(numeral);
  if (Number.isNaN(count)) {
    const [tens, ones] = numeral.split('十');
    count = ones === undefined ? (tens === '两' ? 2 : units(tens)) : (tens ? units(tens) : 1) * 10 + (ones ? units(ones) : 0);
  }
  return count;
}

function drawPlan(text) {
  const match = typeof text === 'string' && text.trim().normalize('NFKC').match(countPattern);
  if (!match || (!match[4] && !['画', '画出', '绘制'].includes(match[1]))) return null;
  const count = cardinal(match[2]);
  return count >= 1 && count <= 48 ? { count, motif: match[3] } : null;
}

function imageRoute({ mode, text } = {}) {
  if (!['chat', 'task', 'image'].includes(mode) || typeof text !== 'string' || text.length > 32000) return null;
  if (drawPlan(text)) return 'local';
  const prompt = text.trim().normalize('NFKC');
  const asksForImage = imageRequest.test(prompt) || drawingRequest.test(prompt) || englishImageRequest.test(prompt);
  return mode === 'image' || (asksForImage && !officeContext.test(prompt) && !/[?]$/.test(prompt)) ? 'remote' : null;
}

function drawShape(ctx, motif) {
  ctx.beginPath();
  if (motif === '方块') {
    ctx.roundRect(-39, -39, 78, 78, 13);
  } else if (motif === '星星') {
    for (let i = 0; i < 10; i++) {
      const angle = -Math.PI / 2 + i * Math.PI / 5;
      const radius = i % 2 ? 21 : 46;
      ctx.lineTo(Math.cos(angle) * radius, Math.sin(angle) * radius);
    }
  } else {
    ctx.arc(0, 0, 39, 0, Math.PI * 2);
  }
  ctx.closePath();
}

function planRows(count) {
  const columns = Math.ceil(Math.sqrt(count * 1.25));
  const rowCount = Math.ceil(count / columns);
  const minimum = Math.floor(count / rowCount);
  return Array.from({ length: rowCount }, (_, row) => minimum + (row < count % rowCount ? 1 : 0));
}

function drawCounted(drawing, spacing = 0) {
  const { count, motif } = drawing;
  const rows = planRows(count);
  const columnWidth = 132 + spacing;
  const rowHeight = 144 + spacing;
  const canvas = createCanvas(rows[0] * columnWidth + 72, rows.length * rowHeight + 64);
  const ctx = canvas.getContext('2d');
  const background = ctx.createLinearGradient(0, 0, canvas.width, canvas.height);
  background.addColorStop(0, '#fffaf0');
  background.addColorStop(1, '#eee4d3');
  ctx.fillStyle = background;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  for (const [row, inRow] of rows.entries()) {
    const y = (row + 0.5) * rowHeight + 29;
    for (let column = 0; column < inRow; column++) {
      const x = canvas.width / 2 + (column - (inRow - 1) / 2) * columnWidth;
      ctx.save();
      ctx.translate(x, y);
      const fill = ctx.createRadialGradient(-17, -27, 2, 9, 13, 69);
      fill.addColorStop(0, '#a4d2c2');
      fill.addColorStop(0.6, '#568e80');
      fill.addColorStop(1, '#28564d');
      ctx.shadowColor = '#5a453742';
      ctx.shadowBlur = 14;
      ctx.shadowOffsetY = 7;
      ctx.fillStyle = fill;
      drawShape(ctx, motif);
      ctx.fill();
      ctx.restore();
    }
  }
  return canvas.toBuffer('image/png');
}

function checkPng(bytes) {
  if (bytes.length < 33 || bytes.length > maxImageBytes || !bytes.subarray(0, 8).equals(signature) ||
      bytes.toString('ascii', 12, 16) !== 'IHDR') throw Error('图片服务未返回有效 PNG');
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  if (!width || !height || width > 4096 || height > 4096 || width * height > 8 * 1024 * 1024) {
    throw Error('图片的尺寸超出支持范围');
  }
  return { width, height };
}

async function inspectDrawnRows(bytes, rowCount) {
  const { width, height } = checkPng(bytes);
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(await loadImage(bytes), 0, 0);
  const { data } = ctx.getImageData(0, 0, width, height);
  const sampleWidth = Math.floor(width / 4);
  const sampleHeight = Math.floor(height / 4);
  const foreground = new Uint8Array(sampleWidth * sampleHeight);
  // The illustrations use green shapes on warm paper.
  for (let index = 0; index < foreground.length; index++) {
    const pixel = (Math.floor(index / sampleWidth) * 4 * width + index % sampleWidth * 4) * 4;
    foreground[index] = data[pixel + 1] - data[pixel] > 12;
  }
  const rows = Array(rowCount).fill(0);
  for (let index = 0; index < foreground.length; index++) {
    if (!foreground[index]) continue;
    const component = [index];
    foreground[index] = 0;
    let rowSum = 0;
    for (let next = 0; next < component.length; next++) {
      const cell = component[next];
      rowSum += Math.floor(cell / sampleWidth);
      const x = cell % sampleWidth;
      const neighbors = [cell - sampleWidth, cell + sampleWidth,
        x > 0 ? cell - 1 : -1, x + 1 < sampleWidth ? cell + 1 : -1];
      for (const neighbor of neighbors) {
        if (!foreground[neighbor]) continue;
        foreground[neighbor] = 0;
        component.push(neighbor);
      }
    }
    if (component.length > 100) {
      const centroid = rowSum / component.length;
      const row = Math.floor(centroid * rows.length / sampleHeight);
      rows[row]++;
    }
  }
  return rows;
}

async function renderCounted(drawing, { signal, report, draw = drawCounted }) {
  const { count, motif } = drawing;
  const planned = planRows(count);
  for (const spacing of [0, 40]) {
    signal.throwIfAborted();
    const png = draw(drawing, spacing);
    const observed = await inspectDrawnRows(png, planned.length);
    signal.throwIfAborted();
    const breakdown = observed.length > 1 ? '（' + observed.join('+') + '）' : '';
    if (observed.every((quantity, row) => quantity === planned[row])) {
      report?.('已复核画面 · ' + count + ' 个可分辨的' + motif + breakdown);
      return png;
    }
    if (spacing === 0) {
      const actualCount = observed.reduce((total, quantity) => total + quantity, 0);
      report?.('初稿识别到 ' + actualCount + ' 个' + motif + breakdown + '，正在增加间距重绘');
    }
  }
  throw Error('重绘后仍无法核对 ' + count + ' 个' + motif + '的数量与分行');
}

async function readServiceJson(body, signal, limit, service) {
  const chunks = [];
  let length = 0;
  for await (const chunk of body) {
    signal.throwIfAborted();
    length += chunk.length;
    if (length > limit) throw Error(service + '返回的数据过大');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw Error('无法读取' + service + '的响应');
  }
}

async function imageServiceJson(response, signal, limit, service) {
  if (response.ok && response.body) return readServiceJson(response.body, signal, limit, service);
  const message = service + ' HTTP ' + response.status;
  if (response.status === 429 && response.body) {
    const data = await readServiceJson(response.body, signal, 16 * 1024, service).catch(() => null);
    signal.throwIfAborted();
    const classes = [data?.error?.type, data?.error?.code];
    if (classes.some(value => ['insufficient_quota', 'billing_hard_limit_reached', 'billing_not_active'].includes(value))) {
      throw Error(message + '，API 项目额度不可用，请检查该服务的额度和计费状态');
    }
    if (classes.some(value => ['rate_limit_exceeded', 'requests', 'tokens'].includes(value))) {
      throw Error(message + '，请求频率达到上限，请稍后再试');
    }
  } else {
    await response.body?.cancel();
  }
  throw Error(message);
}

async function generateRemote({ baseUrl, model, headers, prompt, fetcher, signal, report }) {
  const openAiImage = new URL(baseUrl).hostname === 'api.openai.com' && model.startsWith('gpt-image-');
  const response = await fetcher(baseUrl + '/images/generations', {
    method: 'POST', signal, redirect: 'error', headers,
    body: JSON.stringify({
      model, prompt, n: 1, size: openAiImage ? 'auto' : '1024x1024', output_format: 'png',
      ...(openAiImage && { quality: 'high' }),
    }),
  });
  const result = await imageServiceJson(response, signal, maxResponseBytes, '图片服务');
  const encoded = result?.data?.[0]?.b64_json;
  if (typeof encoded !== 'string') throw Error('图片接口需返回内嵌的 PNG 数据');
  const bytes = Buffer.from(encoded, 'base64');
  const dimensions = checkPng(bytes);
  try {
    await loadImage(bytes);
  } catch {
    throw Error('图片服务返回的 PNG 无法打开');
  }
  signal.throwIfAborted();
  report?.('已验证 PNG 可打开 · ' + dimensions.width + ' × ' + dimensions.height);
  return bytes;
}

module.exports = {
  cardinal, drawPlan, imageRoute, drawCounted, planRows, renderCounted, inspectDrawnRows,
  generateRemote, imageServiceJson, checkPng, maxImageBytes,
};
