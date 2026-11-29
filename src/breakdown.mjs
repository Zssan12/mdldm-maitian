// 对标爆款拆解 + 复刻：粘一条视频链接（或对标页里的一条作品）→ 本机 watchvid 下视频/口播/评论 →
// 按切点分镜、每镜抽一条连续帧条 → 帧条拼成几张大图连同数据发给 Muse（MuseBridge 对话接口，可附图）→
// 逐镜动作表（起止姿态、动作过程、下一镜怎么接、表情强度…）+ 全片节奏 + 总结存库；
// 拆解卡上点「复刻」→ 按动作表逐镜出 Muse 提示词（首帧 + 起始→动作→结束）。
// 用户 11-29「我们还需要就是对标爆款视频 拆解学习复刻 这一块很重要」；
// 用户 11-29「在拆解视频的时候 不要只截图看单帧 而是要做成表格的形式，就是要分析下一步的动作」，做法见 ~/.agents/skills/video-remake-breakdown。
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
// 来源：11-29 黑猫原片实测：白底快切片真切点的场景分只有 0.086–0.15（0.3 只切出 4 镜），镜头内的帧都 <0.08；
// 甩镜转场是连着几帧都高，0.2 秒内的高分帧算同一个切点、取分最高那帧（实测切出 17 镜，和人工看帧对得上）
const SCENE = 0.08, CUT_MERGE = 0.2;
// 来源：SPEC video-remake-breakdown 第 1 步帧条密度：<1 秒 4 帧，1–3 秒 6fps，>3 秒 4fps，一条最多 12 帧
const STRIP_SHORT = 4, FPS_MID = 6, FPS_LONG = 4, STRIP_MAX = 12;
// 来源：11-29 黑猫原片实测，帧高 320 时 Muse 读得出表情和手势；一张拼图放 4 条帧条
const FRAME_H = 320, PER_SHEET = 4;
// 来源：评论只取 watchvid 给的前 20 条里的前 2000 字，口播稿留 6000 字，免得提示词过长
const COMMENTS_MAX = 2000, TRANSCRIPT_MAX = 6000;
// 来源：复盘经验只读最上面几期，约 3000 字（CLAUDE.md「开工前读最上面几期的『下次怎么改』」）
const LESSONS_MAX = 3000;

// 逐镜动作表的列（SPEC video-remake-breakdown 第 2 步）
export const SHOT_COLUMNS = ['镜号/时间', '景别·机位·镜头', '起始姿态', '动作过程', '结束姿态→下一镜', '表情变化(强度1-5)', '眼神', '速度·力度', '画面元素', '声音', '为什么有效', '复刻要点'];
// 表后总结：全片节奏（SPEC 第 2 步）+ 原拆解卡保留的钩子、为什么火、能借的
// 全片基调写在表前、自查写在表后：11-29 黑猫拆解表情全写成「冷淡→挑衅」、机位全写「正上方俯拍」被用户打回（「人家是搞怪卖萌」「别人也有仰视啥的」）
export const CARD_SECTIONS = ['逐镜动作表', '全片基调', '全片节奏', '开头前3秒钩子', '字幕文案和配乐', '为什么火', '我们能借的3条', '自查'];
// 机位只能从这几个里选（主角色 11-29 打回时定的说法）
export const CAMERA_ANGLES = ['正顶', '俯拍', '平视', '仰拍', '低角度'];
// 来源：素材库「成片」的题材分类（CLAUDE.md 六大类，去掉漫剧短剧和临时）；「照原片复刻」是黑猫拟人那种同内容逐镜复刻
export const REMAKE_TOPICS = ['照原片复刻', '历史人文', '科普技术', '宠物日常', '带货广告'];

db.exec(`CREATE TABLE IF NOT EXISTS bench_breakdowns (id INTEGER PRIMARY KEY AUTOINCREMENT, url TEXT UNIQUE, title TEXT, owner TEXT, stats TEXT, frames INTEGER,
  state TEXT, detail TEXT, card TEXT, remake_topic TEXT, remake_state TEXT, remake_detail TEXT, remake TEXT, created_at TEXT, updated_at TEXT);`);
for (const c of ['shots', 'shots_at']) if (!db.prepare('PRAGMA table_info(bench_breakdowns)').all().some(x => x.name === c)) db.exec(`ALTER TABLE bench_breakdowns ADD COLUMN ${c} TEXT`);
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
const sec = (t) => +t.toFixed(2);
export function breakdownPrompt({ meta, shots, sheets, transcript, comments }) {
  const st = meta.stat || {};
  const where = shots.map((x, i) => `镜${i + 1} ${sec(x.start)}–${sec(x.end)}s（第 ${Math.floor(i / PER_SHEET) + 1} 张图第 ${i % PER_SHEET + 1} 行，${x.frames} 帧）`).join('\n');
  return `你是短视频复刻导演，要把一条${meta.site === 'douyin' ? '抖音' : meta.site === 'bilibili' ? 'B站' : ''}爆款拆成「逐镜动作表」，给我们照着逐镜复刻。
附图共 ${sheets} 张：按切点把视频分成 ${shots.length} 个镜头，每个镜头横排一条连续帧（从左到右是时间顺序），每张图从上到下放 ${PER_SHEET} 个镜头。对应关系：
${where}
不要只看单帧：每一镜都要顺着帧条看动作从哪到哪、表情怎么变、最后停在哪、下一镜怎么接上。画面里的字幕请读出来。
视频信息：标题「${meta.title || ''}」，账号「${meta.owner || ''}」，时长 ${Math.round(meta.duration || 0)} 秒，点赞 ${n(st.like)}、收藏 ${n(st.collect ?? st.favorite)}、转发 ${n(st.share)}、评论 ${n(st.reply)}${st.view != null ? '、播放 ' + st.view : ''}。
简介：${(meta.desc || '').slice(0, 300) || '无'}
配乐：${meta.music || '没拿到曲名'}
口播文字稿：${transcript ? '\n' + transcript : '没有口播'}
热门评论：${comments ? '\n' + comments : '没拿到'}

只根据帧条、文字稿、评论和数据写，看不出的格子写「看不出」，不许空着，不要编。用中文，不要开场白，严格按下面格式输出：
## 全片基调
先定基调再填表：从搞怪卖萌、甜美、搞笑、冷酷、挑衅、燃、治愈里选一个（或「A+B」），下面列 3 条证据，分别来自标题和颜文字/话题、配乐歌词、帧条里的五官动作（评论有就再加一条）。不要凭第一印象：颜文字、萌系话题、童谣式配乐、嘟嘴吐舌扯鬼脸这些都指向搞怪卖萌，浓妆黑衣不等于冷酷。表里每镜的表情都要和这个基调对得上，对不上的回去重看帧条。
## 逐镜动作表
Markdown 表格，每个镜头一行，共 ${shots.length} 行，列固定为：
| ${SHOT_COLUMNS.join(' | ')} |
各列写法：
- 镜号/时间写「镜N 起–止s」。
- 景别·机位·镜头：景别写远/全/中/近/特；机位只能从「${CAMERA_ANGLES.join('、')}」里选，按帧条里人物透视判断，不按习惯填：看到头顶、头大腿短、地面在人物背后是俯拍，完全看不到脸只看到头顶和肩是正顶；腿长头小、看到下巴底和鞋底、鞋底朝镜头是仰拍；镜头贴地拍脚和腿是低角度；眼睛和镜头齐平是平视。最好认的一条：画面里脚和鞋比头大、腿占画面一半以上，就是仰拍或低角度，哪怕前后镜都是俯拍。一镜里机位变了就分开写「前段 X → 后段 Y」。再写广角畸变、运镜。
- 起始姿态写第一帧身体、手、头在哪；动作过程按帧条顺序用「→」连起来；结束姿态→下一镜写最后一帧停在哪、和下一镜怎么接（动作接/匹配剪/遮挡/硬切）。
- 表情变化(强度1-5)：只写五官动作，按「起→变→止」写，每一步写清嘴（嘟嘴、抿嘴、单侧嘴角上挑、张嘴、吐舌、手指扯嘴角）、眉（平、挑一边、皱）、眼（睁圆、眯、wink、翻白眼、上目线看镜头）、头（歪向哪边、低、仰）；不许用冷淡、挑衅、凶、可爱、坏笑这类形容词代替五官动作。强度指动作幅度：1 几乎不动、2 轻微、3 明显、4 夸张、5 鬼脸级，和情绪好坏无关。
- 眼神写看哪、何时变；速度·力度写快慢、顿点、干脆还是软；画面元素写服装道具背景特效；声音写这镜的歌词/音效/重拍；为什么有效写这一镜抓人的点（要和全片基调一致）；复刻要点写必须保留的 1–2 件事。
单元格里不要换行，不要用竖线。
## 全片节奏
总镜数、平均镜长、在哪提速/放慢、情绪曲线（逐镜表情强度连成一串数字）。
## 开头前3秒钩子
## 字幕文案和配乐
## 为什么火
## 我们能借的3条
## 自查
填完表回到帧条逐镜再看一遍，机位要拿每条帧条的中间帧重新判一次透视（比较头和脚哪个大），不许照抄表里写的；每镜一行：「镜N：机位 表里写X/帧条看到Y；表情 表里写X/帧条看到Y；对/已改」。发现不对的先改表再写这一节，最后一句写全表机位分布（正顶几镜、俯拍几镜、平视几镜、仰拍几镜、低角度几镜）。
（开头前3秒钩子到我们能借的3条，每节 2–5 条短句）`;
}
export function parseSections(md) {
  const out = [];
  for (const part of String(md).split(/^#{2,3}\s*/m).slice(1)) {
    const [head, ...rest] = part.split('\n');
    out.push({ title: head.replace(/[*：:]/g, '').trim(), body: rest.join('\n').trim() });
  }
  return out;
}
// 逐镜动作表：取第一张表头带「镜号」的 Markdown 表
export function parseShotTable(md) {
  const lines = String(md || '').split('\n').map(l => l.trim());
  const cells = (l) => l.replace(/^\||\|$/g, '').split('|').map(c => c.trim());
  const at = lines.findIndex(l => l.startsWith('|') && /镜号/.test(l));
  if (at < 0) return null;
  const rows = [];
  for (let i = at + 1; i < lines.length && lines[i].startsWith('|'); i++) if (!/^\|[\s:|-]+\|$/.test(lines[i])) rows.push(cells(lines[i]));
  return { head: cells(lines[at]), rows };
}
export const missingSections = (md) => { const got = parseSections(md).map(s => s.title); return CARD_SECTIONS.filter(s => !got.some(g => g.includes(s))); };

function setRow(id, fields) {
  const keys = Object.keys(fields);
  db.prepare(`UPDATE bench_breakdowns SET ${keys.map(k => k + '=?').join(', ')}, updated_at=? WHERE id=?`).run(...keys.map(k => fields[k]), nowIso(), id);
}
async function watch(url, out) {
  fs.mkdirSync(out, { recursive: true });
  const stdout = await run(UV, ['run', '-q', '--script', config.benchmark?.watchvid || WATCHVID, url, '--out', out, '--keep-video'], WATCHVID_TIMEOUT_MS);
  const index = stdout.trim().split('\n').pop();
  if (!index.endsWith('watchvid-index.md') || !fs.existsSync(index)) throw new Error('抽帧没出结果：' + index.slice(0, 160));
  return path.dirname(index);
}
// 切点：ffmpeg 场景变化检测，太近的切点（闪白、遮挡转场）并成一个
async function cutsOf(video) {
  const err = await new Promise((ok, no) => execFile('ffmpeg', ['-hide_banner', '-i', video, '-vf', "select='gte(scene,0)',metadata=print:key=lavfi.scene_score", '-an', '-f', 'null', '-'], { maxBuffer: 1 << 28, timeout: WATCHVID_TIMEOUT_MS }, (e, _o, er) => e ? no(new Error('切点检测失败：' + String(er || e.message).trim().split('\n').pop())) : ok(String(er))));
  const dur = Number((await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', video], WATCHVID_TIMEOUT_MS)).trim());
  return shotsFromScores([...err.matchAll(/pts_time:([\d.]+)[\s\S]*?scene_score=([\d.]+)/g)].map(m => [Number(m[1]), Number(m[2])]), dur);
}
// 场景分 → 镜头：分数过线的帧按 CUT_MERGE 成簇，每簇取最高分那帧当切点
export function shotsFromScores(scores, dur) {
  const cuts = [];
  for (const [t, v] of scores) {
    if (v < SCENE || t < CUT_MERGE || t > dur - CUT_MERGE) continue;
    const last = cuts[cuts.length - 1];
    if (last && t - last.end <= CUT_MERGE) { last.end = t; if (v > last.v) Object.assign(last, { t, v }); }
    else cuts.push({ t, v, end: t });
  }
  const pts = [0, ...cuts.map(c => c.t)];
  return pts.map((t, i) => ({ start: t, end: pts[i + 1] ?? dur }));
}
export const stripFrames = (d) => Math.min(STRIP_MAX, d < 1 ? STRIP_SHORT : Math.max(STRIP_SHORT, Math.round(d * (d <= 3 ? FPS_MID : FPS_LONG))));
export const stripDir = (id) => path.join(dataDir(), 'strips', String(id));
// 每镜一条连续帧条（横排）存 strips/<id>/shotN.jpg，页面表格里每行配它；再每 PER_SHEET 条竖拼一张发 Muse
async function stripsOf(id, video) {
  const shots = await cutsOf(video);
  const out = stripDir(id); setRow(id, { shots_at: nowIso() }); fs.rmSync(out, { recursive: true, force: true }); fs.mkdirSync(out, { recursive: true });
  for (const [i, x] of shots.entries()) {
    const d = x.end - x.start, k = stripFrames(d), f = path.join(out, `shot${i + 1}.jpg`);
    x.frames = k; x.strip = `shot${i + 1}.jpg`;
    // 来源：帧间白边 6 像素分隔；帧取每段的中点，镜头头尾的转场帧不取
    await run('ffmpeg', ['-y', '-loglevel', 'error', '-ss', String(x.start), '-t', String(d), '-i', video, '-an', '-vf', `fps=${k / d},scale=-2:${FRAME_H},tile=${k}x1:padding=6:color=white`, '-frames:v', '1', '-q:v', '4', f]);
    if (!fs.existsSync(f)) throw new Error(`镜${i + 1} 帧条没抽出来`);
  }
  const sheets = [];
  for (let i = 0; i < shots.length; i += PER_SHEET) {
    const part = shots.slice(i, i + PER_SHEET), f = path.join(out, `sheet${sheets.length + 1}.jpg`);
    const ins = part.flatMap(x => ['-i', path.join(out, x.strip)]);
    // 来源：帧条之间留 16 像素白边，宽度对齐到最宽一条
    const fc = part.map((_, j) => `[${j}:v]pad=w=iw:h=ih+16:x=0:y=0:color=white[p${j}]`).join(';') + ';' + part.map((_, j) => `[p${j}]`).join('') + (part.length > 1 ? `xstack=inputs=${part.length}:layout=${part.map((_, j) => `0_${part.slice(0, j).map((__, q) => `h${q}`).join('+') || 0}`).join('|')}:fill=white` : 'null');
    await run('ffmpeg', ['-y', '-loglevel', 'error', ...ins, '-filter_complex', fc, '-frames:v', '1', '-q:v', '4', f]);
    sheets.push(f);
  }
  return { shots, sheets };
}

const jobs = new Map();
export function startBreakdown(input, deps = {}) {
  const url = videoUrlOf(input);
  db.prepare('INSERT OR IGNORE INTO bench_breakdowns (url, state, created_at, updated_at) VALUES (?,?,?,?)').run(url, 'running', nowIso(), nowIso());
  const row = db.prepare('SELECT * FROM bench_breakdowns WHERE url=?').get(url);
  if (jobs.has('b' + row.id)) return row;
  setRow(row.id, { state: 'running', detail: '正在下视频', shots: null });
  const job = breakdownOne(row.id, url, deps).catch(e => setRow(row.id, { state: 'failed', detail: e.message })).finally(() => jobs.delete('b' + row.id));
  jobs.set('b' + row.id, job);
  return { ...row, job };
}
async function breakdownOne(id, url, { watchvid = watch, ask = askMuse } = {}) {
  const dir = await watchvid(url, path.join(dataDir(), 'watchvid'));
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
  setRow(id, { title: meta.title || '', owner: meta.owner || '', stats: JSON.stringify(meta.stat || {}), detail: '正在按切点分镜、抽每镜的连续帧条' });
  const video = path.join(dir, 'video.mp4');
  if (!fs.existsSync(video)) throw new Error('这条没有视频（图文作品拆不了动作表）');
  const { shots, sheets } = await stripsOf(id, video);
  fs.rmSync(video, { force: true });   // 帧条抽完就删原视频，本机不留
  setRow(id, { frames: shots.length, shots: JSON.stringify(shots.map(({ start, end, frames, strip }) => ({ start: sec(start), end: sec(end), frames, strip }))), detail: `Muse 正在看 ${shots.length} 个镜头的帧条填动作表（两三分钟）` });
  const card = (await ask(breakdownPrompt({ meta, shots, sheets: sheets.length, transcript: readOr(path.join(dir, 'transcript.txt'), TRANSCRIPT_MAX).trim(), comments: readOr(path.join(dir, 'comments.txt'), COMMENTS_MAX).trim() }), sheets)).trim();
  if (!card) throw new Error('Muse 没回内容');
  const miss = missingSections(card), rows = parseShotTable(card)?.rows.length || 0;
  const warn = [miss.length ? `漏了栏目：${miss.join('、')}` : '', rows !== shots.length ? `动作表 ${rows} 行，和 ${shots.length} 个镜头对不上` : ''].filter(Boolean).join('；');
  setRow(id, { state: 'done', card, detail: warn ? `Muse ${warn}，可点「重新拆」` : `拆好了：${shots.length} 个镜头逐镜动作表` });
}

// ---------- 复刻 ----------
const TOPIC_RULES = {
  照原片复刻: '同内容逐镜复刻：全片基调照拆解，镜头数、每镜时长、机位景别、动作和节拍照动作表一镜一镜来，人物换成我们自己的角色（用参考图锁脸，脸和发型每镜一致），表情强度照表、不许加码。',
  历史人文: '历史/神话讲解片：一条主线，90 秒左右约 20–24 镜、字幕 12–16 句大白话；开头讲人用「观众自比+藏名」，讲概念用 0.5 秒视觉爆点；全片画风和版式统一，不堆霓虹字、印章、故障闪、甩屏这类廉价特效。',
  科普技术: '科普讲解片：一屏一个大数字或主意象，第 0 帧就要动；概念用 Remotion 动效讲，角色站边上当讲解员配合动作；90 秒约 20–24 镜、字幕 12–16 句大白话，后段换角度反转收束。',
  宠物日常: '宠物号「橘子芝麻日常」：橘猫「橘子」+黑柴「芝麻」，只用写实风格，不加 BGM、保留现场音效；一个生活小事件讲完整，结尾有反转或萌点。',
  带货广告: '带货视频：讲商品实在的卖点、用带货话术，台词每条都新写；字幕样式固定：大号粗体主字幕+深描边+琥珀荧光划线，白底琥珀边卖点标签弹入，左上角「DAILY·日常好物」；首帧不要过亮。',
};
// 来源：SPEC video-remake-breakdown 第 3 步；angry/snarl/fierce 实测会变狰狞（11-29 黑猫第二版），cold/glare/frown 让黑猫第三版前 2.5 秒变凶（用户 17:17「为啥这么凶狠…人家是搞怪卖萌」）
const SHOT_PROMPT_RULES = `先照拆解的「全片基调」定整条片子的情绪，每镜提示词都不许偏离它。每镜的视频提示词照动作表写成三段：起始姿态 → 动作过程（按拍） → 结束姿态，景别和机位（正顶/俯拍/平视/仰拍/低角度）照表，表里是仰拍的必须写 low-angle / worm's-eye，不许改成俯拍。表情照表里的五官动作逐个翻成英文动作（pout, puffed cheeks, tongue out, head tilt, wink, pulling mouth corners with fingers, looking up at camera with round eyes），强度不许比原片高；绝对不要写 angry、snarl、fierce、menacing、glare、frown、cold、intense stare（会变凶、变狰狞）。首帧图用 Muse 出，画的就是「起始姿态」那一刻；和上一镜是动作接的，首帧写「接上一镜尾帧」。`;
export function remakePrompt({ card, title, topic, lessons }) {
  const same = topic === '照原片复刻';
  return `下面是一条爆款短视频《${title || ''}》的拆解：逐镜动作表 + 全片节奏 + 总结。${same ? '请照这张表逐镜写我们的复刻提示词。' : `请借它火的机制和镜头节奏（不是抄它的剧情、台词和画面），给我们的「${topic}」账号写一条复刻方案。`}
【拆解】
${card}

【我们这类片子的硬要求】${TOPIC_RULES[topic]}
${lessons ? `【我们最近几期复盘的「下次怎么改」，照着调】\n${lessons}\n` : ''}${same ? '' : '【写剧本的要求】先想清楚：观众是谁、片子里谁想要什么、什么挡着、做了什么、带来什么后果；每句台词/字幕都要推动观众往下看，不写解释口号；前 3 秒必须有钩子，结尾留一个能转发的点。\n'}【逐镜提示词要求】${SHOT_PROMPT_RULES}同一角色每镜外形写一致。

只输出下面${same ? '两' : '四'}个标题，不要开场白：
${same ? '' : '## 选题和一句话\n## 借了哪几招\n## 剧本\n'}## 逐镜提示词
Markdown 表格，每镜一行，列：镜号 | 时长 | 对应原片镜 | 首帧（Muse 出图提示词，画起始姿态）| 视频提示词（起始→动作→结束）| 表情 起→止(强度) | 接下一镜
${same ? '## 自查\n逐镜对一遍：表情是不是照表里的五官动作、有没有偏离全片基调或比原片强、机位（尤其仰拍）有没有照表、动作起止有没有漏、镜头接法对不对。' : ''}`;
}
export function startRemake(id, topic, deps = {}) {
  if (!REMAKE_TOPICS.includes(topic)) throw new Error('题材只能选：' + REMAKE_TOPICS.join('、'));
  const row = db.prepare('SELECT * FROM bench_breakdowns WHERE id=?').get(Number(id));
  if (!row) throw new Error('没有这张拆解卡');
  if (!row.card) throw new Error('先等拆解卡出来再复刻');
  if (!row.shots) throw new Error('这张是旧版拆解卡（没有逐镜动作表），先点「重新拆」');
  if (jobs.has('r' + row.id)) return row;
  setRow(row.id, { remake_topic: topic, remake_state: 'running', remake_detail: `Muse 正在按动作表写「${topic}」逐镜提示词（一两分钟）` });
  const ask = deps.ask || askMuse;
  const job = (async () => {
    const out = (await ask(remakePrompt({ card: row.card, title: row.title, topic, lessons: readOr(deps.lessonsPath || LESSONS_PATH, LESSONS_MAX).trim() }), [], 'zjia-remake')).trim();
    if (!out) throw new Error('Muse 没回内容');
    setRow(row.id, { remake_state: 'done', remake: out, remake_detail: `「${topic}」逐镜提示词写好了` });
  })().catch(e => setRow(row.id, { remake_state: 'failed', remake_detail: e.message })).finally(() => jobs.delete('r' + row.id));
  jobs.set('r' + row.id, job);
  return { ...row, job };
}

export function breakdownView() {
  return db.prepare('SELECT * FROM bench_breakdowns ORDER BY id DESC').all().map(r => ({ ...r, stats: r.stats ? JSON.parse(r.stats) : null, shots: r.shots ? JSON.parse(r.shots) : null,
    table: r.shots ? parseShotTable(r.card) : null, tone: r.shots ? parseSections(r.card).find(x => x.title.includes('全片基调')) || null : null,
    sections: r.card ? parseSections(r.card).filter(x => !(r.shots && (x.title.includes('逐镜动作表') || x.title.includes('全片基调')))) : [] }));
}
// 页面上每行的帧条图
export function stripFile(id, name) {
  if (!/^(shot\d+|sheet\d+)\.jpg$/.test(name)) return null;
  const f = path.join(stripDir(Number(id)), name);
  return fs.existsSync(f) ? f : null;
}
export const breakdownRunning = () => jobs.size > 0;
