'use strict';

const express = require('express');
const path    = require('path');
const fs      = require('fs');

/* ══════════════════════════════════════════
   Token 用量记录
══════════════════════════════════════════ */
const TOKEN_LOG_PATH = '/Users/hywh/Desktop/token使用记录.md';

function logTokenUsage({ api, model, inputTokens, outputTokens, totalTokens, note }) {
  const now = new Date().toLocaleString('zh-CN', { hour12: false });
  const total = totalTokens || (inputTokens || 0) + (outputTokens || 0);
  const line = `| ${now} | ${api} | ${model} | ${inputTokens ?? '-'} | ${outputTokens ?? '-'} | ${total || '-'} | ${note || ''} |\n`;
  if (!fs.existsSync(TOKEN_LOG_PATH)) {
    fs.writeFileSync(TOKEN_LOG_PATH,
      '# Token 使用记录\n\n' +
      '| 时间 | 接口 | 模型 | 输入 tokens | 输出 tokens | 合计 tokens | 备注 |\n' +
      '|------|------|------|------------|------------|------------|------|\n'
    );
  }
  fs.appendFileSync(TOKEN_LOG_PATH, line);
}
const Core    = require('@alicloud/pop-core');

/* ══════════════════════════════════════════
   阿里云号码认证服务（短信认证）配置
   验证码由服务端自动生成和管理，无需白名单
══════════════════════════════════════════ */
const SMS_CONFIG = {
  accessKeyId:     process.env.ALI_KEY_ID     || '',
  accessKeySecret: process.env.ALI_KEY_SECRET || '',
};

const smsClient = new Core({
  accessKeyId:     SMS_CONFIG.accessKeyId,
  accessKeySecret: SMS_CONFIG.accessKeySecret,
  endpoint:        'https://dypnsapi.aliyuncs.com',
  apiVersion:      '2017-05-25',
});

/* ══════════════════════════════════════════
   员工数据（文件持久化）
══════════════════════════════════════════ */
const EMP_FILE = path.join(__dirname, 'employees.json');

function readEmployees() {
  try {
    return JSON.parse(fs.readFileSync(EMP_FILE, 'utf8'));
  } catch(e) {
    return [];
  }
}

function writeEmployees(list) {
  fs.writeFileSync(EMP_FILE, JSON.stringify(list, null, 2), 'utf8');
}

/* 验证码由阿里云号码认证服务统一管理，无需本地存储 */

/* ══════════════════════════════════════════
   Express App
══════════════════════════════════════════ */
const app = express();
app.use(express.json({ limit: '50mb' }));

// 静态文件：index.html + logo.png 等
app.use(express.static(__dirname));

/* ──────────────────────────────────────────
   中间件：管理员鉴权
   需要请求头 X-Session-Phone，且该员工拥有 settings 权限
────────────────────────────────────────── */
function requireAdmin(req, res, next) {
  const phone = req.headers['x-session-phone'];
  if (!phone) return res.json({ ok: false, msg: '未授权' });
  const employees = readEmployees();
  const emp = employees.find(e => e.phone === phone);
  if (!emp || !emp.perms.includes('settings')) {
    return res.json({ ok: false, msg: '权限不足' });
  }
  req.adminEmp = emp;
  next();
}

/* ──────────────────────────────────────────
   POST /api/send-code
   Body: { phone }
   1. 检查手机号是否在员工库
   2. 调用阿里云号码认证服务发送验证码（服务自动生成，5分钟有效）
────────────────────────────────────────── */
app.post('/api/send-code', async (req, res) => {
  const { phone } = req.body || {};
  if (!phone || !/^\d{11}$/.test(phone)) {
    return res.json({ ok: false, msg: '手机号格式错误' });
  }

  const employees = readEmployees();
  const emp = employees.find(e => e.phone === phone);
  if (!emp) {
    return res.json({ ok: false, msg: '该手机号未录入系统，请联系管理员' });
  }

  try {
    const result = await smsClient.request('SendSmsVerificationCode', {
      PhoneNumber: phone,
    }, { method: 'POST' });

    console.log(`[SMS] 发送结果:`, JSON.stringify(result));

    if (result.Code !== 'OK') {
      console.error('[SMS] 发送失败:', result.Code, result.Message);
      return res.json({ ok: false, msg: `短信发送失败：${result.Message || result.Code}` });
    }

    console.log(`[SMS] 短信已发送 → ${phone.slice(0,3)}****${phone.slice(7)}`);
    return res.json({ ok: true });
  } catch(e) {
    console.error('[SMS] 异常:', e.code || e.message);
    return res.json({ ok: false, msg: '短信服务异常，请稍后重试' });
  }
});

/* ──────────────────────────────────────────
   POST /api/verify-code
   Body: { phone, code }
   调用阿里云号码认证服务验证，成功返回员工信息
────────────────────────────────────────── */
app.post('/api/verify-code', async (req, res) => {
  const { phone, code } = req.body || {};
  if (!phone || !code) return res.json({ ok: false, msg: '参数错误' });

  try {
    const result = await smsClient.request('VerifySmsCode', {
      PhoneNumber: phone,
      VerifyCode:  code,
    }, { method: 'POST' });

    console.log(`[SMS] 验证结果:`, JSON.stringify(result));

    if (result.Code !== 'OK' || result.VerifyResult !== 'PASSED') {
      return res.json({ ok: false, msg: '验证码错误或已过期' });
    }
  } catch(e) {
    console.error('[SMS] 验证异常:', e.code || e.message);
    return res.json({ ok: false, msg: '验证服务异常，请稍后重试' });
  }

  const employees = readEmployees();
  const emp = employees.find(e => e.phone === phone);
  if (!emp) return res.json({ ok: false, msg: '员工不存在' });

  return res.json({
    ok: true,
    employee: { phone: emp.phone, name: emp.name, gender: emp.gender, perms: emp.perms },
  });
});

/* ──────────────────────────────────────────
   GET /api/employees/:phone
   公开接口：用于 session 恢复时刷新权限
────────────────────────────────────────── */
app.get('/api/employees/:phone', (req, res) => {
  const employees = readEmployees();
  const emp = employees.find(e => e.phone === req.params.phone);
  if (!emp) return res.json({ ok: false, msg: '员工不存在' });
  return res.json({
    ok: true,
    employee: { phone: emp.phone, name: emp.name, gender: emp.gender, perms: emp.perms },
  });
});

/* ──────────────────────────────────────────
   GET /api/employees
   管理员：获取员工列表（排除管理员自身）
────────────────────────────────────────── */
app.get('/api/employees', requireAdmin, (req, res) => {
  const employees = readEmployees().filter(e => e.phone !== '15656944227');
  return res.json({ ok: true, employees });
});

/* ──────────────────────────────────────────
   POST /api/employees
   管理员：添加员工
   Body: { phone, name, gender }
────────────────────────────────────────── */
app.post('/api/employees', requireAdmin, (req, res) => {
  const { phone, name, gender } = req.body || {};
  if (!phone || !/^\d{11}$/.test(phone)) return res.json({ ok: false, msg: '手机号格式错误' });
  if (!name || !name.trim()) return res.json({ ok: false, msg: '姓名不能为空' });

  const list = readEmployees();
  if (list.find(e => e.phone === phone)) return res.json({ ok: false, msg: '该手机号已录入' });

  list.push({ phone, name: name.trim(), gender: gender || '未知', perms: [] });
  writeEmployees(list);
  return res.json({ ok: true });
});

/* ──────────────────────────────────────────
   PUT /api/employees/:phone
   管理员：更新权限
   Body: { perm, checked }  — 切换单个权限
────────────────────────────────────────── */
app.put('/api/employees/:phone', requireAdmin, (req, res) => {
  const { phone } = req.params;
  if (phone === '15656944227') return res.json({ ok: false, msg: '不能修改管理员权限' });

  const { perm, checked } = req.body || {};
  if (!perm) return res.json({ ok: false, msg: '参数错误' });

  const list = readEmployees();
  const emp  = list.find(e => e.phone === phone);
  if (!emp) return res.json({ ok: false, msg: '员工不存在' });

  if (checked && !emp.perms.includes(perm)) emp.perms.push(perm);
  if (!checked) emp.perms = emp.perms.filter(p => p !== perm);

  writeEmployees(list);
  return res.json({ ok: true, perms: emp.perms });
});

/* ──────────────────────────────────────────
   DELETE /api/employees/:phone
   管理员：删除员工
────────────────────────────────────────── */
app.delete('/api/employees/:phone', requireAdmin, (req, res) => {
  const { phone } = req.params;
  if (phone === '15656944227') return res.json({ ok: false, msg: '不能删除管理员账号' });

  const list = readEmployees();
  if (!list.find(e => e.phone === phone)) return res.json({ ok: false, msg: '员工不存在' });

  writeEmployees(list.filter(e => e.phone !== phone));
  return res.json({ ok: true });
});

/* ══════════════════════════════════════════
   产品工厂 · 图文生成
   POST /api/generate-product-image
   multipart/form-data: image 字段
══════════════════════════════════════════ */
const multer = require('multer');
const sharp  = require('sharp');
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });

const LOGO_PATH = '/Users/hywh/Desktop/logo使用大全/笔记封面_方形_白底_1080x1080.png';
const REF_IMG_PATH = '/Users/hywh/Downloads/IMG_4186.jpg';

/* 在图片上方居中叠加 logo（multiply 混合，白底变透明只留文字） */
async function overlayLogo(dataUrl) {
  try {
    const match = dataUrl.match(/^data:(image\/[^;]+);base64,(.+)$/);
    if (!match) return dataUrl;
    const buf = Buffer.from(match[2], 'base64');
    const { width, height } = await sharp(buf).metadata();

    // 从 PNG 精确裁出文字条带（y:470~596），缩放到图片宽度55%
    const logoW = Math.round(width * 0.55);
    const logoBuf = await sharp(LOGO_PATH)
      .extract({ left: 0, top: 470, width: 1080, height: 126 })
      .resize(logoW, null, { fit: 'inside' })
      .toBuffer();
    const logoMeta = await sharp(logoBuf).metadata();

    // 居中，距顶约 4%
    const left = Math.round((width - logoW) / 2);
    const top  = Math.round(height * 0.04);

    const out = await sharp(buf)
      .composite([{ input: logoBuf, left, top, blend: 'multiply' }])
      .jpeg({ quality: 95 })
      .toBuffer();

    console.log(`[logo] 合成完成，logo ${logoW}×${logoMeta.height}px @ (${left},${top})`);
    return `data:image/jpeg;base64,${out.toString('base64')}`;
  } catch(e) {
    console.warn('[logo] 合成失败，返回原图：', e.message);
    return dataUrl;
  }
}

const BANANA_CONFIG = {
  apiKey:  'sk-GRIR6TKIg90UWdoCOkdElbv9ux6dheZD7rT9Z6frWLYnuQI2',
  baseURL: 'https://147ai.com/v1',
  model:   'gpt-image-2',
};

/* 调用 gpt-image-2 /images/edits 接口（使用 Node 内置 FormData + Blob） */
async function bananaRequest(imgBuf, mimeType, prompt, signal) {
  const fs = require('fs');
  const form = new FormData();
  form.append('model',   BANANA_CONFIG.model);
  form.append('prompt',  prompt);
  form.append('n',       '1');
  form.append('size',    '1024x1536');
  form.append('quality', 'high');
  // 第一张：待处理产品图
  form.append('image[]', new Blob([imgBuf], { type: mimeType }), 'product.jpg');
  // 第二张：构图比例参考图
  try {
    const refBuf = fs.readFileSync(REF_IMG_PATH);
    form.append('image[]', new Blob([refBuf], { type: 'image/jpeg' }), 'reference.jpg');
    console.log('[AI] 参考图已附加');
  } catch(e) {
    console.warn('[AI] 参考图读取失败，跳过：', e.message);
  }
  // 第三张：品牌 logo
  try {
    const logoBuf = fs.readFileSync(LOGO_PATH);
    form.append('image[]', new Blob([logoBuf], { type: 'image/png' }), 'logo.png');
    console.log('[AI] logo 已附加');
  } catch(e) {
    console.warn('[AI] logo 读取失败，跳过：', e.message);
  }

  const resp = await fetch(`${BANANA_CONFIG.baseURL}/images/edits`, {
    method: 'POST', signal,
    headers: { 'Authorization': `Bearer ${BANANA_CONFIG.apiKey}` },
    body: form,
  });
  const data = await resp.json();
  if (data.error) return { ok: false, msg: data.error.message || '请求失败' };

  const item = data.data?.[0];
  if (!item) return { ok: false, msg: '未返回图片' };

  // 记录图像生成调用（gpt-image-2 通常不返回 token 数，记录一次调用）
  logTokenUsage({
    api: 'gpt-image-2/edits',
    model: BANANA_CONFIG.model,
    inputTokens: data.usage?.input_tokens ?? '-',
    outputTokens: data.usage?.output_tokens ?? '-',
    totalTokens: data.usage?.total_tokens ?? '-',
    note: '主图生成',
  });

  if (item.b64_json) {
    return { ok: true, imageUrl: `data:image/png;base64,${item.b64_json}` };
  }
  if (item.url) {
    const imgResp = await fetch(item.url);
    const buf = Buffer.from(await imgResp.arrayBuffer());
    return { ok: true, imageUrl: `data:image/png;base64,${buf.toString('base64')}` };
  }
  return { ok: false, msg: '未返回图片数据' };
}

const PRODUCT_IMAGE_PROMPT =
  '你是专业服装电商主图修图师。请对输入图片中的产品进行以下处理：\n' +
  '1.【抠图】精准提取产品主体，边缘干净，无杂边或残留背景；\n' +
  '2.【背景】替换为浅冷灰背景，色号必须严格使用 #F1F1F1（标准浅灰，无暖调无色相偏移），不要纯白，不要米色；\n' +
  '3.【颜色保留】产品颜色必须与原始图片完全一致，零色差，严禁任何颜色偏移、饱和度调整或色调变化；\n' +
  '4.【产品修整】轻度修整产品不平整、折叠不自然的部分，使版型更舒展立体，但必须完整保留原产品的面料纹理、五金配件、缝线等所有细节，不得增减或改变任何产品元素；\n' +
  '5.【质感】强化面料质感表现，体现布料的光泽、克重感与肌理；\n' +
  '6.【构图】产品主体偏小，四周留出充足空白，产品高度约占画面55%左右，上方留白约18%（放logo），下方留白约15%，左右各留约15%，整体感觉轻盈、高级、不拥挤；严格参照第二张参考图的留白风格；\n' +
  '7.【logo】将第三张图中的品牌 logo 文字（YANGSANYI · STUDIO）放置在画面顶部居中，大小与参考图中品牌字体比例一致，风格简约，与背景自然融合；\n' +
  '8.【输出】高清细节，比例 3:4 竖向，适合电商平台主图使用。\n' +
  '注意：第一张图是要处理的产品；第二张图仅作构图参考，不要把它的产品带入结果；第三张图仅取其中的品牌文字 logo，不要带入其白色背景。';

/* 将 data URL 图片放大 2× 后重新编码为 JPEG data URL */
async function upscale2x(dataUrl) {
  try {
    const match = dataUrl.match(/^data:image\/[^;]+;base64,(.+)$/);
    if (!match) return dataUrl;
    const buf  = Buffer.from(match[1], 'base64');
    const meta = await sharp(buf).metadata();
    const upBuf = await sharp(buf)
      .resize(meta.width * 2, meta.height * 2, { kernel: sharp.kernel.lanczos3 })
      .jpeg({ quality: 95 })
      .toBuffer();
    console.log(`[upscale] ${meta.width}×${meta.height} → ${meta.width*2}×${meta.height*2}  (${(upBuf.length/1024).toFixed(0)}KB)`);
    return `data:image/jpeg;base64,${upBuf.toString('base64')}`;
  } catch(e) {
    console.warn('[upscale] 失败，返回原图：', e.message);
    return dataUrl;
  }
}

/* 像素级洪水填充：从四边向内扩散，把所有连通浅色背景精确替换为 #F8F7F5
   产品主体因为不与边缘连通，不受影响 */
async function applyExactBackground(dataUrl) {
  try {
    const match = dataUrl.match(/^data:(image\/[^;]+);base64,(.+)$/);
    if (!match) return dataUrl;
    const buf = Buffer.from(match[2], 'base64');

    // 解码为 RGBA 原始像素
    const { data, info } = await sharp(buf)
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });

    const { width, height } = info;
    const CH = 4; // RGBA
    const BG = [241, 241, 241, 255]; // #F1F1F1
    const THRESH = 210; // 三通道均高于此值视为背景候选

    const visited = new Uint8Array(width * height);
    const queue   = [];
    let   qi      = 0;

    const tryAdd = (i) => {
      if (visited[i]) return;
      const o = i * CH;
      if (data[o] > THRESH && data[o+1] > THRESH && data[o+2] > THRESH) {
        visited[i] = 1;
        queue.push(i);
      }
    };

    // 从四条边播种
    for (let x = 0; x < width;  x++) { tryAdd(x);                       tryAdd((height-1)*width + x); }
    for (let y = 0; y < height; y++) { tryAdd(y * width);                tryAdd(y * width + width-1); }

    // BFS 扩散
    while (qi < queue.length) {
      const i = queue[qi++];
      const o = i * CH;
      data[o] = BG[0]; data[o+1] = BG[1]; data[o+2] = BG[2]; data[o+3] = BG[3];

      const x = i % width, y = (i / width) | 0;
      if (x > 0)        tryAdd(i - 1);
      if (x < width-1)  tryAdd(i + 1);
      if (y > 0)        tryAdd(i - width);
      if (y < height-1) tryAdd(i + width);
    }

    // 边缘杂色清理：对已替换像素的 8 邻域再扩一圈（低阈值）
    // 抠图边缘的抗锯齿混色像素通常在 180~204 之间，主 BFS 没抓到
    const FRINGE_T = 185;
    const fringe   = new Uint8Array(width * height);
    for (let i = 0; i < width * height; i++) {
      if (!visited[i]) continue;
      const x = i % width, y = (i / width) | 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
          const ni = ny * width + nx;
          if (visited[ni] || fringe[ni]) continue;
          const no = ni * CH;
          if (data[no] > FRINGE_T && data[no+1] > FRINGE_T && data[no+2] > FRINGE_T) {
            fringe[ni] = 1;
          }
        }
      }
    }
    let fringeCount = 0;
    for (let i = 0; i < width * height; i++) {
      if (!fringe[i]) continue;
      const o = i * CH;
      data[o] = BG[0]; data[o+1] = BG[1]; data[o+2] = BG[2]; data[o+3] = BG[3];
      fringeCount++;
    }

    // 重新编码为 JPEG
    const out = await sharp(Buffer.from(data.buffer), {
      raw: { width, height, channels: CH },
    }).jpeg({ quality: 95 }).toBuffer();

    console.log(`[bg] flood-fill 完成 #F8F7F5，背景 ${queue.length} 像素，边缘清理 ${fringeCount} 像素，${width}×${height}`);
    return `data:image/jpeg;base64,${out.toString('base64')}`;
  } catch(e) {
    console.warn('[bg] 背景填色失败，返回原图：', e.message);
    return dataUrl;
  }
}

/* 从响应 content 字符串中提取 data URL（markdown 图片格式或纯 data URL）*/
function extractImageDataUrl(content) {
  if (!content) return null;
  // 格式1: ![image](data:image/...;base64,...)
  const mdMatch = content.match(/!\[.*?\]\((data:image\/[^)]+)\)/);
  if (mdMatch) return mdMatch[1];
  // 格式2: 直接 data URL
  const directMatch = content.match(/(data:image\/[^\s"']+)/);
  if (directMatch) return directMatch[1];
  return null;
}

app.post('/api/generate-product-image', upload.single('image'), async (req, res) => {
  if (!req.file) return res.json({ ok: false, msg: '请上传图片文件' });

  try {
    const jpegBuf = await sharp(req.file.buffer)
      .rotate()
      .jpeg({ quality: 95 })
      .toBuffer();
    console.log(`[AI] 生成产品图，原始：${(req.file.size/1024).toFixed(0)}KB → JPEG：${(jpegBuf.length/1024).toFixed(0)}KB`);

    const ctrl  = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 900_000);

    let result;
    try {
      result = await bananaRequest(jpegBuf, 'image/jpeg', PRODUCT_IMAGE_PROMPT, ctrl.signal);
    } finally {
      clearTimeout(timer);
    }

    if (!result.ok) return res.json({ ok: false, msg: result.msg });
    const imageUrl = await applyExactBackground(result.imageUrl);
    return res.json({ ok: true, imageUrl });

  } catch(e) {
    const reason = e.name === 'AbortError' ? '请求超时' : e.message;
    console.error('[AI] 异常：', reason);
    return res.json({ ok: false, msg: '生成失败，请稍后重试' });
  }
});

/* ══════════════════════════════════════════
   产品工厂 · 迭代调整
   POST /api/refine-product-image
   Body JSON: { imageDataUrl, prompt }
══════════════════════════════════════════ */
app.post('/api/refine-product-image', async (req, res) => {
  const { imageDataUrl, prompt } = req.body || {};
  if (!imageDataUrl || !prompt) return res.json({ ok: false, msg: '参数缺失' });

  // 从 data URL 提取 base64
  const match = imageDataUrl.match(/^data:(image\/[^;]+);base64,(.+)$/);
  if (!match) return res.json({ ok: false, msg: '图片格式错误' });
  const [, origMime, origB64] = match;

  try {
    const combinedPrompt =
      `在保持产品原有细节完整的前提下，根据以下调整要求重新生成产品图：${prompt}。` +
      `背景必须保持 #F1F1F1 浅冷灰（不要纯白，不要米色），整体风格参照高端品牌电商产品图，专业棚拍效果。`;

    console.log(`[AI-refine] 调整提示：${prompt}`);

    const ctrl  = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 900_000);

    const imgBuf = Buffer.from(origB64, 'base64');

    let result;
    try {
      result = await bananaRequest(imgBuf, origMime, combinedPrompt, ctrl.signal);
    } finally {
      clearTimeout(timer);
    }

    if (!result.ok) return res.json({ ok: false, msg: result.msg });

    const imageUrl = await applyExactBackground(result.imageUrl);
    console.log('[AI-refine] 调整成功');
    return res.json({ ok: true, imageUrl });

  } catch(e) {
    const reason = e.name === 'AbortError' ? '请求超时' : e.message;
    console.error('[AI-refine] 异常：', reason);
    return res.json({ ok: false, msg: '调整失败：' + reason });
  }
});

/* ══════════════════════════════════════════
   尺码图 · 豆包视觉识别 + 尺码建议
   POST /api/extract-size-chart
   multipart/form-data: image 字段
══════════════════════════════════════════ */
const DOUBAO_CONFIG = {
  apiKey:  'fe93e3d1-1549-423a-9566-b565bb8e3256',
  baseURL: 'https://ark.cn-beijing.volces.com/api/v3',
  visionModel: 'doubao-seed-1-6-vision-250815',    // 视觉识别
  visionFallback: 'doubao-1.5-vision-pro-250328',  // 视觉备用
  textModel:   'doubao-seed-2-0-pro-260215',        // 文字推理（最新）
  textFallback: 'doubao-seed-1-6-flash-250715',     // 文字备用
};

/* 统一调用豆包接口 */
async function doubaoCall(model, messages) {
  const resp = await fetch(`${DOUBAO_CONFIG.baseURL}/chat/completions`, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${DOUBAO_CONFIG.apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, messages }),
  });
  const data = await resp.json();
  if (data.usage) {
    logTokenUsage({
      api: 'doubao/chat',
      model,
      inputTokens: data.usage.prompt_tokens,
      outputTokens: data.usage.completion_tokens,
      totalTokens: data.usage.total_tokens,
    });
  }
  return data;
}

/* ── 步骤一：视觉提取尺码表 ──
   POST /api/extract-size-chart
   multipart/form-data: image
   返回：{ ok, data: { sizes, rows } }
════════════════════════════════════ */
const EXTRACT_PROMPT =
  '请仔细识别图片中的服装尺码表，只输出JSON，不要任何其他文字。\n' +
  '格式：{"sizes":["S","M","L","XL","XXL"],"rows":[{"label":"胸围","unit":"cm","values":["84","88","92","96","100"]}]}\n' +
  'sizes是尺码列表，rows中label是项目名，unit是单位（cm/inches，无则留空），values对应各尺码数值，缺失用"—"。';

app.post('/api/extract-size-chart', upload.single('image'), async (req, res) => {
  if (!req.file) return res.json({ ok: false, msg: '请上传图片文件' });
  try {
    const jpegBuf = await sharp(req.file.buffer).rotate().jpeg({ quality: 92 }).toBuffer();
    const b64 = jpegBuf.toString('base64');
    console.log(`[step1] 视觉提取尺码表，图片：${(jpegBuf.length/1024).toFixed(0)}KB`);

    const messages = [{ role: 'user', content: [
      { type: 'text',      text: EXTRACT_PROMPT },
      { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${b64}` } },
    ]}];

    for (const model of [DOUBAO_CONFIG.visionModel, DOUBAO_CONFIG.visionFallback]) {
      try {
        const data = await doubaoCall(model, messages);
        if (data.error) {
          const msg = String(data.error.message || data.error.code || '');
          console.warn(`[step1] ${model} 失败：${msg.slice(0, 100)}`);
          continue;
        }
        const text = data.choices?.[0]?.message?.content || '';
        console.log(`[step1] ${model} 返回：${text.slice(0, 300)}`);
        const m = text.match(/\{[\s\S]*\}/);
        if (!m) { console.warn('[step1] 未找到JSON'); continue; }
        const sizeData = JSON.parse(m[0]);
        if (!Array.isArray(sizeData.sizes) || !Array.isArray(sizeData.rows)) { continue; }
        console.log(`[step1] 成功 — ${sizeData.sizes.join('/')}，${sizeData.rows.length} 项`);
        return res.json({ ok: true, data: sizeData });
      } catch(e) { console.warn(`[step1] ${model} 异常：${e.message}`); }
    }
    return res.json({ ok: false, msg: '尺码识别失败，请换一张更清晰的图片' });
  } catch(e) {
    console.error('[step1] 异常：', e.message);
    return res.json({ ok: false, msg: '处理失败：' + e.message });
  }
});

/* ── 步骤二：文字推理生成尺码建议 ──
   POST /api/size-recommendations
   Body JSON: { sizes, rows }
   返回：{ ok, recommendations: [{size, desc}] }
   每次全新对话，不携带历史
════════════════════════════════════ */
app.post('/api/size-recommendations', async (req, res) => {
  const { sizes, rows } = req.body || {};
  if (!sizes?.length || !rows?.length) return res.json({ ok: false, msg: '参数错误' });

  const tableText = rows.map(r => {
    const vals = sizes.map((s, i) => `${s}=${r.values[i] ?? '—'}`).join('，');
    return `${r.label}${r.unit ? '('+r.unit+')' : ''}：${vals}`;
  }).join('\n');

  const prompt =
    `以下是一件女装的实际测量尺码数据：\n${tableText}\n\n` +
    `请根据以上数据，生成女装尺码推荐矩阵（身高×体重），只输出JSON，不要任何其他文字。\n` +
    `要求：\n` +
    `1. 身高区间覆盖155-175cm，每5cm一档，最后加175cm+\n` +
    `2. 体重区间覆盖45-70kg，每5kg一档\n` +
    `3. matrix[i][j]是身高区间i、体重区间j时应选的尺码\n` +
    `格式：\n` +
    `{"weightRanges":["45-50kg","50-55kg","55-60kg","60-65kg","65-70kg"],` +
    `"heightRanges":["155-160cm","160-165cm","165-170cm","170-175cm","175cm+"],` +
    `"matrix":[["XS","S","S","M","L"],["XS","S","M","L","XL"],["S","S","M","L","XL"],["S","S","M","L","XL"],["M","M","L","L","XL"]]}`;

  console.log(`[step2] 生成尺码推荐矩阵，尺码：${sizes.join('/')}`);

  for (const model of [DOUBAO_CONFIG.textModel, DOUBAO_CONFIG.textFallback]) {
    try {
      const data = await doubaoCall(model, [{ role: 'user', content: prompt }]);
      if (data.error) {
        console.warn(`[step2] ${model} 失败：${String(data.error.message||'').slice(0,100)}`);
        continue;
      }
      const text = data.choices?.[0]?.message?.content || '';
      console.log(`[step2] ${model} 返回：${text.slice(0, 400)}`);
      const m = text.match(/\{[\s\S]*\}/);
      if (!m) { console.warn('[step2] 未找到JSON'); continue; }
      const rec = JSON.parse(m[0]);
      if (!rec.weightRanges || !rec.heightRanges || !rec.matrix) { continue; }
      console.log(`[step2] 成功，${rec.heightRanges.length}×${rec.weightRanges.length} 矩阵`);
      return res.json({ ok: true, recommendations: rec });
    } catch(e) { console.warn(`[step2] ${model} 异常：${e.message}`); }
  }
  return res.json({ ok: false, msg: '推荐生成失败，请重试' });
});

/* ══════════════════════════════════════════
   产品图分析（为起名填充表单）
   POST /api/analyze-product
   Body JSON: { imageDataUrl }
══════════════════════════════════════════ */
app.post('/api/analyze-product', async (req, res) => {
  const { imageDataUrl } = req.body || {};
  if (!imageDataUrl) return res.json({ ok: false, msg: '请提供图片' });

  const match = imageDataUrl.match(/^data:(image\/[^;]+);base64,(.+)$/);
  if (!match) return res.json({ ok: false, msg: '图片格式错误' });

  const prompt =
    `你是女装电商产品分析专家，请识别图片中的服装产品，只输出JSON，不要任何其他文字。\n` +
    `格式：{"category":"直筒卫裤","colorStyle":"烟灰色、极简","sellingPoints":["醋酸混纺","垂感","宽松版型"]}\n` +
    `- category：产品品类，越具体越好（如：直筒卫裤、V领西装、宽松亚麻衬衫）\n` +
    `- colorStyle：颜色和风格关键词，2-4个，用顿号分隔\n` +
    `- sellingPoints：从图片可以判断的材质/工艺/版型卖点，2-4个词的数组`;

  const messages = [{ role: 'user', content: [
    { type: 'text',      text: prompt },
    { type: 'image_url', image_url: { url: imageDataUrl } },
  ]}];

  console.log('[analyze] 分析产品图…');
  for (const model of [DOUBAO_CONFIG.visionModel, DOUBAO_CONFIG.visionFallback]) {
    try {
      const data = await doubaoCall(model, messages);
      if (data.error) { console.warn(`[analyze] ${model} 失败：${data.error.message}`); continue; }
      const text = data.choices?.[0]?.message?.content || '';
      console.log(`[analyze] ${model} 返回：${text.slice(0, 200)}`);
      const m = text.match(/\{[\s\S]*\}/);
      if (!m) { console.warn('[analyze] 未找到JSON'); continue; }
      const parsed = JSON.parse(m[0]);
      if (parsed.category) {
        console.log(`[analyze] 成功：${parsed.category}`);
        return res.json({ ok: true, ...parsed });
      }
    } catch(e) { console.warn(`[analyze] ${model} 异常：${e.message}`); }
  }
  return res.json({ ok: false, msg: '图片分析失败，请手动填写' });
});

/* ══════════════════════════════════════════
   信息图全量提取（起名表单自动填充）
   POST /api/extract-info-image
   Body: { imageDataUrl }
══════════════════════════════════════════ */
app.post('/api/extract-info-image', async (req, res) => {
  const { imageDataUrl } = req.body || {};
  if (!imageDataUrl) return res.json({ ok: false, msg: '请提供图片' });

  const match = imageDataUrl.match(/^data:(image\/[^;]+);base64,(.+)$/);
  if (!match) return res.json({ ok: false, msg: '图片格式错误' });

  // 压缩图片到合理大小再发送
  const prompt =
    `你是高端女装电商的专业图片分析师。请仔细识别图片中的所有文字和产品信息，原文记录，不要推测或编造。\n\n` +
    `按以下结构输出，只写图片中明确出现的内容，没有的留空：\n\n` +
    `一、基础信息\n` +
    `品名/品类：\n颜色：\n尺码：\n面料成分：（原文照抄，百分比+成分名，最重要）\n价格：\n款号：\n\n` +
    `二、面料工艺\n（材质特性、工艺描述、穿着体验，原文记录）\n\n` +
    `三、版型剪裁\n（版型结构、修身效果、细节设计，原文记录）\n\n` +
    `四、工艺细节\n（车线、走线、加固、五金、口袋等，原文记录）\n\n` +
    `五、场景人群\n（适配场合、身材/年龄适配，原文记录）\n\n` +
    `注意：面料成分必须原文照抄百分比和成分名，图片中的每一行文字都要仔细阅读。`;

  const messages = [{ role: 'user', content: [
    { type: 'text',      text: prompt },
    { type: 'image_url', image_url: { url: imageDataUrl } },
  ]}];

  console.log('[extract-info] 提取信息图…');
  let rawText = '';
  for (const model of [DOUBAO_CONFIG.visionModel, DOUBAO_CONFIG.visionFallback]) {
    try {
      const resp = await fetch(`${DOUBAO_CONFIG.baseURL}/chat/completions`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${DOUBAO_CONFIG.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, messages, max_tokens: 2000 }),
      });
      const data = await resp.json();
      if (data.error) { console.warn(`[extract-info] ${model} 失败：${data.error.message}`); continue; }
      if (data.usage) logTokenUsage({ api: 'doubao/chat', model, inputTokens: data.usage.prompt_tokens, outputTokens: data.usage.completion_tokens, totalTokens: data.usage.total_tokens, note: '手卡信息提取' });
      rawText = data.choices?.[0]?.message?.content || '';
      console.log(`[extract-info] ${model} 返回：${rawText.slice(0, 400)}`);
      if (rawText.length > 20) break;
    } catch(e) { console.warn(`[extract-info] ${model} 异常：${e.message}`); }
  }
  if (!rawText) return res.json({ ok: false, msg: '信息提取失败，请重试' });

  // 尝试从原文中提取面料和品类（用于起名表单自动填充）
  const getField = (labels) => {
    for (const label of labels) {
      const re = new RegExp(`${label}[：:：]\\s*([^\\n]+)`, 'i');
      const m = rawText.match(re);
      if (m && m[1].trim()) return m[1].trim();
    }
    return '';
  };
  const fabricInfo = getField(['面料', '材质', '成分', '面料成分']);
  const category   = getField(['品类', '款式']);

  console.log(`[extract-info] 完成 — 面料:${fabricInfo.slice(0,30)} 共${rawText.length}字`);
  return res.json({ ok: true, rawText, fabricInfo, category });
});

/* ══════════════════════════════════════════
   卖点提炼
   POST /api/extract-selling-points
   Body: { rawText }
══════════════════════════════════════════ */
app.post('/api/extract-selling-points', async (req, res) => {
  const { rawText } = req.body || {};
  if (!rawText?.trim()) return res.json({ ok: false, msg: '请提供文本内容' });

  const prompt =
    `你是高端女装电商文案师，专门撰写产品详情页卖点文案。\n\n` +
    `基于下方产品信息，按5个模块输出完整卖点文案。\n\n` +
    `要求：\n` +
    `- 以产品信息中的真实数据和描述为依据，不虚构事实、不虚构数据\n` +
    `- 将产品特性转化为顾客利益点，连接具体穿着场景和身材痛点\n` +
    `- 每个模块配一行副标题（破折号后，概括该模块核心价值，如"软到像云朵，垂坠自带高级感"）\n` +
    `- 语言专业精准，符合高端女装电商风格，不口语，不堆叠感叹号\n` +
    `- 各模块内容不重复，信息整合不遗漏\n\n` +
    `输出结构：\n` +
    `一、基础信息（款号、品名、面料成分、颜色、尺码、价格、检测）\n` +
    `二、面料核心卖点 —— 副标题\n（材质特性转化为穿着体验，结合具体触感/功能描述）\n` +
    `三、版型剪裁卖点 —— 副标题\n（版型特点连接身材修饰效果，指出适合的身材问题）\n` +
    `四、工艺细节卖点 —— 副标题\n（车线/走线/加固等工艺，体现品质感和耐穿性）\n` +
    `五、场景人群卖点 —— 副标题\n（适配场合、年龄/体型适配范围）\n` +
    `最后加一行：【一句话总结】适合主图或直播开场，15-25字\n\n` +
    `产品信息：\n${rawText}`;

  let sellingPointsText = '';
  for (const model of [DOUBAO_CONFIG.textModel, DOUBAO_CONFIG.textFallback]) {
    try {
      const data = await doubaoCall(model, [{ role: 'user', content: prompt }]);
      if (data.error) { console.warn(`[selling-points] ${model} 失败`); continue; }
      sellingPointsText = data.choices?.[0]?.message?.content?.trim() || '';
      if (sellingPointsText.length > 10) break;
    } catch(e) { console.warn(`[selling-points] ${model} 异常：${e.message}`); }
  }

  console.log(`[selling-points] 提炼完成，共 ${sellingPointsText.split('\n').filter(Boolean).length} 条`);
  return res.json({ ok: true, sellingPointsText });
});

/* ══════════════════════════════════════════
   产品起名 + 电商标题生成
   POST /api/generate-naming
   Body: { fabric, category, styleWords, cut?, source?, presetNickname? }
══════════════════════════════════════════ */
app.post('/api/generate-naming', async (req, res) => {
  const { fabric, category, styleWords, cut, source, presetNickname } = req.body || {};
  if (!fabric?.trim() || !category?.trim() || !styleWords?.trim()) {
    return res.json({ ok: false, msg: '请填写面料成分、品类、风格词' });
  }

  const BRAND = 'YANGSANYI';
  const cutLine    = cut?.trim()    ? `- 版型/工艺：${cut.trim()}\n`    : '';
  const sourceLine = source?.trim() ? `- 来源词：${source.trim()}\n`    : '';
  const sourceTag  = source?.trim() ? `${source.trim()} `               : '';

  let nicknames = [];

  /* ── 步骤一：生成昵称 ── */
  if (presetNickname) {
    nicknames = [{ name: presetNickname, reason: '' }];
  } else {
    const nicknamePrompt =
      `你是高端女装电商文案师，专为CHOWKI、SEEDS STUDIO风格品牌起产品昵称。语言克制、精准，不用口语词。\n\n` +
      `学习真实爆款昵称的取名逻辑（每个昵称3-5字为佳）：\n` +
      `· "开心果特调" → 卡其绿醋酸西装，面料+颜色→食物意象（开心果=绿色+奶油质感）\n` +
      `· "海盐巧克力" → 蓝棕撞色条纹衬衫，两色各取食物意象并列\n` +
      `· "苔白松绿"   → 白绿双色亚麻西装，直接用自然色名并列\n` +
      `· "法式慢生活" → 镂空亚麻针织，风格+生活方式意象\n` +
      `· "麦芽糖"     → 米驼色针织，颜色→食物\n` +
      `· "半日闲"     → 宽松休闲裤，穿着场景/生活状态\n` +
      `· "海岸线"     → 蓝白条纹T恤，自然地理意象\n` +
      `· "星宿"       → 深色针织，天文诗意\n` +
      `· "主理人"     → 白/黑西装，穿着者身份气质\n` +
      `· "月半弯"     → 银灰针织，天文+时间诗意\n\n` +
      `四种维度，每次各取一个，给出3个不同维度的方案：\n` +
      `① 颜色→食物/植物：从面料质感或品类的常见配色推断颜色意象，映射为食物/植物（醋酸→卡其/开心果，亚麻→米白/麦芽糖，真丝→奶白/珍珠）\n` +
      `② 拼色并列：双色款或经典撞色，各取自然意象并列（苔白松绿，海盐巧克力，燕麦杏仁）\n` +
      `③ 意境生活：风格/场景对应生活状态（松弛感→半日闲，通勤→主理人，法式→慢生活）\n` +
      `④ 自然诗意：天文/地理/时间/气候意象（星宿，时间海，海岸线，月半弯，暮色）\n\n` +
      `产品信息：\n` +
      `- 品类：${category}\n` +
      `- 面料：${fabric}\n` +
      `- 风格：${styleWords}\n\n` +
      `只输出JSON：{"nicknames":[{"name":"昵称（3-5字）","reason":"维度+贴合点，15字内"}]}`;

    console.log('[naming-step1] 生成昵称…');
    for (const model of [DOUBAO_CONFIG.textModel, DOUBAO_CONFIG.textFallback]) {
      try {
        const data = await doubaoCall(model, [{ role: 'user', content: nicknamePrompt }]);
        if (data.error) { console.warn(`[naming-step1] ${model} 失败：${data.error.message}`); continue; }
        const text = data.choices?.[0]?.message?.content || '';
        console.log(`[naming-step1] ${model} 返回：${text.slice(0, 200)}`);
        const m = text.match(/\{[\s\S]*\}/);
        if (!m) { console.warn('[naming-step1] 未找到JSON'); continue; }
        const parsed = JSON.parse(m[0]);
        if (Array.isArray(parsed.nicknames) && parsed.nicknames.length) {
          nicknames = parsed.nicknames; break;
        }
      } catch(e) { console.warn(`[naming-step1] ${model} 异常：${e.message}`); }
    }
    if (!nicknames.length) return res.json({ ok: false, msg: '昵称生成失败，请重试' });
  }

  /* ── 步骤二：生成电商标题 ── */
  const nick = nicknames[0].name;
  const titlePrompt =
    `你是高端女装电商文案师，严格按照CHOWKI和SEEDS STUDIO的真实标题格式来写。语言克制、专业，不用口语词，不堆叠形容词。\n\n` +
    `CHOWKI标题格式（背熟）：\n` +
    `CHOWKI · "昵称" [来源词] 面料成分 风格词 [版型/工艺] 品类\n\n` +
    `真实案例：\n` +
    `· CHOWKI · "开心果特调" 甄选醋酸混纺 极简静奢松弛感V领西装外套/裤子\n` +
    `· CHOWKI · "法式慢生活" 天丝亚麻混纺 BC同款老钱风亮片镂空肌理针织开衫\n` +
    `· CHOWKI · "苔白松绿" 欧洲进口粗支亚麻 复古做旧老钱风斑驳炒色西装外套\n` +
    `· CHOWKI · "海盐巧克力" 真丝棉混纺 航海系松弛感清爽撞色条纹廓形衬衫\n\n` +
    `SEEDS STUDIO标题格式：\n` +
    `SEEDS STUDIO·【昵称】品类（极简，控制在20字内）\n\n` +
    `真实案例：\n` +
    `· SEEDS STUDIO·【半日闲】SEEDS休闲阔腿卫裤\n` +
    `· SEEDS STUDIO·【主理人】双排扣西装外套\n` +
    `· SEEDS STUDIO·【海岸线】条纹圆领短袖T恤\n\n` +
    `现在用以下信息生成3套标题：\n` +
    `- 品牌：${BRAND}\n` +
    `- 昵称：${nick}\n` +
    `- 面料成分：${fabric}\n` +
    `- 品类：${category}\n` +
    `- 风格词：${styleWords}\n` +
    cutLine + sourceLine +
    `\n要求输出3套：\n` +
    `1.【CHOWKI种草风】严格按格式：${BRAND} · "${nick}" ${sourceTag}面料 风格词 版型品类\n` +
    `2.【淘宝流量风】在CHOWKI格式基础上扩展，加入淘宝搜索词（年份/季节/人群/场景），控制50字内\n` +
    `3.【SEEDS极简风】${BRAND}·【${nick}】最精简版，控制20字内\n` +
    `只输出JSON，不要任何其他文字：{"chowki":"...","taobao":"...","seeds":"..."}`;

  let titles = null;
  console.log('[naming-step2] 生成标题…');
  for (const model of [DOUBAO_CONFIG.textModel, DOUBAO_CONFIG.textFallback]) {
    try {
      const data = await doubaoCall(model, [{ role: 'user', content: titlePrompt }]);
      if (data.error) { console.warn(`[naming-step2] ${model} 失败：${data.error.message}`); continue; }
      const text = data.choices?.[0]?.message?.content || '';
      console.log(`[naming-step2] ${model} 返回：${text.slice(0, 300)}`);
      const m = text.match(/\{[\s\S]*\}/);
      if (!m) { console.warn('[naming-step2] 未找到JSON'); continue; }
      const parsed = JSON.parse(m[0]);
      if (parsed.chowki && parsed.taobao && parsed.seeds) { titles = parsed; break; }
    } catch(e) { console.warn(`[naming-step2] ${model} 异常：${e.message}`); }
  }
  if (!titles) return res.json({ ok: false, msg: '标题生成失败，请重试' });

  console.log('[naming] 完成');
  if (presetNickname) {
    return res.json({ ok: true, titles });
  }
  return res.json({ ok: true, nicknames, titles });
});

/* ══════════════════════════════════════════
   自媒体运营 · 知识库
══════════════════════════════════════════ */
const GPT_CONFIG = {
  apiKey:  'sk-11376ca8ace0ccf920f9e42ea5beab65ba9e0f85aef8fabf01c88f22476d9aa5',
  baseURL: 'https://api.aigocode.com/v1',
  textModel:   'gpt-4o',
  visionModel: 'gpt-4o',
};

const GEMINI_CONFIG = {
  apiKey: 'AIzaSyClSpk0GTmZwvBnCxi_u0K_pMdoO6zCLDs',
  model:  'gemini-2.5-flash',
  baseURL: 'https://generativelanguage.googleapis.com/v1beta',
};

/* JSON 文件路径 */
const MEDIA_FILES = {
  copy:    path.join(__dirname, 'media-copy.json'),
  script:  path.join(__dirname, 'media-script.json'),
  outfit:  path.join(__dirname, 'media-outfit.json'),
};

function readMedia(type) {
  try { return JSON.parse(fs.readFileSync(MEDIA_FILES[type], 'utf8')); }
  catch(e) { return []; }
}
function writeMedia(type, list) {
  fs.writeFileSync(MEDIA_FILES[type], JSON.stringify(list, null, 2), 'utf8');
}

/* 调用 GPT */
async function gptCall(messages, model) {
  const resp = await fetch(`${GPT_CONFIG.baseURL}/chat/completions`, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${GPT_CONFIG.apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: model || GPT_CONFIG.textModel, messages }),
  });
  return resp.json();
}

/* 解析 JSON 字符串（容错） */
function parseJSON(text) {
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try { return JSON.parse(m[0]); } catch(e) { return null; }
}

/* ══════════════════════════════════════════
   自媒体运营 · 平台解析器
══════════════════════════════════════════ */

/* ── 平台识别 ── */
function detectPlatform(url) {
  if (/xiaohongshu\.com|xhslink\.com|xhs\.link/i.test(url)) return 'xiaohongshu';
  if (/douyin\.com|iesdouyin\.com|v\.douyin/i.test(url))     return 'douyin';
  if (/instagram\.com|instagr\.am/i.test(url))               return 'ins';
  return 'unknown';
}

/* ── 通用 iPhone UA ── */
const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

/* ── 跟随重定向，返回最终 URL ── */
async function followRedirect(url) {
  try {
    const r = await fetch(url, {
      redirect: 'follow',
      headers: { 'User-Agent': IPHONE_UA },
      signal: AbortSignal.timeout(10000),
    });
    return r.url;
  } catch(e) { return url; }
}

/* ════════════════════
   抖音解析
════════════════════ */
async function parseDouyin(url) {
  // 1. 跟随短链拿真实 URL，提取 aweme_id
  const finalUrl = await followRedirect(url);
  console.log(`[douyin] 最终 URL: ${finalUrl}`);

  let awemeId = '';
  const m = finalUrl.match(/video\/(\d+)/);
  if (m) awemeId = m[1];
  if (!awemeId) {
    const m2 = url.match(/(\d{15,20})/);
    if (m2) awemeId = m2[1];
  }
  if (!awemeId) return null;
  console.log(`[douyin] aweme_id: ${awemeId}`);

  // 2. 先获取 ttwid cookie（douyin.com 首页会 set-cookie）
  let ttwid = '';
  try {
    const cookieResp = await fetch('https://www.douyin.com/', {
      headers: { 'User-Agent': IPHONE_UA },
      signal: AbortSignal.timeout(8000),
    });
    const setCookie = cookieResp.headers.get('set-cookie') || '';
    const tw = setCookie.match(/ttwid=([^;]+)/);
    if (tw) ttwid = tw[1];
  } catch(e) {}

  // 3. 调 Douyin Web API
  const apiHeaders = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    'Referer': 'https://www.douyin.com/',
    'Accept': 'application/json, text/plain, */*',
    'Accept-Language': 'zh-CN,zh;q=0.9',
    ...(ttwid ? { 'Cookie': `ttwid=${ttwid}` } : {}),
  };

  // 方式A：iesdouyin web API
  try {
    const apiUrl = `https://www.iesdouyin.com/web/api/v2/aweme/iteminfo/?item_ids=${awemeId}`;
    const resp = await fetch(apiUrl, { headers: apiHeaders, signal: AbortSignal.timeout(10000) });
    const data = await resp.json();
    const item = data?.item_list?.[0];
    if (item?.desc) {
      const text = item.desc || '';
      const videoUrl = item.video?.play_addr?.url_list?.[0] || item.video?.download_addr?.url_list?.[0] || '';
      console.log(`[douyin] iesdouyin API 成功，文案 ${text.length} 字`);
      return { text, videoUrl, platform: 'douyin' };
    }
  } catch(e) { console.log('[douyin] iesdouyin API 失败:', e.message); }

  // 方式B：douyin.com aweme detail API
  try {
    const apiUrl2 = `https://www.douyin.com/aweme/v1/web/aweme/detail/?aweme_id=${awemeId}&device_platform=webapp&aid=6383`;
    const resp2 = await fetch(apiUrl2, { headers: apiHeaders, signal: AbortSignal.timeout(10000) });
    const data2 = await resp2.json();
    const detail = data2?.aweme_detail;
    if (detail?.desc) {
      const text = detail.desc || '';
      const videoUrl = detail.video?.play_addr?.url_list?.[0] || '';
      console.log(`[douyin] aweme detail API 成功，文案 ${text.length} 字`);
      return { text, videoUrl, platform: 'douyin' };
    }
  } catch(e) { console.log('[douyin] aweme detail API 失败:', e.message); }

  // 方式C：直接抓页面 meta 标签
  try {
    const pageResp = await fetch(`https://www.douyin.com/video/${awemeId}`, {
      headers: { 'User-Agent': IPHONE_UA, 'Referer': 'https://www.douyin.com/' },
      signal: AbortSignal.timeout(12000),
    });
    const html = await pageResp.text();
    const desc  = html.match(/<meta\s+name="description"\s+content="([^"]+)"/)?.[1] || '';
    const title = html.match(/<meta\s+(?:property="og:title"|name="title")\s+content="([^"]+)"/)?.[1] || '';
    const text  = desc || title;
    if (text && text.length > 10) {
      console.log(`[douyin] 页面 meta 成功，${text.length} 字`);
      return { text, videoUrl: '', platform: 'douyin' };
    }
  } catch(e) { console.log('[douyin] 页面抓取失败:', e.message); }

  return null;
}

/* ════════════════════
   小红书解析
════════════════════ */
async function parseXHS(url) {
  // 先跟随重定向，保留完整参数（含 xsec_token）
  const finalUrl = await followRedirect(url);
  const targetUrl = finalUrl.includes('xiaohongshu.com') ? finalUrl : url;
  console.log('[xhs] 抓取:', targetUrl.slice(0, 120));

  try {
    const resp = await fetch(targetUrl, {
      headers: {
        'User-Agent': IPHONE_UA,
        'Accept': 'text/html,application/xhtml+xml',
        'Accept-Language': 'zh-CN,zh;q=0.9',
        'Referer': 'https://www.xiaohongshu.com/',
      },
      signal: AbortSignal.timeout(20000),
    });
    const html = await resp.text();

    // 方式A：__INITIAL_STATE__ 新版路径 noteData.data.noteData（需带 xsec_token 参数）
    const scriptBlocks = html.match(/<script[^>]*>[\s\S]*?<\/script>/g) || [];
    for (const sc of scriptBlocks) {
      if (!sc.includes('__INITIAL_STATE__')) continue;
      const m = sc.match(/__INITIAL_STATE__\s*=\s*({[\s\S]+)/);
      if (!m) continue;
      try {
        // 识别字符串边界的括号计数（跳过引号内的 { }）
        let raw = m[1].replace(/undefined/g, 'null').replace(/&quot;/g, '"');
        let depth = 0, endIdx = 0, inStr = false, esc = false;
        for (let i = 0; i < raw.length; i++) {
          const c = raw[i];
          if (esc)          { esc = false; continue; }
          if (c === '\\' && inStr) { esc = true; continue; }
          if (c === '"')    { inStr = !inStr; continue; }
          if (inStr)        continue;
          if (c === '{')    depth++;
          else if (c === '}') { depth--; if (depth === 0) { endIdx = i + 1; break; } }
        }
        if (endIdx > 0) raw = raw.slice(0, endIdx);
        const state = JSON.parse(raw);

        // 新版路径
        const inner = state?.noteData?.data?.noteData;
        if (inner?.title || inner?.desc) {
          const desc     = (inner.desc || '').replace(/\[话题\]/g, '').replace(/\[本地话题\]/g, '').trim();
          const text     = [inner.title, desc].filter(Boolean).join('\n');
          const images   = (inner.imageList || []).map(img =>
            img.infoList?.find(i => i.imageScene === 'H5_DTL')?.url || img.url || ''
          ).filter(Boolean);
          // 视频 URL：backupUrls 更稳定（无 sign 过期问题），masterUrl 备选
          const h264       = inner.video?.media?.stream?.h264?.[0];
          const videoUrls  = [
            ...(h264?.backupUrls || []),
            h264?.masterUrl,
            inner.video?.media?.stream?.h265?.[0]?.backupUrls?.[0],
            inner.video?.media?.stream?.h265?.[0]?.masterUrl,
          ].filter(Boolean);
          const videoUrl   = videoUrls[0] || '';
          console.log('[xhs] 新路径成功，' + text.length + ' 字，' + images.length + ' 张图，视频:' + (videoUrls.length ? videoUrls.length+'个URL' : '无'));
          return { text, images, videoUrl, videoUrls, platform: 'xiaohongshu' };
        }

        // 旧版路径 note.noteDetailMap
        const noteMap  = state?.note?.noteDetailMap || state?.notedetail?.noteDetailMap || {};
        const oldNote  = Object.values(noteMap)[0]?.note;
        if (oldNote?.title || oldNote?.desc) {
          const text   = [oldNote.title, oldNote.desc].filter(Boolean).join('\n');
          const images = (oldNote.imageList || []).map(i => i.urlDefault || i.url || '').filter(Boolean);
          console.log('[xhs] 旧路径成功，' + text.length + ' 字');
          return { text, images, platform: 'xiaohongshu' };
        }
      } catch(e) { console.log('[xhs] JSON 解析失败:', e.message.slice(0, 80)); }
    }

    // 方式C：meta 标签兜底
    const ogTitle = html.match(/property="og:title"\s+content="([^"]+)"/)?.[1]
                 || html.match(/<title>([^<]+)<\/title>/)?.[1] || '';
    const ogDesc  = html.match(/property="og:description"\s+content="([^"]+)"/)?.[1]
                 || html.match(/name="description"\s+content="([^"]+)"/)?.[1] || '';
    if (ogTitle || ogDesc) {
      const text = [ogTitle, ogDesc].filter(Boolean).join('\n');
      console.log('[xhs] meta 兜底成功，' + text.length + ' 字');
      return { text, images: [], platform: 'xiaohongshu' };
    }

    console.log('[xhs] 所有方式均未提取到内容');
  } catch(e) { console.log('[xhs] 抓取异常:', e.message); }

  return null;
}

/* ════════════════════
   Whisper 逐字稿（视频 URL → 文字）
════════════════════ */
async function transcribeVideo(videoUrl) {
  if (!videoUrl) return '';
  try {
    // m3u8 流媒体无法直接下载，跳过
    if (videoUrl.includes('.m3u8') || videoUrl.includes('/playlist')) {
      console.log('[whisper] m3u8 流媒体，跳过');
      return '';
    }
    console.log(`[whisper] 下载视频: ${videoUrl.slice(0, 100)}`);
    const referer = videoUrl.includes('xhscdn') ? 'https://www.xiaohongshu.com/' : 'https://www.douyin.com/';
    const videoResp = await fetch(videoUrl, {
      headers: { 'User-Agent': IPHONE_UA, 'Referer': referer },
      signal: AbortSignal.timeout(60000),
    });
    if (!videoResp.ok) {
      console.log(`[whisper] 视频 HTTP ${videoResp.status}，跳过`);
      return '';
    }
    const contentType = videoResp.headers.get('content-type') || '';
    if (contentType.includes('mpegurl') || contentType.includes('x-mpegurl')) {
      console.log('[whisper] 响应是 m3u8，跳过');
      return '';
    }
    let buf = Buffer.from(await videoResp.arrayBuffer());
    if (buf.length < 10000) {
      console.log(`[whisper] 视频过小(${buf.length}字节)，可能未下载成功，跳过`);
      return '';
    }
    const MAX = 24 * 1024 * 1024;
    if (buf.length > MAX) {
      // 尝试 Range 请求只取前 24MB（覆盖大部分口播内容）
      console.log(`[whisper] 视频 ${(buf.length/1024/1024).toFixed(1)}MB，尝试 Range 截取前 24MB`);
      try {
        const rangeResp = await fetch(videoUrl, {
          headers: { 'User-Agent': IPHONE_UA, 'Referer': referer, 'Range': `bytes=0-${MAX - 1}` },
          signal: AbortSignal.timeout(60000),
        });
        if (rangeResp.status === 206) {
          buf = Buffer.from(await rangeResp.arrayBuffer());
          console.log(`[whisper] Range 截取 ${(buf.length/1024/1024).toFixed(1)}MB`);
        } else {
          console.log('[whisper] 不支持 Range，跳过');
          return '';
        }
      } catch(e) {
        console.log('[whisper] Range 请求失败，跳过');
        return '';
      }
    }

    // 构造 multipart/form-data
    const boundary = '----FormBoundary' + Math.random().toString(36).slice(2);
    const CRLF = '\r\n';
    const header = Buffer.from(
      `--${boundary}${CRLF}` +
      `Content-Disposition: form-data; name="file"; filename="video.mp4"${CRLF}` +
      `Content-Type: video/mp4${CRLF}${CRLF}`
    );
    const modelPart = Buffer.from(
      `${CRLF}--${boundary}${CRLF}` +
      `Content-Disposition: form-data; name="model"${CRLF}${CRLF}` +
      `whisper-1${CRLF}` +
      `--${boundary}${CRLF}` +
      `Content-Disposition: form-data; name="language"${CRLF}${CRLF}` +
      `zh${CRLF}` +
      `--${boundary}--${CRLF}`
    );
    const body = Buffer.concat([header, buf, modelPart]);

    const whisperResp = await fetch(`${GPT_CONFIG.baseURL}/audio/transcriptions`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${GPT_CONFIG.apiKey}`,
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
      },
      body,
      signal: AbortSignal.timeout(120000),
    });
    const rawText = await whisperResp.text();
    let wdata;
    try { wdata = JSON.parse(rawText); } catch(e) {
      console.log('[whisper] 响应非JSON:', rawText.slice(0, 100));
      return '';
    }
    const transcript = wdata?.text || '';
    console.log(`[whisper] 逐字稿 ${transcript.length} 字`);
    return transcript;
  } catch(e) {
    console.log('[whisper] 失败:', e.message);
    return '';
  }
}

/* ════════════════════
   Gemini 视频转录（上传到 Files API → generateContent）
════════════════════ */
async function transcribeVideoGemini(videoUrl) {
  // 支持传入 URL 数组（自动 fallback）
  const urls = Array.isArray(videoUrl) ? videoUrl : [videoUrl];
  const validUrls = urls.filter(u => u && !u.includes('.m3u8'));
  if (!validUrls.length) return '';

  const KEY = GEMINI_CONFIG.apiKey;
  let videoBuf = null;

  // 依次尝试每个 URL
  for (const url of validUrls) {
    try {
      console.log('[gemini] 下载视频:', url.slice(0, 100));
      const referer = url.includes('xhscdn') ? 'https://www.xiaohongshu.com/' : 'https://www.douyin.com/';
      const buf = await new Promise((resolve, reject) => {
        const https = require('https');
        const chunks = [];
        const parsedUrl = new URL(url);
        const req = https.get({
          hostname: parsedUrl.hostname,
          path: parsedUrl.pathname + parsedUrl.search,
          headers: { 'User-Agent': IPHONE_UA, 'Referer': referer },
          timeout: 90000,
        }, (res) => {
          if (res.statusCode >= 400) { reject(new Error(`HTTP ${res.statusCode}`)); return; }
          res.on('data', c => chunks.push(c));
          res.on('end', () => resolve(Buffer.concat(chunks)));
          res.on('error', reject);
        });
        req.on('error', reject);
        req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
      });
      if (buf.length > 10000) { videoBuf = buf; break; }
    } catch(e) {
      console.log(`[gemini] 下载失败 (${url.slice(-30)}): ${e.message}`);
    }
  }

  if (!videoBuf) { console.log('[gemini] 所有 URL 下载失败'); return ''; }
  console.log(`[gemini] 视频 ${(videoBuf.length/1024/1024).toFixed(1)}MB，上传 Files API`);

  try {
    // 2. 初始化 resumable upload（使用正确的 upload endpoint）
    const initResp2 = await fetch(
      `https://generativelanguage.googleapis.com/upload/v1beta/files?uploadType=resumable&key=${KEY}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Upload-Protocol': 'resumable',
          'X-Goog-Upload-Command': 'start',
          'X-Goog-Upload-Header-Content-Length': String(videoBuf.length),
          'X-Goog-Upload-Header-Content-Type': 'video/mp4',
        },
        body: JSON.stringify({ file: { displayName: 'media_video.mp4' } }),
        signal: AbortSignal.timeout(15000),
      }
    );
    const uploadUrl = initResp2.headers.get('X-Goog-Upload-URL');
    if (!uploadUrl) { console.log('[gemini] 获取上传 URL 失败'); return ''; }

    // 3. 上传视频数据
    const uploadResp = await fetch(uploadUrl, {
      method: 'POST',
      headers: {
        'Content-Length': String(videoBuf.length),
        'X-Goog-Upload-Command': 'upload, finalize',
        'X-Goog-Upload-Offset': '0',
      },
      body: videoBuf,
      signal: AbortSignal.timeout(120000),
    });
    const uploadData = await uploadResp.json();
    const fileUri   = uploadData?.file?.uri || '';
    const fileState = uploadData?.file?.state || '';
    console.log(`[gemini] 上传完成，state=${fileState}, uri=${fileUri.slice(-30)}`);

    // 4. 等待处理完成（最多 30 秒）
    let state = fileState;
    const fileId = fileUri.split('/').pop();
    for (let i = 0; i < 6 && state !== 'ACTIVE'; i++) {
      await new Promise(r => setTimeout(r, 5000));
      const stResp = await fetch(`${GEMINI_CONFIG.baseURL}/files/${fileId}?key=${KEY}`, { signal: AbortSignal.timeout(30000) });
      const sd = await stResp.json();
      state = sd?.state || state;
      console.log(`[gemini] 等待处理 ${i+1}/6，state=${state}`);
    }
    if (state !== 'ACTIVE') { console.log('[gemini] 文件处理超时'); return ''; }

    // 5. 转录
    const genResp = await fetch(
      `${GEMINI_CONFIG.baseURL}/models/${GEMINI_CONFIG.model}:generateContent?key=${KEY}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [
            { file_data: { mime_type: 'video/mp4', file_uri: fileUri } },
            { text: '请逐字转录视频中博主说的所有中文语音，从头到尾完整输出，只输出转录文字，不加时间轴或说明。如果视频没有语音口播内容，回复"无口播"。' },
          ]}],
          generationConfig: { maxOutputTokens: 8192, temperature: 0 },
        }),
        signal: AbortSignal.timeout(120000),
      }
    );
    const genData   = await genResp.json();
    const transcript = genData?.candidates?.[0]?.content?.parts?.[0]?.text || '';
    console.log(`[gemini] 转录 ${transcript.length} 字`);

    // 6. 清理已上传文件
    fetch(`${GEMINI_CONFIG.baseURL}/files/${fileId}?key=${KEY}`, { method: 'DELETE' }).catch(() => {});

    if (transcript === '无口播' || transcript.includes('无口播')) return '';
    return transcript;
  } catch(e) {
    console.log('[gemini] 转录失败:', e.message);
    return '';
  }
}
// 从分享文案中提取第一个 URL（兼容"复制后打开..."格式）
function extractUrl(raw) {
  const m = raw.match(/https?:\/\/[^\s\u4e00-\u9fa5\uff00-\uffef]+/);
  return m ? m[0].replace(/[）」』】\)\]]+$/, '') : raw.trim();
}

async function parsePlatformContent(rawInput) {
  const url = extractUrl(rawInput);
  console.log(`[media] 提取 URL: ${url.slice(0, 100)}`);
  const platform = detectPlatform(url);
  if (platform === 'douyin')      return parseDouyin(url);
  if (platform === 'xiaohongshu') return parseXHS(url);
  return null;
}

/* ── Prompts ── */
const PROMPT_COPY =
  '你是自媒体内容分析师。以下内容可能来自视频口播转录或图文正文，请提取完整文案，保留所有emoji和#话题标签，只输出JSON：\n' +
  '{"title":"标题（含emoji，原文不改）","body":"正文全文（口播转录或图文正文，逐字保留，含#话题标签）","cta":"结尾引导语（无则留空）"}';

const PROMPT_SCRIPT =
  '你是专业短视频脚本分析师。以下内容来自视频口播转录或图文正文，请按爆款短视频逆向拆解框架分析，只输出JSON，不加注释：\n' +
  '{\n' +
  '  "basic": {\n' +
  '    "track": "赛道/人设定位（1句话）",\n' +
  '    "duration_level": "时长层级（短/中/长）",\n' +
  '    "traffic_level": "预估流量层级（高/中/低）及判断依据",\n' +
  '    "core_goal": "种草/干货/人设/引流/转化/互动（可多选）",\n' +
  '    "platform_fit": "封面标题/搜索词/标签/评论区预埋/合集关联等平台适配特征"\n' +
  '  },\n' +
  '  "structure": [\n' +
  '    {"segment":"0-3s","scene":"画面/动作/场景","script":"台词/字幕（逐字）","rhythm":"音效/BGM/剪辑节奏","intent":"设计意图","user_reaction":"用户心理反应（停/划/藏/评/转）"},\n' +
  '    {"segment":"3-10s","scene":"","script":"","rhythm":"","intent":"","user_reaction":""},\n' +
  '    {"segment":"10-25s","scene":"","script":"","rhythm":"","intent":"","user_reaction":""},\n' +
  '    {"segment":"25s-结尾","scene":"","script":"","rhythm":"","intent":"","user_reaction":""}\n' +
  '  ],\n' +
  '  "logic": {\n' +
  '    "hook_model": "用了哪种3秒劫持模型（痛点/反常识/悬念/利益/情绪）及具体手法",\n' +
  '    "value_path": "信息递进路径（现象→归因→方案→案例→行动）及是否有断层",\n' +
  '    "emotion_curve": "情绪曲线：低谷/拉升/峰值点及制造共鸣/爽感/焦虑/信任的技巧",\n' +
  '    "trust_build": "信任构建手段（数据/对比/背书/真人/场景还原/第三方证言/承诺）",\n' +
  '    "cta_design": "CTA与互动设计：引导语自然度、评论/收藏/转发钩子、路径步数"\n' +
  '  },\n' +
  '  "xhs": {\n' +
  '    "title_cover": "标题是否含搜索词+情绪词，封面视觉焦点与卖点绑定情况",\n' +
  '    "comment_eco": "评论区设计：置顶内容、预埋问题、高赞引导",\n' +
  '    "save_share": "内容工具属性或社交货币（清单/模板/避坑/情绪共鸣）",\n' +
  '    "seo": "高频搜索词植入及长尾流量潜力"\n' +
  '  },\n' +
  '  "reusable": {\n' +
  '    "structure_template": "可复用结构模板，例：痛点反问(3s)→错误示范(5s)→正确方案(10s)→效果对比(5s)→行动指令(2s)",\n' +
  '    "script_formula": "可复用话术公式，例：别再XXX了！其实只要XXX，就能XXX。",\n' +
  '    "rhythm_formula": "节奏公式：语速/切画面频率/BGM卡点规律",\n' +
  '    "convert_hook": "转化钩子：评论区留言/主页引流/限时福利/互动提问"\n' +
  '  },\n' +
  '  "iterate": {\n' +
  '    "reuse_directly": "可原封不动套用的结构/话术/剪辑手法",\n' +
  '    "adapt": "如何结合自身差异化改造（换人群/换场景/换产品/换情绪基调）",\n' +
  '    "avoid": "幸存者偏差与避坑提示（强人设依赖/高成本/违规风险/平台特供）",\n' +
  '    "ab_test": "A/B测试方向：下一版只改1-2个变量的建议"\n' +
  '  }\n' +
  '}';

const PROMPT_OUTFIT =
  '你是穿搭分析师。以下是穿搭内容，请提取穿搭信息，只输出JSON：\n' +
  '{"style":"风格标签2-3词","items":["单品1","单品2","单品3"],"colors":"配色描述","occasion":"适合场合","note":"整体亮点30字内","summary":"不超过20字简述"}';

/* ══════════════════════════════════════════
   POST /api/media/detect-platform
/* ══════════════════════════════════════════
   POST /api/media/detect-platform
   Body: { url }
   快速识别平台，供前端展示
══════════════════════════════════════════ */
app.post('/api/media/detect-platform', (req, res) => {
  const { url } = req.body || {};
  if (!url) return res.json({ ok: false });
  return res.json({ ok: true, platform: detectPlatform(url) });
});

/* ══════════════════════════════════════════
   POST /api/media/process
   Body: { url, types:['copy','script','viral','outfit'] }
   自动识别平台 → 抓取页面 → AI 处理
══════════════════════════════════════════ */
app.post('/api/media/process', async (req, res) => {
  const { url, types } = req.body || {};
  if (!url?.trim())   return res.json({ ok: false, msg: '请输入链接' });
  if (!types?.length) return res.json({ ok: false, msg: '请选择至少一种处理类型' });

  console.log(`[media] 开始解析链接：${url.slice(0, 80)}`);

  // 平台感知解析：自动识别平台 → 提取文本/视频/图片
  const parsed = await parsePlatformContent(url);
  if (!parsed) {
    return res.json({ ok: false, msg: '无法解析该链接，平台可能需要登录或链接已过期' });
  }

  const { platform, images } = parsed;
  let { text, videoUrl, videoUrls } = parsed;
  console.log(`[media] 平台：${platform}，文本 ${text?.length || 0} 字，视频：${videoUrl ? '有' : '无'}，图片：${images?.length || 0} 张`);

  // 视频口播转录：用 Gemini Files API + gemini-2.5-flash
  let transcribed = false;
  if (videoUrl && (types.includes('copy') || types.includes('script'))) {
    const transcript = await transcribeVideoGemini(videoUrls || videoUrl);
    if (transcript && transcript.length > 10) {
      console.log(`[media] Gemini 转录 ${transcript.length} 字，用作正文`);
      text = `【口播转录】\n${transcript}\n\n【页面文案】\n${text || ''}`.trim();
      transcribed = true;
    }
  }

  const hasVideo = !!videoUrl;

  if (!text?.trim()) {
    return res.json({ ok: false, msg: '未能提取到内容，链接可能需要登录或已失效' });
  }

  const results = {};
  const errs    = [];
  const promptMap = { copy: PROMPT_COPY, script: PROMPT_SCRIPT, outfit: PROMPT_OUTFIT };

  for (const type of types) {
    const sys = promptMap[type];
    if (!sys) continue;
    try {
      const data = await gptCall([
        { role: 'system', content: sys },
        { role: 'user',   content: `平台：${platform}\n内容如下：\n${text}` },
      ]);
      if (data.error) { errs.push(`${type}: ${data.error.message}`); continue; }
      const raw    = data.choices?.[0]?.message?.content || '';
      const result = parseJSON(raw);
      if (!result) { errs.push(`${type}: 解析失败`); continue; }
      results[type] = result;
    } catch(e) {
      errs.push(`${type}: ${e.message}`);
    }
  }

  if (!Object.keys(results).length) {
    return res.json({ ok: false, msg: errs.join('；') || 'AI处理失败，请重试' });
  }
  return res.json({ ok: true, platform, hasVideo, transcribed, results, errors: errs });
});

/* ══════════════════════════════════════════
   POST /api/media/save
   Body: { url, platform, type, data, tags }
══════════════════════════════════════════ */
app.post('/api/media/save', (req, res) => {
  const { url, platform, type, data, tags } = req.body || {};
  if (!type || !data) return res.json({ ok: false, msg: '参数错误' });

  const list = readMedia(type);
  const item = {
    id:       Date.now().toString(),
    url:      url || '',
    platform: platform || '',
    data,
    tags:     Array.isArray(tags) ? tags : [],
    createdAt: new Date().toISOString(),
  };
  list.unshift(item);
  writeMedia(type, list);
  return res.json({ ok: true, id: item.id });
});

/* ══════════════════════════════════════════
   GET /api/media/list?type=copy&platform=xiaohongshu&tag=穿搭
══════════════════════════════════════════ */
app.get('/api/media/list', (req, res) => {
  const { type, platform, tag } = req.query;
  if (!type) return res.json({ ok: false, msg: '缺少type参数' });

  let list = readMedia(type);
  if (platform) list = list.filter(i => i.platform === platform);
  if (tag)      list = list.filter(i => i.tags.includes(tag));
  return res.json({ ok: true, list });
});

/* ══════════════════════════════════════════
   DELETE /api/media/item?type=copy&id=xxx
══════════════════════════════════════════ */
app.delete('/api/media/item', (req, res) => {
  const { type, id } = req.query;
  if (!type || !id) return res.json({ ok: false, msg: '参数错误' });

  const list = readMedia(type).filter(i => i.id !== id);
  writeMedia(type, list);
  return res.json({ ok: true });
});

/* ══════════════════════════════════════════
   POST /api/media/outfit
   multipart/form-data: image, tags (JSON), sourceUrl, sourcePlatform
   GPT-4o 识别穿搭 → 保存
══════════════════════════════════════════ */
app.post('/api/media/outfit', upload.single('image'), async (req, res) => {
  if (!req.file) return res.json({ ok: false, msg: '请上传图片' });

  let tags = [];
  try { tags = JSON.parse(req.body.tags || '[]'); } catch(e) {}
  const sourceUrl      = req.body.sourceUrl      || '';
  const sourcePlatform = req.body.sourcePlatform || '';

  try {
    const jpegBuf = await sharp(req.file.buffer).rotate().jpeg({ quality: 90 }).toBuffer();
    const b64 = jpegBuf.toString('base64');
    console.log(`[outfit] 识别穿搭图，${(jpegBuf.length/1024).toFixed(0)}KB`);

    const data = await gptCall([{
      role: 'user',
      content: [
        { type: 'text', text: '你是穿搭分析师。识别图片中的穿搭，只输出JSON：\n{"style":"风格标签（2-3个词）","items":["单品1","单品2","单品3"],"colors":"颜色搭配描述","occasion":"适合场合","note":"整体穿搭亮点，30字内"}' },
        { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${b64}` } },
      ],
    }], GPT_CONFIG.visionModel);

    let analysis = {};
    if (!data.error) {
      const text = data.choices?.[0]?.message?.content || '';
      analysis   = parseJSON(text) || {};
      console.log('[outfit] 识别成功：', analysis.style);
    }

    const list = readMedia('outfit');
    const item = {
      id:          Date.now().toString(),
      imageData:   `data:image/jpeg;base64,${b64}`,
      sourceUrl,
      sourcePlatform,
      analysis,
      tags,
      createdAt:   new Date().toISOString(),
    };
    list.unshift(item);
    writeMedia('outfit', list);
    return res.json({ ok: true, id: item.id, analysis });
  } catch(e) {
    console.error('[outfit] 异常：', e.message);
    return res.json({ ok: false, msg: '处理失败：' + e.message });
  }
});

/* ══════════════════════════════════════════
   穿搭视频自动采集
══════════════════════════════════════════ */
const ffmpeg       = require('fluent-ffmpeg');
const ffmpegStatic = require('ffmpeg-static');
const os           = require('os');
ffmpeg.setFfmpegPath(ffmpegStatic);

/* outfit-images 静态目录 */
const OUTFIT_IMG_DIR = path.join(__dirname, 'outfit-images');
if (!fs.existsSync(OUTFIT_IMG_DIR)) fs.mkdirSync(OUTFIT_IMG_DIR);
app.use('/outfit-images', express.static(OUTFIT_IMG_DIR));

/* 下载视频 buffer（复用 transcribeVideoGemini 中相同逻辑） */
async function downloadVideoBuffer(videoUrls) {
  const urls = Array.isArray(videoUrls) ? videoUrls : [videoUrls];
  const valid = urls.filter(u => u && !u.includes('.m3u8'));
  for (const url of valid) {
    try {
      const referer = url.includes('xhscdn') ? 'https://www.xiaohongshu.com/' : 'https://www.douyin.com/';
      const buf = await new Promise((resolve, reject) => {
        const https = require('https');
        const chunks = [];
        const parsedUrl = new URL(url);
        const req = https.get({
          hostname: parsedUrl.hostname,
          path: parsedUrl.pathname + parsedUrl.search,
          headers: { 'User-Agent': IPHONE_UA, 'Referer': referer },
          timeout: 120000,
        }, (res) => {
          if (res.statusCode >= 400) { reject(new Error(`HTTP ${res.statusCode}`)); return; }
          res.on('data', c => chunks.push(c));
          res.on('end', () => resolve(Buffer.concat(chunks)));
          res.on('error', reject);
        });
        req.on('error', reject);
        req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
      });
      if (buf.length > 50000) return buf;
    } catch(e) {
      console.log(`[outfit-video] 下载失败: ${e.message}`);
    }
  }
  return null;
}

/* ffmpeg 截帧：每 interval 秒截一张，返回帧文件路径数组 */
function extractFrames(videoPath, outDir, interval = 2) {
  return new Promise((resolve, reject) => {
    ffmpeg(videoPath)
      .outputOptions([`-vf fps=1/${interval}`, '-q:v 3'])
      .output(path.join(outDir, 'frame_%04d.jpg'))
      .on('end', () => {
        const files = fs.readdirSync(outDir)
          .filter(f => f.startsWith('frame_') && f.endsWith('.jpg'))
          .sort()
          .map(f => path.join(outDir, f));
        resolve(files);
      })
      .on('error', reject)
      .run();
  });
}

/* AI 识别单帧穿搭 */
async function recognizeOutfitFrame(imagePath) {
  const buf = fs.readFileSync(imagePath);
  const b64 = buf.toString('base64');
  const prompt = `你是专业穿搭识别AI。严格分析图片中人物的穿搭，只输出JSON，不要任何说明文字。

规则：
1. 如果图片中没有人物，或人物身体不完整（看不到头到膝盖以上），"是全身穿搭"设为false
2. 颜色只用基础色：黑、白、灰、卡其、蓝、粉、红、绿、棕、紫、黄、橙、米
3. 不存在的物品，类型和颜色都填"无"
4. 类型描述简洁（如：T恤、牛仔裤、项链、托特包、发箍）
5. 整体风格2-4个词

输出格式：
{"是全身穿搭":true,"上衣":{"类型":"","颜色":""},"下衣":{"类型":"","颜色":""},"配饰":{"类型":"","颜色":""},"包包":{"类型":"","颜色":""},"发饰":{"类型":"","颜色":""},"整体风格":""}`;

  try {
    const data = await gptCall([{
      role: 'user',
      content: [
        { type: 'text', text: prompt },
        { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${b64}` } },
      ],
    }], GPT_CONFIG.visionModel);
    if (data.error) return null;
    const text = data.choices?.[0]?.message?.content || '';
    return parseJSON(text);
  } catch(e) {
    return null;
  }
}

/* 生成标准化文件名 */
function buildOutfitFilename(info, existingFiles) {
  const top  = `上衣-${info['上衣']?.类型||'无'}(${info['上衣']?.颜色||'无'})`;
  const bot  = `下衣-${info['下衣']?.类型||'无'}(${info['下衣']?.颜色||'无'})`;
  const acc  = `配饰-${info['配饰']?.类型||'无'}(${info['配饰']?.颜色||'无'})`;
  const bag  = `包包-${info['包包']?.类型||'无'}(${info['包包']?.颜色||'无'})`;
  const hair = `发饰-${info['发饰']?.类型||'无'}(${info['发饰']?.颜色||'无'})`;
  const base = `${top}_${bot}_${acc}_${bag}_${hair}`;
  // 去除文件名非法字符
  const safe = base.replace(/[\/\\:*?"<>|]/g, '');
  let name = `${safe}.jpg`;
  let i = 2;
  while (existingFiles.has(name)) {
    name = `${safe}_${i}.jpg`;
    i++;
  }
  return name;
}

/* GET /api/outfit/video-process?url=...
   SSE 实时推送 4 步进度 */
app.get('/api/outfit/video-process', async (req, res) => {
  const url = req.query.url?.trim();
  if (!url) {
    res.status(400).end('missing url');
    return;
  }

  // SSE 响应头
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const send = (data) => {
    res.write(`data: ${JSON.stringify(data)}\n\n`);
  };

  const tmpId  = Date.now().toString();
  const tmpVid = path.join(os.tmpdir(), `outfit_vid_${tmpId}.mp4`);
  const tmpDir = path.join(os.tmpdir(), `outfit_frames_${tmpId}`);

  try {
    // ── STEP 1: 抓取视频 ──
    send({ step: 1, status: 'running', msg: '正在解析链接…' });
    const parsed = await parsePlatformContent(url);
    if (!parsed || !parsed.videoUrl) {
      send({ step: 1, status: 'error', msg: '无法获取视频，请确认链接有效且无需登录' });
      res.end(); return;
    }
    const platform = parsed.platform || '';
    send({ step: 1, status: 'running', msg: '正在下载视频…' });

    const vidBuf = await downloadVideoBuffer(parsed.videoUrls || parsed.videoUrl);
    if (!vidBuf) {
      send({ step: 1, status: 'error', msg: '视频下载失败，请稍后重试' });
      res.end(); return;
    }
    fs.writeFileSync(tmpVid, vidBuf);
    const sizeMB = (vidBuf.length / 1024 / 1024).toFixed(1);
    send({ step: 1, status: 'done', msg: `视频抓取完成（${sizeMB}MB）` });

    // ── STEP 2: 截帧 ──
    send({ step: 2, status: 'running', msg: '正在截取画面…' });
    fs.mkdirSync(tmpDir, { recursive: true });
    let frames = [];
    try {
      frames = await extractFrames(tmpVid, tmpDir, 2);
    } catch(e) {
      send({ step: 2, status: 'error', msg: `截帧失败：${e.message}` });
      res.end(); return;
    }
    send({ step: 2, status: 'done', msg: `截取 ${frames.length} 帧` });

    // ── STEP 3: AI识别 + 筛选 + 去重 ──
    send({ step: 3, status: 'running', msg: `开始识别 ${frames.length} 帧…`, total: frames.length });

    const kept = [];      // { frame, info }
    const dedup = new Set(); // key: 上衣类型+颜色+下衣类型+颜色

    for (let i = 0; i < frames.length; i++) {
      const info = await recognizeOutfitFrame(frames[i]);
      if (!info || !info['是全身穿搭']) {
        send({ step: 3, status: 'running', msg: `识别中 ${i+1}/${frames.length}（跳过非全身）`, done: i+1, total: frames.length });
        continue;
      }
      const dedupKey = `${info['上衣']?.类型}${info['上衣']?.颜色}|${info['下衣']?.类型}${info['下衣']?.颜色}`;
      if (dedup.has(dedupKey)) {
        send({ step: 3, status: 'running', msg: `识别中 ${i+1}/${frames.length}（重复穿搭去除）`, done: i+1, total: frames.length });
        continue;
      }
      dedup.add(dedupKey);
      kept.push({ frame: frames[i], info });
      // 立即把缩略图 base64 发给前端展示
      const thumbBuf = await sharp(frames[i]).resize(200).jpeg({ quality: 70 }).toBuffer();
      const thumb = `data:image/jpeg;base64,${thumbBuf.toString('base64')}`;
      send({ step: 3, status: 'running', msg: `识别中 ${i+1}/${frames.length}`, done: i+1, total: frames.length, thumb, info });
    }

    send({ step: 3, status: 'done', msg: `识别完成，保留 ${kept.length} 套穿搭` });

    // ── STEP 4: 保存入库 ──
    send({ step: 4, status: 'running', msg: '正在保存入库…' });

    const existingFiles = new Set(fs.readdirSync(OUTFIT_IMG_DIR));
    const list = readMedia('outfit');
    let savedCount = 0;

    for (const { frame, info } of kept) {
      try {
        const filename = buildOutfitFilename(info, existingFiles);
        existingFiles.add(filename);
        const destPath = path.join(OUTFIT_IMG_DIR, filename);
        // 压缩并保存
        await sharp(frame).jpeg({ quality: 90 }).toFile(destPath);
        const item = {
          id:          `${Date.now()}_${savedCount}`,
          filename,
          imageUrl:    `/outfit-images/${encodeURIComponent(filename)}`,
          sourceUrl:   url,
          sourcePlatform: platform,
          analysis:    info,
          tags:        [],
          createdAt:   new Date().toISOString(),
        };
        list.unshift(item);
        savedCount++;
      } catch(e) {
        console.error('[outfit-video] 保存失败:', e.message);
      }
    }

    writeMedia('outfit', list);
    send({ step: 4, status: 'done', msg: `已保存 ${savedCount} 套穿搭到图库`, count: savedCount, done: true });

  } catch(e) {
    console.error('[outfit-video] 异常:', e.message);
    send({ step: 0, status: 'error', msg: `处理失败：${e.message}` });
  } finally {
    // 清理临时文件
    try { fs.unlinkSync(tmpVid); } catch(e) {}
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch(e) {}
    res.end();
  }
});

/* ══════════════════════════════════════════
   启动
══════════════════════════════════════════ */
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`✓ sanyistudio 管理系统运行于 http://localhost:${PORT}`);
});
