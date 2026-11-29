// 热点选题雷达的海外来源：每天一次，让 Muse（MuseBridge 本机对话接口，Muse 号走海外网络、能联网搜索）
// 去 X、YouTube、TikTok 搜和我们题材沾边的热门，要它只回 JSON，写进和国内热榜同一张表，选题页和早上推送里显示「Muse·海外」。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { db, getMeta, setMeta } from './db.mjs';
import { config } from './feishu.mjs';

export const MUSE = { id: 'muse', name: 'Muse·海外' };
// 来源：用户 11-29 回复「选题可以搞」时 C酱 列的第 1 件「去 X、YouTube 搜 AI 视频热门玩法和新提示词」，加上雷达现有题材（trends.mjs DEFAULT_TOPICS）
export const MUSE_TOPICS = ['历史人文', '科普', '宠物', '在卖商品', 'AI视频玩法'];
const SESSION_KEY = 'zjia-trends-overseas';
// 来源：MuseBridge 生视频任务最长等 10 分钟量级；11-29 实测带联网搜索的一次对话见交回
const ASK_TIMEOUT_MS = 600000;

db.exec('CREATE TABLE IF NOT EXISTS trend_extra (source TEXT, item_id TEXT, topic TEXT, platform TEXT, why TEXT, PRIMARY KEY (source, item_id));');

export const PROMPT = `Please use web search right now to find what is trending in the last 48 hours on X (Twitter), YouTube and TikTok, for a Chinese short-video creator. Our themes: history & culture, popular science (space, AI, tech), pets (cats, dogs), everyday household products, and AI video tricks / new prompts for AI video generators.
Find 10 to 15 real, specific items (a specific video, post or trend). Only include items you actually found with a working URL — never invent links.
Reply with ONLY a JSON array, no other text. Each element:
{"title_zh": "中文标题（20字内）", "url": "https://...", "platform": "X|YouTube|TikTok", "topic": "${MUSE_TOPICS.join('|')}", "why_zh": "一句话：为什么值得我们做"}`;

const bridgeUrl = (cfg) => (process.env.MAITIAN_MUSE_BRIDGE_URL ?? cfg.muse?.bridgeUrl ?? 'http://127.0.0.1:18610').replace(/\/$/, '');
// 密钥只从 MuseBridge 自己的本机密钥文件读（同 web.mjs museBridgeKey）
const bridgeKey = () => (fs.readFileSync(path.join(os.homedir(), '.config/bothouse/muse-local.env'), 'utf8').match(/^MUSE_LOCAL_API_KEY=(.+)$/m) || [])[1]?.trim() || '';

async function askMuse(prompt, cfg) {
  const r = await fetch(bridgeUrl(cfg) + '/v1/chat/completions', {
    method: 'POST', headers: { authorization: 'Bearer ' + bridgeKey(), 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'muse', messages: [{ role: 'user', content: prompt }], session_key: SESSION_KEY, new_thread: true }),
    signal: AbortSignal.timeout(ASK_TIMEOUT_MS),
  });
  if (!r.ok) throw new Error(`MuseBridge HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
  return (await r.json()).choices?.[0]?.message?.content || '';
}

// Muse 回的文字里取出 JSON 数组（它有时会包一层 ```json）
export function parseMuseItems(text) {
  const s = String(text), a = s.indexOf('['), b = s.lastIndexOf(']');
  if (a < 0 || b < a) throw new Error('Muse 没回 JSON 列表：' + s.slice(0, 120));
  const arr = JSON.parse(s.slice(a, b + 1));
  return arr.filter(x => x && typeof x.title_zh === 'string' && /^https?:\/\//.test(x.url || ''))
    .map(x => ({ id: x.url.trim(), title: x.title_zh.trim(), url: x.url.trim(), platform: String(x.platform || ''), topic: MUSE_TOPICS.includes(x.topic) ? x.topic : '', why: String(x.why_zh || '').trim() }));
}

// 搜一轮写进库；失败只记下来，不重试（调用方在推送里写一句没取到）
export async function collectMuse({ now = Date.now(), cfg = config, ask = askMuse } = {}) {
  const at = new Date(now).toISOString();
  try {
    const raw = await ask(PROMPT, cfg);
    setMeta('trend:raw:muse', raw);
    const items = parseMuseItems(raw);
    if (!items.length) throw new Error('Muse 回的列表是空的');
    const up = db.prepare(`INSERT INTO trend_items (source, item_id, title, url, first_seen, last_seen, best_rank, last_rank) VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(source, item_id) DO UPDATE SET title=excluded.title, url=excluded.url, last_seen=excluded.last_seen, last_rank=excluded.last_rank, best_rank=MIN(trend_items.best_rank, excluded.best_rank)`);
    const ex = db.prepare('INSERT OR REPLACE INTO trend_extra (source, item_id, topic, platform, why) VALUES (?,?,?,?,?)');
    items.forEach((x, i) => { up.run(MUSE.id, x.id, x.title, x.url, at, at, i + 1, i + 1); ex.run(MUSE.id, x.id, x.topic, x.platform, x.why); });
    setMeta(`trend:ok:${MUSE.id}`, at); setMeta(`trend:err:${MUSE.id}`, '');
    return { source: MUSE.id, ok: true, count: items.length };
  } catch (e) {
    setMeta(`trend:err:${MUSE.id}`, `${at} ${e.message}`);
    return { source: MUSE.id, ok: false, error: e.message };
  }
}

export const museExtra = () => Object.fromEntries(db.prepare('SELECT * FROM trend_extra WHERE source=?').all(MUSE.id).map(r => [r.item_id, r]));
export const museRanToday = (now = Date.now()) => (getMeta(`trend:try:${MUSE.id}`) || '') === new Date(now).toLocaleDateString('sv-SE');
export const markMuseTried = (now = Date.now()) => setMeta(`trend:try:${MUSE.id}`, new Date(now).toLocaleDateString('sv-SE'));

