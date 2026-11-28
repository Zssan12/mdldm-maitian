// 发布前成片体检（借 Tdarr「健康检查 + 条件插件串」的思路，只用本机 ffprobe/ffmpeg）：
// 查画面比例和分辨率、时长和文件大小有没有超平台上限、响度太小或峰值过高、开头黑屏或静音；
// 不合格按平台列出来，能一键转出合规版本（只修机器能修的：补响度、压峰值、切开头黑屏、缩分辨率、压体积，时长超限要人剪）。
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CACHE_DIR = process.env.MAITIAN_PREFLIGHT_DIR || path.join(ROOT, 'data', 'preflight');
// 单位换算（来源：1 分钟 60 秒、1GB=1024³ 字节、1MB=1024² 字节）
const MIN = 60, GB = 1024 ** 3, MB = 1024 ** 2;

// 各平台网页上传的上限（2026-11 查各平台上传页说明和公开报道，来源写在每行；平台改了就改这里）
//   maxSec/maxBytes 超了平台传不上 → 标红；softSec 能传但要账号权限 → 提醒；
//   vertical 竖屏优先的平台发横屏会提醒；minShort 短边低于它画质不达平台推荐；maxW/maxH 超了平台拒收或强压。
export const PLATFORM_SPECS = {
  // 来源：抖音创作者中心网页上传「时长 60 分钟以内、不超过 16G、推荐 720p 及以上」；普通实名账号默认 15 分钟（百度爱企查 2026-08 汇总）
  douyin: { name: '抖音', maxSec: 60 * MIN, softSec: 15 * MIN, maxBytes: 16 * GB, vertical: true, minShort: 720 },
  // 来源：小红书创作服务平台上传页「支持时长 60 分钟以内，最大 20GB，推荐 720P 及以上」
  xhs: { name: '小红书', maxSec: 60 * MIN, maxBytes: 20 * GB, vertical: true, minShort: 720 },
  // 来源：视频号助手上传说明「一小时以内、2GB 以内」（搜狐 2021-09 视频号助手改版报道），推荐 720P 及以上
  channels: { name: '视频号', maxSec: 60 * MIN, maxBytes: 2 * GB, vertical: true, minShort: 720 },
  // 来源：B站网页端投稿「单个视频最长 10 小时，单次上传不超过 16G」（PHP中文网 2025-11、B站用户实测 2025-04）
  bilibili: { name: 'B站', maxSec: 600 * MIN, maxBytes: 16 * GB },
  // 来源：YouTube 帮助「上传最大 256GB 或 12 小时，未验证账号 15 分钟」
  youtube: { name: 'YouTube', maxSec: 720 * MIN, softSec: 15 * MIN, maxBytes: 256 * GB },
  // 来源：X 开发者文档 Media best practices「时长 0.5–140 秒、512MB、最大 1920x1200」
  x: { name: 'X', maxSec: 140, maxBytes: 512 * MB, maxW: 1920, maxH: 1200 },
  // 来源：Meta 帮助中心 Reels「3 秒到 15 分钟」，Reels 为竖屏
  instagram: { name: 'Instagram', maxSec: 15 * MIN, vertical: true },
  // 来源：Threads API 文档「视频最长 5 分钟、最大 1GB」
  threads: { name: 'Threads', maxSec: 5 * MIN, maxBytes: 1 * GB },
};

// 响度：来源 AES TD1004.1.15-10 流媒体推荐综合响度 -16 到 -20 LUFS、真峰值不超过 -1 dBTP
const LOUD_MIN_LUFS = -20;   // 来源：AES TD1004 下限，比它小播放端补偿有限，观众会觉得小
const PEAK_MAX_DBTP = -1;    // 来源：AES TD1004 / EBU R128 真峰值上限，超了平台转码后易爆音
// 修响度的目标：来源 YouTube 播放端按 -14 LUFS 对齐（YouTube 帮助「音量标准化」），真峰值压到 -1.5 给 AAC 编码留余量（来源：EBU R128 s1 对有损编码建议峰值再低）
const FIX_LUFS = -14, FIX_TP = -1.5;
// 开头黑屏/静音：来源 用户定的开头「0.5 秒视觉爆点」（11-22 用户说「刚开始黑屏的时间有点略长了」）
const OPEN_MAX_SEC = 0.5;
const HEAD_SCAN_SEC = 10;    // 来源：开头检查只看前 10 秒，沿用 Tdarr 健康检查「快速检查」只扫片头的做法
const AUDIO_BPS = 128_000;   // 来源：YouTube 推荐上传音频码率 128kbps（单声道）起，压体积时音频统一给这个

const run = (bin, args, timeoutMs) => new Promise((resolve) => {
  execFile(bin, args, { maxBuffer: 64 * MB, timeout: timeoutMs }, (err, stdout, stderr) => resolve({ err, stdout: String(stdout || ''), stderr: String(stderr || '') }));
});

async function probe(file) {
  const r = await run('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file], 120_000);
  if (r.err) throw new Error('ffprobe 读不了：' + (r.stderr.trim().split('\n').pop() || r.err.message));
  const j = JSON.parse(r.stdout), v = (j.streams || []).find(s => s.codec_type === 'video'), a = (j.streams || []).find(s => s.codec_type === 'audio');
  if (!v) throw new Error('没有视频画面');
  const rot = Math.abs(Number(v.tags?.rotate || v.side_data_list?.find(x => x.rotation !== undefined)?.rotation || 0)) % 180 === 90;
  const [fn, fd] = String(v.avg_frame_rate || '0/1').split('/').map(Number);
  return {
    width: rot ? v.height : v.width, height: rot ? v.width : v.height,
    duration: Number(j.format?.duration || v.duration || 0), bytes: Number(j.format?.size || fs.statSync(file).size),
    fps: fd ? +(fn / fd).toFixed(2) : 0, vcodec: v.codec_name, acodec: a?.codec_name || '', hasAudio: !!a,
  };
}

// 开头：blackdetect + silencedetect 只扫前 10 秒；pix_th=0.10 为 ffmpeg 默认、-50dB 沿用 ffmpeg 文档示例
async function head(file, hasAudio) {
  const args = ['-hide_banner', '-nostats', '-t', String(HEAD_SCAN_SEC), '-i', file, '-vf', 'blackdetect=d=0.1:pix_th=0.10'];
  if (hasAudio) args.push('-af', 'silencedetect=n=-50dB:d=0.3'); else args.push('-an');
  args.push('-f', 'null', '-');
  const r = await run('ffmpeg', args, 300_000);
  let black = 0, silence = 0;
  const bm = r.stderr.match(/black_start:\s*([\d.]+)\s+black_end:\s*([\d.]+)/);
  if (bm && Number(bm[1]) < 0.05) black = Number(bm[2]);
  const ss = r.stderr.match(/silence_start:\s*(-?[\d.e-]+)/);
  if (ss && Number(ss[1]) < 0.05) {
    const se = r.stderr.match(/silence_end:\s*([\d.]+)/);
    silence = se ? Number(se[1]) : HEAD_SCAN_SEC;
  }
  return { black: +black.toFixed(2), silence: +silence.toFixed(2) };
}

// 整片响度：ebur128 带真峰值，读结尾 Summary
async function loudness(file) {
  const r = await run('ffmpeg', ['-hide_banner', '-nostats', '-i', file, '-vn', '-af', 'ebur128=peak=true', '-f', 'null', '-'], 900_000);
  const sum = r.stderr.slice(r.stderr.lastIndexOf('Summary:'));
  const I = sum.match(/I:\s*(-?[\d.]+|-inf)\s*LUFS/), P = sum.match(/True peak:[\s\S]*?Peak:\s*(-?[\d.]+|-inf)\s*dBFS/);
  return { lufs: I && I[1] !== '-inf' ? Number(I[1]) : null, peak: P && P[1] !== '-inf' ? Number(P[1]) : null };
}

// 一个文件的体检数据；按 路径+大小+修改时间 缓存，成片不变就不重扫
export async function measure(file) {
  const st = fs.statSync(file), key = Buffer.from(`${file}|${st.size}|${st.mtimeMs}`).toString('base64url').slice(-80);
  const cf = path.join(CACHE_DIR, key + '.json');
  try { return JSON.parse(fs.readFileSync(cf, 'utf8')); } catch {}
  const p = await probe(file);
  const [h, l] = await Promise.all([head(file, p.hasAudio), p.hasAudio ? loudness(file) : { lufs: null, peak: null }]);
  const m = { ...p, ...h, ...l, at: new Date().toISOString() };
  try { fs.mkdirSync(CACHE_DIR, { recursive: true }); fs.writeFileSync(cf, JSON.stringify(m)); } catch {}
  return m;
}

const mmss = (s) => `${Math.floor(s / 60)} 分 ${Math.round(s % 60)} 秒`;
const size = (b) => b >= GB ? (b / GB).toFixed(1) + 'GB' : Math.round(b / MB) + 'MB';

// 通用问题（每个平台都一样）：响度、峰值、开头黑屏/静音、没声音
function commonIssues(m) {
  const out = [];
  if (!m.hasAudio) out.push({ level: 'warn', code: 'noaudio', text: '成片没有声音轨' });
  if (m.lufs !== null && m.lufs < LOUD_MIN_LUFS) out.push({ level: 'bad', code: 'quiet', fix: true, text: `声音太小：整片响度 ${m.lufs} LUFS，低于 ${LOUD_MIN_LUFS}` });
  if (m.peak !== null && m.peak > PEAK_MAX_DBTP) out.push({ level: 'bad', code: 'peak', fix: true, text: `峰值 ${m.peak} dBTP 超过 ${PEAK_MAX_DBTP}，平台转码后容易爆音` });
  if (m.black > OPEN_MAX_SEC) out.push({ level: 'bad', code: 'black', fix: true, text: `开头黑屏 ${m.black} 秒（超过 ${OPEN_MAX_SEC} 秒）` });
  if (m.silence > OPEN_MAX_SEC) out.push({ level: 'warn', code: 'silence', text: `开头静音 ${m.silence >= HEAD_SCAN_SEC ? HEAD_SCAN_SEC + ' 秒以上' : m.silence + ' 秒'}（超过 ${OPEN_MAX_SEC} 秒）` });
  return out;
}

function platformIssues(base, m) {
  const s = PLATFORM_SPECS[base]; if (!s) return [];
  const out = [], short = Math.min(m.width, m.height);
  if (s.maxSec && m.duration > s.maxSec) out.push({ level: 'bad', code: 'long', text: `时长 ${mmss(m.duration)} 超过上限 ${mmss(s.maxSec)}，要剪短` });
  else if (s.softSec && m.duration > s.softSec) out.push({ level: 'warn', code: 'soft-long', text: `时长超过 ${mmss(s.softSec)}，账号要有长视频权限` });
  if (s.maxBytes && m.bytes > s.maxBytes) out.push({ level: 'bad', code: 'big', fix: true, text: `文件 ${size(m.bytes)} 超过上限 ${size(s.maxBytes)}` });
  if (s.maxW && (Math.max(m.width, m.height) > Math.max(s.maxW, s.maxH) || short > Math.min(s.maxW, s.maxH))) out.push({ level: 'bad', code: 'res', fix: true, text: `分辨率 ${m.width}×${m.height} 超过 ${s.maxW}×${s.maxH}` });
  if (s.minShort && short < s.minShort) out.push({ level: 'warn', code: 'lowres', text: `分辨率 ${m.width}×${m.height} 低于平台推荐的 ${s.minShort}p` });
  if (s.vertical && m.width > m.height) out.push({ level: 'warn', code: 'landscape', text: `横屏 ${m.width}×${m.height}，${s.name}以竖屏为主，会上下留黑边` });
  return out;
}

const readPj = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'publish.json'), 'utf8'));
const allTargets = (pj) => Object.entries(pj.platforms || {}).filter(([, p]) => p && !p.skip)
  .map(([id, p]) => ({ id, base: String(id).split('@')[0], rel: p.video || pj.video })).filter(t => t.rel && PLATFORM_SPECS[t.base]);
// 系统页停用的平台（config.disabled）不发，也就不体检；每次现读配置文件，网页里一停用马上生效
const CFG = process.env.MAITIAN_CONFIG || path.join(ROOT, 'config.json');
const disabledSet = () => { try { return new Set(JSON.parse(fs.readFileSync(CFG, 'utf8')).disabled || []); } catch { return new Set(); } };
const isOff = (t, off) => off.has(t.id) || off.has(t.base);

// 一期工程的体检：每个成片一份数据，每个平台一行结论
export async function checkProject(dir) {
  dir = path.resolve(dir);
  const pj = readPj(dir), off = disabledSet(), all = allTargets(pj), targets = all.filter(t => !isOff(t, off)), videos = {};
  const hidden = [...new Set(all.filter(t => isOff(t, off)).map(t => t.base))];
  for (const rel of new Set(targets.map(t => t.rel))) {
    const abs = path.resolve(dir, rel);
    if (!abs.startsWith(dir + path.sep) || !fs.existsSync(abs)) { videos[rel] = { error: '找不到成片文件' }; continue; }
    try { const m = await measure(abs); videos[rel] = { ...m, issues: commonIssues(m) }; } catch (e) { videos[rel] = { error: e.message }; }
  }
  const platforms = targets.map(t => {
    const v = videos[t.rel], name = PLATFORM_SPECS[t.base].name;
    if (v.error) return { ...t, name, issues: [{ level: 'bad', code: 'read', text: v.error }] };
    return { ...t, name, issues: [...v.issues, ...platformIssues(t.base, v)] };
  });
  const bad = platforms.filter(p => p.issues.some(i => i.level === 'bad'));
  return { ok: !bad.length, videos, platforms, hidden, badCount: bad.length, fixable: platforms.filter(p => p.issues.some(i => i.fix)).map(p => p.id) };
}

// 给 validate 用：每个平台每个问题一行
export function preflightLines(r) {
  const out = [];
  for (const p of r.platforms) for (const i of p.issues) out.push({ level: i.level, text: `成片体检 ${p.name}（${p.id}）：${i.text}` });
  return out;
}

// 转合规版：按平台要修的项拼 ffmpeg 参数；同一个成片、修法一样的平台共用一个文件
function recipe(t, m, issues) {
  const codes = new Set(issues.filter(i => i.fix).map(i => i.code)), s = PLATFORM_SPECS[t.base];
  if (!codes.size) return null;
  const r = { trim: codes.has('black') ? m.black : 0, audio: codes.has('quiet') || codes.has('peak'), scale: null, vbr: null };
  if (codes.has('res')) {
    const k = Math.min(Math.max(s.maxW, s.maxH) / Math.max(m.width, m.height), Math.min(s.maxW, s.maxH) / Math.min(m.width, m.height));
    r.scale = [Math.floor(m.width * k / 2) * 2, Math.floor(m.height * k / 2) * 2];
  }
  if (codes.has('big')) r.vbr = Math.floor((s.maxBytes * 8) / Math.max(1, m.duration - r.trim) - AUDIO_BPS);
  return r;
}

function ffmpegArgs(src, dst, r) {
  const a = ['-hide_banner', '-y'];
  if (r.trim) a.push('-ss', String(r.trim));
  a.push('-i', src, '-map', '0:v:0', '-map', '0:a:0?');
  const reVideo = r.trim || r.scale || r.vbr;
  if (reVideo) {
    a.push('-c:v', 'libx264', '-preset', 'medium', '-pix_fmt', 'yuv420p');
    if (r.scale) a.push('-vf', `scale=${r.scale[0]}:${r.scale[1]}`);
    // 压体积：平均码率和峰值都卡在上限算出的码率；不压体积时用 x264 文档的视觉近无损档 crf 18
    if (r.vbr) a.push('-b:v', String(r.vbr), '-maxrate', String(r.vbr), '-bufsize', String(r.vbr * 2));
    else a.push('-crf', '18');
  } else a.push('-c:v', 'copy');
  if (r.audio) a.push('-af', `loudnorm=I=${FIX_LUFS}:TP=${FIX_TP}`, '-c:a', 'aac', '-b:a', r.vbr ? String(AUDIO_BPS) : '192k', '-ar', '48000');
  else if (reVideo) a.push('-c:a', 'aac', '-b:a', r.vbr ? String(AUDIO_BPS) : '192k');
  else a.push('-c:a', 'copy');
  a.push('-movflags', '+faststart', dst);
  return a;
}

// 一键转合规：出新文件、改 publish.json 里对应平台的 video（先备份），然后重新体检
export async function fixProject(dir, { log = console.log } = {}) {
  dir = path.resolve(dir);
  const pj = readPj(dir), before = await checkProject(dir), groups = new Map();
  for (const p of before.platforms) {
    const v = before.videos[p.rel]; if (v.error) continue;
    const r = recipe(p, v, p.issues); if (!r) continue;
    const k = p.rel + '|' + JSON.stringify(r);
    if (!groups.has(k)) groups.set(k, { rel: p.rel, r, ids: [] });
    groups.get(k).ids.push(p.id);
  }
  if (!groups.size) { log('没有能自动修的项（时长超限、开头静音要人剪）。'); return { changed: [], before, after: before }; }
  const changed = [], perSrc = {};
  for (const g of groups.values()) {
    const ext = path.extname(g.rel), stem = g.rel.slice(0, -ext.length).replace(/\.合规(-[\w@]+)?$/, '');
    const n = (perSrc[stem] = (perSrc[stem] || 0) + 1);
    const outRel = `${stem}.合规${n > 1 ? '-' + g.ids[0].replace(/[^\w@]/g, '') : ''}.mp4`;
    log(`转 ${g.rel} → ${outRel}（给 ${g.ids.join('、')}）`);
    const r = await run('ffmpeg', ffmpegArgs(path.join(dir, g.rel), path.join(dir, outRel), g.r), 6 * 3600_000);
    if (r.err) throw new Error(`ffmpeg 转码失败：${r.stderr.trim().split('\n').slice(-3).join(' ')}`);
    for (const id of g.ids) { pj.platforms[id].video = outRel; changed.push({ id, video: outRel }); }
  }
  const pjPath = path.join(dir, 'publish.json');
  fs.copyFileSync(pjPath, `${pjPath}.体检前-${new Date().toISOString().replace(/[:.]/g, '-')}.bak`);
  fs.writeFileSync(pjPath, JSON.stringify(pj, null, 2) + '\n');
  const after = await checkProject(dir);
  return { changed, before, after };
}

export function preflightText(r) {
  return r.platforms.map(p => `${p.issues.some(i => i.level === 'bad') ? '❌' : p.issues.length ? '⚠️ ' : '✅'} ${p.name}（${p.id}）${p.rel}${p.issues.map(i => '\n    ' + i.text).join('')}`).join('\n');
}
