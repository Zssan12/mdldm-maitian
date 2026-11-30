// 校验一期的 publish.json：文件齐全、各平台字段和字数、成片是 faststart、多抖音号防同片分发。
// 装了麦田发布助手时优先用它的 lib/bundle.js；未安装插件时使用内置规则校验，保证离线/本地先验可用。
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { pluginInfo } from './plugin.mjs';
import { isDouyinTarget } from './douyin-accounts.mjs';
import { checkProject } from './preflight.mjs';

// 内置平台字段字数上限（来源：各平台创作者后台公开规则，与麦田发布助手字段一致）
const BUILTIN_PLATFORMS = {
  bilibili: { name: 'B站', fields: { title: [1, 80], desc: [0, 2000] }, maxTags: 10 },
  douyin: { name: '抖音', fields: { title: [0, 30], body: [0, 1000] }, maxTopics: 5 },
  xhs: { name: '小红书', fields: { title: [1, 20], body: [0, 1000] }, maxTopics: 10 },
  channels: { name: '视频号', fields: { shortTitle: [0, 16], body: [0, 1000] }, maxTopics: 10 },
  youtube: { name: 'YouTube', fields: { title: [1, 100], desc: [0, 5000] }, maxTags: 30 },
  x: { name: 'X', fields: { text: [1, 280] } },
  instagram: { name: 'Instagram', fields: { caption: [0, 2200] } },
  threads: { name: 'Threads', fields: { text: [1, 500] } },
  zsz: { name: '知识站', fields: { title: [1, 100], desc: [0, 2000] } },
};

const builtinLen = (s) => [...String(s || '')].length;
export const DOUYIN_PRODUCT_SHORT_TITLE_MAX = 10; // 来源：抖音创作者后台「请输入商品短标题」弹窗上限 10 字，见方案 4.3 节
const DOUYIN_PRODUCT_HOSTS_RE = /(\.|^)(jinritemai|douyin|iesdouyin)\.com$/i;

export function validateDouyinExtras(id, p, errors, warnings) {
  if (!p || typeof p !== 'object') return;
  if (p.declareAi !== undefined && typeof p.declareAi !== 'boolean') {
    errors.push(`抖音（${id}）：declareAi 必须为布尔值`);
  }
  if (p.product === undefined) return;
  if (!p.product || typeof p.product !== 'object' || Array.isArray(p.product)) {
    errors.push(`抖音（${id}）：product 配置格式无效`);
    return;
  }
  const link = String(p.product.link || '').trim();
  if (!link) {
    errors.push(`抖音（${id}）：商品链接不能为空`);
  } else {
    let parsed = null;
    try { parsed = new URL(link); } catch {}
    if (!parsed || !['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname) {
      errors.push(`抖音（${id}）：商品链接格式无效（${link}）`);
    } else if (!DOUYIN_PRODUCT_HOSTS_RE.test(parsed.hostname)) {
      warnings.push(`抖音（${id}）：商品链接域名 ${parsed.hostname} 非常见精选联盟/抖音域名，请确认后台可挂载`);
    }
  }
  const shortTitle = String(p.product.shortTitle || '').trim();
  const shortLen = builtinLen(shortTitle);
  if (!shortLen) {
    errors.push(`抖音（${id}）：商品短标题不能为空`);
  } else if (shortLen > DOUYIN_PRODUCT_SHORT_TITLE_MAX) {
    errors.push(`抖音（${id}）：商品短标题超长（${shortLen}/${DOUYIN_PRODUCT_SHORT_TITLE_MAX}）`);
  }
  if (p.product.declareAi !== undefined && typeof p.product.declareAi !== 'boolean') {
    errors.push(`抖音（${id}）：product.declareAi 必须为布尔值`);
  } else if (p.product.declareAi === false) {
    warnings.push(`抖音（${id}）：商品带货未开启 AI 自主声明（若含 AI 配音或 AI 画面，按合规要求须开启）`);
  }
}

function builtinValidate(bundle, files) {
  const errors = [], warnings = [];
  if (!bundle || typeof bundle !== 'object') return { errors: ['publish.json 格式无效'], warnings };
  if (!bundle.id) errors.push('缺少工程 id');
  if (!bundle.name) errors.push('缺少工程名称 name');
  if (!bundle.platforms || typeof bundle.platforms !== 'object' || !Object.keys(bundle.platforms).length) {
    errors.push('缺少 platforms 配置');
    return { errors, warnings };
  }
  const hasTopVideo = bundle.video && files.has(bundle.video);
  if (bundle.video && !files.has(bundle.video)) errors.push(`找不到成片文件：${bundle.video}`);
  for (const [k, rel] of Object.entries(bundle.covers || {})) {
    if (rel && !files.has(rel)) errors.push(`找不到封面 ${k}：${rel}`);
  }
  for (const [id, p] of Object.entries(bundle.platforms)) {
    if (!p || p.skip) continue;
    const base = String(id).split('@')[0];
    const spec = BUILTIN_PLATFORMS[base];
    if (!spec) { warnings.push(`未识别平台 ${id}`); continue; }
    const videoFile = p.video || bundle.video;
    if (!videoFile || !files.has(videoFile)) {
      if (!hasTopVideo && base !== 'x' && base !== 'threads') errors.push(`${spec.name}（${id}）：缺少可用视频文件`);
      else if (p.video && !files.has(p.video)) errors.push(`${spec.name}（${id}）：找不到视频 ${p.video}`);
    }
    for (const [field, [min, max]] of Object.entries(spec.fields || {})) {
      const n = builtinLen(p[field]);
      if (min > 0 && n < min) errors.push(`${spec.name}（${id}）：${field} 不能为空`);
      if (n > max) errors.push(`${spec.name}（${id}）：${field} 超长（${n}/${max}）`);
    }
    if (spec.maxTopics && Array.isArray(p.topics) && p.topics.length > spec.maxTopics) {
      warnings.push(`${spec.name}（${id}）：话题数量 ${p.topics.length} 超过建议上限 ${spec.maxTopics}`);
    }
    if (spec.maxTags && Array.isArray(p.tags) && p.tags.length > spec.maxTags) {
      warnings.push(`${spec.name}（${id}）：标签数量 ${p.tags.length} 超过建议上限 ${spec.maxTags}`);
    }
    for (const covKey of p.covers || []) {
      const rel = (bundle.covers || {})[covKey];
      if (!rel || !files.has(rel)) errors.push(`${spec.name}（${id}）：缺少封面 ${covKey}`);
    }
  }
  return { errors, warnings };
}

async function loadRuleEngine() {
  const info = pluginInfo();
  if (info?.dir) {
    const mod = await import(pathToFileURL(path.join(info.dir, 'lib', 'bundle.js')).href);
    return { validate: mod.validate, PLATFORMS: mod.PLATFORMS, len: mod.len, source: 'plugin' };
  }
  return { validate: builtinValidate, PLATFORMS: BUILTIN_PLATFORMS, len: builtinLen, source: 'builtin' };
}

function checkFaststart(absPath, label, errors, warnings) {
  try {
    const fd = fs.openSync(absPath, 'r');
    const buf = Buffer.alloc(1 << 16); // 读取前 64KB 检查 MP4 atom 顺序（沿用原逻辑）
    const bytes = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    let off = 0, first = null;
    while (off + 8 <= bytes) {
      const size = buf.readUInt32BE(off), type = buf.toString('latin1', off + 4, off + 8);
      if (type === 'moov' || type === 'mdat') { first = type; break; }
      if (size < 8) break;
      off += size;
    }
    if (first === 'mdat') {
      errors.push(`成片 ${label} 不是 faststart（moov 在文件尾），用 ffmpeg -c copy -movflags +faststart 重新封装`);
    }
  } catch (e) {
    warnings.push(`成片 ${label} 头部读取失败：${e.message}`);
  }
}

export async function validateBundle(b, files, dir = null) {
  const { validate, PLATFORMS, len, source } = await loadRuleEngine();
  const errors = [], warnings = [];

  // 将 <platform>@<id> 规范化到标准平台键逐个送入规则引擎，兼容商店插件 bundle.js
  const basePlatforms = {};
  const extraTargets = [];
  for (const [id, p] of Object.entries(b.platforms || {})) {
    if (String(id).includes('@')) extraTargets.push([id, p]);
    else basePlatforms[id] = p;
  }

  if (Object.keys(basePlatforms).length) {
    const r = validate({ ...b, platforms: basePlatforms }, files);
    errors.push(...(r.errors || []));
    warnings.push(...(r.warnings || []));
  }
  for (const [id, p] of extraTargets) {
    if (p?.skip) continue;
    const base = String(id).split('@')[0];
    const r = validate({ ...b, platforms: { [base]: p } }, files);
    errors.push(...(r.errors || []).map(e => e.includes(id) ? e : `[${id}] ${e}`));
    warnings.push(...(r.warnings || []).map(w => w.includes(id) ? w : `[${id}] ${w}`));
  }

  // 防同片多抖音号分发：同一工程里多个未跳过的抖音账号指向同一个视频文件时报错
  // 同时校验抖音带货商品挂车字段（链接、<=10 字短标题、AI 声明布尔值）
  const activeDouyinEntries = Object.entries(b.platforms || {}).filter(([id, p]) => isDouyinTarget(id) && p && !p.skip);
  const videoOwners = new Map();
  for (const [id, p] of activeDouyinEntries) {
    validateDouyinExtras(id, p, errors, warnings);
    const v = p.video || b.video;
    if (!v) continue;
    if (videoOwners.has(v)) {
      errors.push(`多个抖音号（${videoOwners.get(v)} 与 ${id}）指向同一视频 ${v}：不同抖音号请发不同视频`);
    } else {
      videoOwners.set(v, id);
    }
  }

  // 检查 faststart（主成片及各平台独立视频）
  if (dir) {
    const checked = new Set();
    const candidates = [b.video, ...Object.values(b.platforms || {}).filter(p => p && !p.skip).map(p => p.video)].filter(Boolean);
    for (const rel of candidates) {
      if (checked.has(rel) || !files.has(rel)) continue;
      checked.add(rel);
      checkFaststart(path.join(dir, rel), rel, errors, warnings);
    }
    // 发布前成片体检：超平台时长/大小/分辨率上限的传不上，算错误；声音、开头黑屏这类算提醒，页面上标红
    if (fs.existsSync(path.join(dir, 'publish.json'))) {
      try {
        const hard = new Set(['long', 'big', 'res']);   // 读不了的成片算体检没跑成，只提醒
        const r = await checkProject(dir);
        for (const p of r.platforms) for (const i of p.issues) (hard.has(i.code) ? errors : warnings).push(`成片体检 ${p.name}（${p.id}）：${i.text}`);
        if (r.fixable.length) warnings.push(`成片体检：${r.fixable.join('、')} 可以一键转合规版（z家这一期页面，或 hub preflight <工程目录> --fix）`);
      } catch (e) { warnings.push(`成片体检没跑成：${e.message}`); }
    }
  }

  const lines = [`工程：${b.name}（${b.id}）`];
  for (const [id, p] of Object.entries(b.platforms || {})) {
    const base = String(id).split('@')[0];
    const spec = PLATFORMS[base];
    if (!spec || p?.skip) continue;
    const label = id.includes('@') ? `${spec.name}(${id.slice(base.length + 1)})` : spec.name;
    lines.push(`  ${label}：${Object.keys(spec.fields || {}).map(k => `${k} ${len(p[k])}/${spec.fields[k][1]}`).join('，')}；封面 ${(p.covers || []).join('+') || '无'}`);
  }
  warnings.forEach(w => lines.push(`⚠️  ${w}`));
  errors.forEach(e => lines.push(`❌ ${e}`));
  lines.push(errors.length ? `校验未通过：${errors.length} 个问题` : `✅ 校验通过（规则来源：${source === 'plugin' ? '麦田发布助手' : '内置规则'}）`);
  return { ok: !errors.length, errors, warnings, text: lines.join('\n'), source };
}

export async function validateProject(dir) {
  const b = JSON.parse(fs.readFileSync(path.join(dir, 'publish.json'), 'utf8'));
  const files = new Set();
  const walk = (d) => fs.readdirSync(d).forEach(n => {
    const p = path.join(d, n);
    fs.statSync(p).isDirectory() ? walk(p) : files.add(path.relative(dir, p).split(path.sep).join('/'));
  });
  walk(dir);
  return validateBundle(b, files, dir);
}

// node src/validate.mjs <工程目录>
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const dir = process.argv[2];
  if (!dir) { console.error('用法：node src/validate.mjs <工程目录>'); process.exit(2); }
  const r = await validateProject(path.resolve(dir));
  console.log(r.text);
  process.exit(r.ok ? 0 : 1);
}
