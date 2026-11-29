// 对标爆款拆解 + 复刻：粘一条视频链接（或对标页里的一条作品）→ 本机 watchvid 抽关键帧/口播/评论 →
// 关键帧拼成几张大图连同数据发给 Muse（MuseBridge 对话接口，可附图）→ 固定栏目的拆解卡存库；
// 拆解卡上点「复刻」→ 按我们的题材让 Muse 出一份剧本 + 分镜草稿。
// 用户 11-29「我们还需要就是对标爆款视频 拆解学习复刻 这一块很重要」。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { db } from './db.mjs';
import { config } from './feishu.mjs';
import { LESSONS_PATH } from './review.mjs';

const HOME = os.homedir();
// 来源：本机 watchvid（抖音走 ~/.config/watchvid/adapters/douyin.py），沿用 inspiration.mjs 的 uv 路径
const WATCHVID = path.join(HOME, '.cc-connect-maomao/data/tools/watchvid.py');
const UV = '/opt/homebrew/bin/uv';
// 来源：11-29 实测 86 秒抖音片 watchvid 22 秒跑完；长视频下载+识别留 15 分钟
const WATCHVID_TIMEOUT_MS = 900000;
// 来源：MuseBridge 生视频任务等 10 分钟量级，沿用 trends-muse.mjs ASK_TIMEOUT_MS
const ASK_TIMEOUT_MS = 600000;
// 来源：watchvid 每条最多 40 帧；一张拼图 4×2=8 帧，原尺寸拼，Muse 读得清画里字幕（11-29 实测）
const TILE = '4x2', PER_SHEET = 8;
// 来源：评论只取 watchvid 给的前 20 条里的前 2000 字，口播稿留 6000 字，免得提示词过长
const COMMENTS_MAX = 2000, TRANSCRIPT_MAX = 6000;
// 来源：复盘经验只读最上面几期，约 3000 字（CLAUDE.md「开工前读最上面几期的『下次怎么改』」）
const LESSONS_MAX = 3000;

export const CARD_SECTIONS = ['开头前3秒钩子', '叙事结构和时间轴', '镜头数和节奏', '画风和版式', '字幕文案写法', '配乐', '结尾和转发点', '评论区争议点', '为什么火', '我们能借的3条'];
// 来源：素材库「成片」的题材分类（CLAUDE.md 六大类，去掉漫剧短剧和临时）
export const REMAKE_TOPICS = ['历史人文', '科普技术', '宠物日常', '带货广告'];

db.exec(`CREATE TABLE IF NOT EXISTS bench_breakdowns (id INTEGER PRIMARY KEY AUTOINCREMENT, url TEXT UNIQUE, title TEXT, owner TEXT, stats TEXT, frames INTEGER,
  state TEXT, detail TEXT, card TEXT, remake_topic TEXT, remake_state TEXT, remake_detail TEXT, remake TEXT, created_at TEXT, updated_at TEXT);`);
// 上次服务停掉时还在跑的，标成中断，页面上能重点
db.prepare(`UPDATE bench_breakdowns SET state='failed', detail='z家 重启打断了，点「重新拆」' WHERE state='running'`).run();
db.prepare(`UPDATE bench_breakdowns SET remake_state='failed', remake_detail='z家 重启打断了，点「复刻」重来' WHERE remake_state='running'`).run();

const nowIso = () => new Date().toISOString();
const dataDir = () => path.join(path.dirname(path.resolve(process.env.MAITIAN_DB || new URL('../data/hub.db', import.meta.url).pathname)), 'breakdown');
const run = (cmd, args, timeout) => new Promise((ok, no) => execFile(cmd, args, { maxBuffer: 1 << 26, timeout }, (e, out, err) => e ? no(new Error(String(err || e.message).trim().split('\n').slice(-1)[0])) : ok(String(out))));
const readOr = (f, n) => { try { return fs.readFileSync(f, 'utf8').slice(0, n); } catch { return ''; } };

export function videoUrlOf(input) {
  const url = (String(input || '').match(/https?:\/\/[^\s，,。]+/) || [])[0];
  if (!url) throw new Error('没找到链接：贴视频链接，或 App 里「分享」复制的整段');
  return url;
}

// ---------- Muse ----------
const bridgeUrl = () => (process.env.MAITIAN_MUSE_BRIDGE_URL ?? config.muse?.bridgeUrl ?? 'http://127.0.0.1:18610').replace(/\/$/, '');
// 密钥只从 MuseBridge 自己的本机密钥文件读（同 trends-muse.mjs）
const bridgeKey = () => (fs.readFileSync(path.join(HOME, '.config/bothouse/muse-local.env'), 'utf8').match(/^MUSE_LOCAL_API_KEY=(.+)$/m) || [])[1]?.trim() || '';
async function askMuse(text, images = [], sessionKey = 'zjia-breakdown') {
  const content = [{ type: 'text', text }, ...images.map(f => ({ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + fs.readFileSync(f).toString('base64') } }))];
  const r = await fetch(bridgeUrl() + '/v1/chat/completions', {
    method: 'POST', headers: { authorization: 'Bearer ' + bridgeKey(), 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'muse-chat', messages: [{ role: 'user', content }], session_key: sessionKey, new_thread: true }),
    signal: AbortSignal.timeout(ASK_TIMEOUT_MS),
  });
  if (!r.ok) throw new Error(`Muse HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
  return (await r.json()).choices?.[0]?.message?.content || '';
}

// ---------- 拆解 ----------
const n = (v) => v == null ? '未知' : String(v);
export function breakdownPrompt({ meta, times, transcript, comments }) {
  const st = meta.stat || {};
  return `你是短视频爆款拆解师。附图是一条${meta.site === 'douyin' ? '抖音' : meta.site === 'bilibili' ? 'B站' : ''}爆款视频按时间顺序抽的关键帧拼图（每张图里从左到右、从上到下是时间顺序，共 ${times.length} 帧，时间点：${times.map(t => t + 's').join(' ')}）。画面里的字幕请逐帧读出来。
视频信息：标题「${meta.title || ''}」，账号「${meta.owner || ''}」，时长 ${Math.round(meta.duration || 0)} 秒，点赞 ${n(st.like)}、收藏 ${n(st.collect ?? st.favorite)}、转发 ${n(st.share)}、评论 ${n(st.reply)}${st.view != null ? '、播放 ' + st.view : ''}。
简介：${(meta.desc || '').slice(0, 300) || '无'}
配乐：${meta.music || '没拿到曲名'}
口播文字稿：${transcript ? '\n' + transcript : '没有口播'}
热门评论：${comments ? '\n' + comments : '没拿到'}

请只根据画面、文字稿、评论和数据拆解，看不到的就写「看不到」，不要编。用中文，严格按下面 ${CARD_SECTIONS.length} 个标题输出，每个标题下 2–5 条短句，不要别的开场白：
${CARD_SECTIONS.map(s => '## ' + s).join('\n')}`;
}
export function parseSections(md) {
  const out = [];
  for (const part of String(md).split(/^#{2,3}\s*/m).slice(1)) {
    const [head, ...rest] = part.split('\n');
    out.push({ title: head.replace(/[*：:]/g, '').trim(), body: rest.join('\n').trim() });
  }
  return out;
}
export const missingSections = (md) => { const got = parseSections(md).map(s => s.title); return CARD_SECTIONS.filter(s => !got.some(g => g.includes(s))); };

function setRow(id, fields) {
  const keys = Object.keys(fields);
  db.prepare(`UPDATE bench_breakdowns SET ${keys.map(k => k + '=?').join(', ')}, updated_at=? WHERE id=?`).run(...keys.map(k => fields[k]), nowIso(), id);
}
async function watch(url, out) {
  fs.mkdirSync(out, { recursive: true });
  const stdout = await run(UV, ['run', '-q', '--script', config.benchmark?.watchvid || WATCHVID, url, '--out', out], WATCHVID_TIMEOUT_MS);
  const index = stdout.trim().split('\n').pop();
  if (!index.endsWith('watchvid-index.md') || !fs.existsSync(index)) throw new Error('抽帧没出结果：' + index.slice(0, 160));
  return path.dirname(index);
}
async function sheetsOf(dir) {
  const frames = fs.readdirSync(path.join(dir, 'frames')).filter(f => f.endsWith('.jpg')).sort();
  if (!frames.length) throw new Error('没抽出关键帧');
  const out = path.join(dir, 'sheets'); fs.mkdirSync(out, { recursive: true });
  for (const f of fs.readdirSync(out)) fs.rmSync(path.join(out, f));
  const sheets = [];
  for (let i = 0; i < frames.length; i += PER_SHEET) {
    const list = path.join(out, `list${i}.txt`), f = path.join(out, `sheet${sheets.length + 1}.jpg`);
    fs.writeFileSync(list, frames.slice(i, i + PER_SHEET).map(x => `file '${path.join(dir, 'frames', x)}'`).join('\n'));
    // 来源：帧统一宽 576（watchvid 竖屏帧原宽），白边 8 像素分隔；不够 8 帧的最后一张留空位
    await run('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', list, '-vf', `scale=576:-2,tile=${TILE}:padding=8:color=white`, '-frames:v', '1', '-q:v', '4', f]);
    fs.rmSync(list); sheets.push(f);
  }
  return { sheets, times: frames.map(f => String(parseFloat(f))) };
}

const jobs = new Map();
export function startBreakdown(input, deps = {}) {
  const url = videoUrlOf(input);
  db.prepare('INSERT OR IGNORE INTO bench_breakdowns (url, state, created_at, updated_at) VALUES (?,?,?,?)').run(url, 'running', nowIso(), nowIso());
  const row = db.prepare('SELECT * FROM bench_breakdowns WHERE url=?').get(url);
  if (jobs.has('b' + row.id)) return row;
  setRow(row.id, { state: 'running', detail: '正在下视频、抽关键帧' });
  const job = breakdownOne(row.id, url, deps).catch(e => setRow(row.id, { state: 'failed', detail: e.message })).finally(() => jobs.delete('b' + row.id));
  jobs.set('b' + row.id, job);
  return { ...row, job };
}
async function breakdownOne(id, url, { watchvid = watch, ask = askMuse } = {}) {
  const dir = await watchvid(url, path.join(dataDir(), 'watchvid'));
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
  setRow(id, { title: meta.title || '', owner: meta.owner || '', stats: JSON.stringify(meta.stat || {}), detail: '正在拼关键帧' });
  const { sheets, times } = await sheetsOf(dir);
  setRow(id, { frames: times.length, detail: `Muse 正在看 ${times.length} 帧写拆解卡（一两分钟）` });
  const card = (await ask(breakdownPrompt({ meta, times, transcript: readOr(path.join(dir, 'transcript.txt'), TRANSCRIPT_MAX).trim(), comments: readOr(path.join(dir, 'comments.txt'), COMMENTS_MAX).trim() }), sheets)).trim();
  if (!card) throw new Error('Muse 没回内容');
  const miss = missingSections(card);
  setRow(id, { state: 'done', card, detail: miss.length ? `Muse 漏了栏目：${miss.join('、')}，可点「重新拆」` : `拆好了（看了 ${times.length} 帧）` });
}

// ---------- 复刻 ----------
const TOPIC_RULES = {
  历史人文: '历史/神话讲解片：一条主线，90 秒左右约 20–24 镜、字幕 12–16 句大白话；开头讲人用「观众自比+藏名」，讲概念用 0.5 秒视觉爆点；全片画风和版式统一，不堆霓虹字、印章、故障闪、甩屏这类廉价特效。',
  科普技术: '科普讲解片：一屏一个大数字或主意象，第 0 帧就要动；概念用 Remotion 动效讲，角色站边上当讲解员配合动作；90 秒约 20–24 镜、字幕 12–16 句大白话，后段换角度反转收束。',
  宠物日常: '宠物号「橘子芝麻日常」：橘猫「橘子」+黑柴「芝麻」，只用写实风格，不加 BGM、保留现场音效；一个生活小事件讲完整，结尾有反转或萌点。',
  带货广告: '带货视频：讲商品实在的卖点、用带货话术，台词每条都新写；字幕样式固定：大号粗体主字幕+深描边+琥珀荧光划线，白底琥珀边卖点标签弹入，左上角「DAILY·日常好物」；首帧不要过亮。',
};
export function remakePrompt({ card, title, topic, lessons }) {
  return `下面是一条爆款短视频《${title || ''}》的拆解卡。请借它火的机制（不是抄它的剧情、台词和画面），给我们的「${topic}」账号写一条复刻方案。
【拆解卡】
${card}

【我们这类片子的硬要求】${TOPIC_RULES[topic]}
${lessons ? `【我们最近几期复盘的「下次怎么改」，照着调】\n${lessons}\n` : ''}【写剧本的要求】先想清楚：观众是谁、片子里谁想要什么、什么挡着、做了什么、带来什么后果；每句台词/字幕都要推动观众往下看，不写解释口号；按观看顺序设计画面、声音和剪辑，前 3 秒必须有钩子，结尾留一个能转发的点。
【分镜要求】每个镜头写清画面里有什么、人物在做什么、景别和运镜、字幕或台词、时长；镜头要能用网页 Muse 生成（写成能直接当生成提示词的画面描述），同一角色每镜外形写一致，连续镜头注明「接上一镜尾帧」。

只输出下面四个标题，不要开场白：
## 选题和一句话
## 借了哪几招
## 剧本
## 分镜表
分镜表用 Markdown 表格，列：镜号 | 时长 | 画面（可当 Muse 提示词）| 字幕/台词 | 景别运镜`;
}
export function startRemake(id, topic, deps = {}) {
  if (!REMAKE_TOPICS.includes(topic)) throw new Error('题材只能选：' + REMAKE_TOPICS.join('、'));
  const row = db.prepare('SELECT * FROM bench_breakdowns WHERE id=?').get(Number(id));
  if (!row) throw new Error('没有这张拆解卡');
  if (!row.card) throw new Error('先等拆解卡出来再复刻');
  if (jobs.has('r' + row.id)) return row;
  setRow(row.id, { remake_topic: topic, remake_state: 'running', remake_detail: `Muse 正在写「${topic}」的剧本和分镜（一两分钟）` });
  const ask = deps.ask || askMuse;
  const job = (async () => {
    const out = (await ask(remakePrompt({ card: row.card, title: row.title, topic, lessons: readOr(deps.lessonsPath || LESSONS_PATH, LESSONS_MAX).trim() }), [], 'zjia-remake')).trim();
    if (!out) throw new Error('Muse 没回内容');
    setRow(row.id, { remake_state: 'done', remake: out, remake_detail: `「${topic}」复刻草稿写好了` });
  })().catch(e => setRow(row.id, { remake_state: 'failed', remake_detail: e.message })).finally(() => jobs.delete('r' + row.id));
  jobs.set('r' + row.id, job);
  return { ...row, job };
}

export function breakdownView() {
  return db.prepare('SELECT * FROM bench_breakdowns ORDER BY id DESC').all().map(r => ({ ...r, stats: r.stats ? JSON.parse(r.stats) : null, sections: r.card ? parseSections(r.card) : [] }));
}
export const breakdownRunning = () => jobs.size > 0;
