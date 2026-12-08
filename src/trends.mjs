// 热点选题雷达：借 newsnow 的热榜接口（TrendRadar 用的同一个数据源）抓抖音、B站、微博、知乎热榜，
// 按题材关键词挑出和我们沾边的，早晚各推一条 Discord；看中的收进「选题池」，写剧本时从池里挑。
import { db, getMeta, setMeta } from './db.mjs';
import { config } from './feishu.mjs';
import { notifyDiscordAlert } from './discord.mjs';
import { MUSE, collectMuse, museExtra, museRanToday, markMuseTried } from './trends-muse.mjs';

export const SOURCES = [
  { id: 'douyin', name: '抖音' },
  { id: 'bilibili-hot-search', name: 'B站' },
  { id: 'weibo', name: '微博' },
  { id: 'zhihu', name: '知乎' },
];
// 来源：newsnow 官方部署的接口地址，TrendRadar 默认也从这里取热榜
const DEFAULT_API = 'https://newsnow.busiyi.world/api/s';
// 来源：沿用 hub.mjs 扫发布计划的 30 分钟一轮；newsnow 作者提醒公共接口别抓太频繁
export const FETCH_EVERY_MIN = 30;
// 来源：调研「每天早上和傍晚各一条」；早上沿用守护进程 9 点体检的钟点，傍晚取 18 点
const DEFAULT_PUSH_HOURS = [9, 18];
// 来源：Discord 单条消息上限 2000 字，留余量给开头和结尾链接
const MSG_LIMIT = 1800;
// 来源：沿用 discord.mjs 发送超时 30 秒
const FETCH_TIMEOUT_MS = 30000;
// 来源：调研写的是「新热点」，页面只看最近一天出现过的
const VIEW_WINDOW_MS = 24 * 3600e3;
// 来源：用户成片题材分类（素材库/成片 01_带货广告、03_历史人文、04_科普技术、05_宠物日常）；词是初始清单，页面上能改
export const DEFAULT_TOPICS = [
  { name: '历史人文', words: ['历史', '古代', '朝代', '皇帝', '王朝', '文物', '考古', '博物馆', '故宫', '三国', '秦始皇', '唐朝', '宋朝', '明朝', '清朝', '古墓', '遗址', '非遗', '传统文化', '诗词'] },
  { name: '科普', words: ['科普', '科学', '航天', '宇宙', '天文', '物理', '量子', '火箭', '卫星', '空间站', '航天员', '芯片', '研究发现', '黑洞', '人工智能', '机器人', 'AI'] },
  { name: '宠物', words: ['宠物', '猫咪', '橘猫', '小猫', '狗狗', '柴犬', '萌宠', '铲屎官', '流浪猫', '流浪狗'] },
  { name: '在卖商品', words: ['抽纸', '纸巾', '日用品', '好物'] },
];

db.exec(`
CREATE TABLE IF NOT EXISTS trend_items (source TEXT, item_id TEXT, title TEXT, url TEXT, first_seen TEXT, last_seen TEXT, best_rank INTEGER, last_rank INTEGER, pushed_at TEXT, PRIMARY KEY (source, item_id));
CREATE INDEX IF NOT EXISTS trend_items_seen ON trend_items(last_seen DESC);
CREATE TABLE IF NOT EXISTS topic_pool (id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT, item_id TEXT, title TEXT, url TEXT, topic TEXT, note TEXT, status TEXT, added_at TEXT, UNIQUE (source, item_id));
`);

const SRC_NAME = Object.fromEntries([...SOURCES, MUSE].map(s => [s.id, s.name]));

export function trendConfig(cfg = config) {
  const r = cfg.trendRadar || {};
  return {
    enabled: r.enabled !== false,
    pushHours: Array.isArray(r.pushHours) ? r.pushHours : DEFAULT_PUSH_HOURS,
    topics: Array.isArray(r.topics) ? r.topics : DEFAULT_TOPICS,
    pageUrl: typeof r.pageUrl === 'string' ? r.pageUrl : '',
    api: typeof r.api === 'string' && r.api ? r.api : DEFAULT_API,
  };
}

export function validateTrendSettings(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, error: '设置格式不对' };
  if (Object.keys(body).some(k => !['enabled', 'pushHours', 'topics'].includes(k))) return { ok: false, error: '设置里有不认识的字段' };
  if (typeof body.enabled !== 'boolean') return { ok: false, error: '开关只能是开或关' };
  const hours = body.pushHours;
  if (!Array.isArray(hours) || !hours.length || hours.some(h => !Number.isInteger(h) || h < 0 || h > 23) || new Set(hours).size !== hours.length) return { ok: false, error: '推送钟点要是 0 到 23 的整数，不能重复' };
  const topics = body.topics;
  if (!Array.isArray(topics) || !topics.length) return { ok: false, error: '至少留一个题材' };
  const names = new Set();
  for (const t of topics) {
    if (!t || typeof t.name !== 'string' || !t.name.trim() || !Array.isArray(t.words) || t.words.some(w => typeof w !== 'string')) return { ok: false, error: '题材格式不对' };
    if (names.has(t.name.trim())) return { ok: false, error: `题材「${t.name.trim()}」重复了` };
    names.add(t.name.trim());
  }
  const clean = topics.map(t => ({ name: t.name.trim(), words: [...new Set(t.words.map(w => w.trim()).filter(Boolean))] }));
  if (clean.some(t => !t.words.length)) return { ok: false, error: '每个题材至少一个关键词' };
  return { ok: true, settings: { enabled: body.enabled, pushHours: [...hours].sort((a, b) => a - b), topics: clean } };
}

// 标题命中哪个题材（按题材顺序取第一个命中的）；英文词不分大小写
export function matchTopic(title, topics) {
  const s = String(title || '').toLowerCase();
  for (const t of topics) {
    const w = t.words.find(w => s.includes(w.toLowerCase()));
    if (w) return { topic: t.name, word: w };
  }
  return null;
}

async function fetchSource(id, api) {
  const r = await fetch(`${api}?id=${encodeURIComponent(id)}&latest`, { headers: { 'user-agent': 'Mozilla/5.0 z-jia-trend-radar' }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const j = await r.json();
  if (!Array.isArray(j.items)) throw new Error('返回里没有热榜条目');
  return j.items.filter(x => x && x.title).map(x => ({ id: String(x.id ?? x.title), title: String(x.title).trim(), url: String(x.url || x.mobileUrl || '') }));
}

// 抓一轮热榜写进库；每个平台单独记成败，一个挂了不影响别的
export async function collectTrends({ fetcher, now = Date.now(), cfg = config } = {}) {
  const c = trendConfig(cfg), at = new Date(now).toISOString(), out = [];
  const up = db.prepare(`INSERT INTO trend_items (source, item_id, title, url, first_seen, last_seen, best_rank, last_rank) VALUES (?,?,?,?,?,?,?,?)
    ON CONFLICT(source, item_id) DO UPDATE SET title=excluded.title, url=excluded.url, last_seen=excluded.last_seen, last_rank=excluded.last_rank, best_rank=MIN(trend_items.best_rank, excluded.best_rank)`);
  for (const s of SOURCES) {
    try {
      const items = await (fetcher || fetchSource)(s.id, c.api);
      items.forEach((x, i) => up.run(s.id, x.id, x.title, x.url, at, at, i + 1, i + 1));
      setMeta(`trend:ok:${s.id}`, at); setMeta(`trend:err:${s.id}`, '');
      out.push({ source: s.id, ok: true, count: items.length });
    } catch (e) {
      setMeta(`trend:err:${s.id}`, `${at} ${e.message}`);
      out.push({ source: s.id, ok: false, error: e.message });
    }
  }
  setMeta('trend:lastRun', at);
  return out;
}

const pooled = () => new Set(db.prepare('SELECT source, item_id FROM topic_pool').all().map(r => `${r.source}\n${r.item_id}`));

// 页面和推送共用：最近一天出现过的热榜条目，带题材、在榜时长、还在不在榜
export function trendItems({ now = Date.now(), cfg = config, all = false } = {}) {
  const c = trendConfig(cfg), inPool = pooled();
  const lastOk = Object.fromEntries([...SOURCES, MUSE].map(s => [s.id, getMeta(`trend:ok:${s.id}`) || '']));
  const topicIdx = (n) => { const i = c.topics.findIndex(t => t.name === n); return i < 0 ? c.topics.length : i; };
  const extra = museExtra();
  const rows = db.prepare('SELECT * FROM trend_items WHERE last_seen >= ? ORDER BY last_seen DESC, last_rank').all(new Date(now - VIEW_WINDOW_MS).toISOString());
  return rows.map(r => {
    // 海外条目的题材和理由是 Muse 自己标的；国内热榜按关键词挑
    const x = r.source === MUSE.id ? extra[r.item_id] : null, m = x ? { topic: x.topic || null, word: null } : matchTopic(r.title, c.topics);
    return { source: r.source, sourceName: SRC_NAME[r.source] || r.source, itemId: r.item_id, title: r.title, url: r.url, topic: m?.topic || null, word: m?.word || null,
      platform: x?.platform || null, why: x?.why || null,
      rank: r.last_rank, bestRank: r.best_rank, firstSeen: r.first_seen, lastSeen: r.last_seen, onList: r.last_seen === lastOk[r.source],
      minutes: Math.round((Date.parse(r.last_seen) - Date.parse(r.first_seen)) / 60000), pushedAt: r.pushed_at, inPool: inPool.has(`${r.source}\n${r.item_id}`) };
  }).filter(x => all || x.topic)
    .sort((a, b) => (b.onList - a.onList) || (topicIdx(a.topic) - topicIdx(b.topic)) || a.rank - b.rank);
}

export const onListText = (min) => min < 30 ? '刚上榜' : min < 60 ? `在榜 ${min} 分钟` : `在榜 ${(min / 60).toFixed(min < 600 ? 1 : 0)} 小时`;

// 组一条推送：只要还在榜、沾边、还没推过的；超长就截断并说还有几条
export function buildDigest({ now = Date.now(), cfg = config } = {}) {
  const c = trendConfig(cfg), all = trendItems({ now, cfg }).filter(x => x.onList && !x.pushedAt);
  const fresh = all.filter(x => x.source !== MUSE.id), abroad = all.filter(x => x.source === MUSE.id);
  // 今天试过海外但没成：下一条推送里写一句（只写一次），不重试
  const missAt = (getMeta(`trend:err:${MUSE.id}`) || '').split(' ')[0];
  const abroadMiss = museRanToday(now) && !!missAt && getMeta(`trend:missSaid:${MUSE.id}`) !== missAt && !abroad.length;
  if (!fresh.length && !abroad.length && !abroadMiss) return null;
  // 钟点跟守护进程其余定时一样按本机时间
  const d = new Date(now), slot = d.getHours() < 12 ? '早上' : d.getHours() < 18 ? '下午' : '傍晚';
  const head = `🔥 热点选题雷达 · ${d.getMonth() + 1}/${d.getDate()} ${slot}\n抖音、B站、微博、知乎热榜里和我们题材沾边的新热点 ${fresh.length} 条${abroad.length ? `，海外（Muse 搜 X/YouTube/TikTok）${abroad.length} 条` : ''}`;
  const tail = c.pageUrl ? `\n收进选题池：${c.pageUrl}` : '';
  let body = '', used = [];
  for (const t of c.topics) {
    const xs = fresh.filter(x => x.topic === t.name); if (!xs.length) continue;
    let part = `\n\n**${t.name}**`;
    for (const x of xs) {
      const line = `\n· [${x.sourceName}] ${x.title}（第 ${x.rank} 名，${onListText(x.minutes)}）${x.url ? `\n  <${x.url}>` : ''}`;
      if ((head + body + part + line + tail).length > MSG_LIMIT - 20) break;
      part += line; used.push(x);
    }
    if (part.includes('·')) body += part;
  }
  if (abroad.length || abroadMiss) {
    let part = '\n\n**海外（Muse）**';
    if (abroadMiss) part += '\n海外这次没取到';
    for (const x of abroad) {
      const line = `\n· [${x.platform || '海外'}${x.topic ? '·' + x.topic : ''}] ${x.title}${x.why ? `——${x.why}` : ''}\n  <${x.url}>`;
      if ((head + body + part + line + tail).length > MSG_LIMIT - 20) break;
      part += line; used.push(x);
    }
    body += part;
  }
  const more = fresh.length + abroad.length - used.length;
  return { text: head + body + (more > 0 ? `\n\n还有 ${more} 条没放下，去页面看` : '') + tail, items: used, missAt: abroadMiss ? missAt : '' };
}

export async function pushDigest({ now = Date.now(), cfg = config, send = notifyDiscordAlert } = {}) {
  const d = buildDigest({ now, cfg });
  if (!d) return { ok: true, sent: 0 };
  const r = await send(d.text, { cfg });
  if (!r?.ok) return { ok: false, error: r?.error || '发送失败', sent: 0 };
  const mark = db.prepare('UPDATE trend_items SET pushed_at=? WHERE source=? AND item_id=?'), at = new Date(now).toISOString();
  for (const x of d.items) mark.run(at, x.source, x.itemId);
  if (d.missAt) setMeta(`trend:missSaid:${MUSE.id}`, d.missAt);
  return { ok: true, sent: d.items.length };
}

// 守护进程每轮调一次：到点抓热榜；过了推送钟点且今天这个钟点还没推，先抓一轮再推（只推最近过去的那个钟点，开机晚了不连推两条）
export async function trendRadarTick({ now = Date.now(), cfg = config, fetcher, send, museAsk } = {}) {
  const c = trendConfig(cfg); if (!c.enabled) return null;
  const d = new Date(now), hour = d.getHours(), day = d.toLocaleDateString('sv-SE');
  const slot = c.pushHours.filter(h => h <= hour).at(-1), key = slot == null ? null : `trend:push:${day}:${slot}`;
  const last = Date.parse(getMeta('trend:lastRun') || 0) || 0;
  if (key && !getMeta(key)) {
    setMeta(key, new Date(now).toISOString());
    await collectTrends({ fetcher, now, cfg });
    // 海外每天只搜一次，跟当天第一条推送一起
    if (!museRanToday(now)) { markMuseTried(now); await collectMuse({ now, cfg, ...(museAsk ? { ask: museAsk } : {}) }); }
    return pushDigest({ now, cfg, ...(send ? { send } : {}) });
  }
  if (now - last >= FETCH_EVERY_MIN * 60000) await collectTrends({ fetcher, now, cfg });
  return null;
}

export function trendStatus(cfg = config) {
  return [...SOURCES, MUSE].map(s => ({ id: s.id, name: s.name, okAt: getMeta(`trend:ok:${s.id}`) || '', error: getMeta(`trend:err:${s.id}`) || '' }));
}

// ---------- 选题池 ----------
export const poolList = () => db.prepare("SELECT * FROM topic_pool ORDER BY CASE status WHEN '待做' THEN 0 ELSE 1 END, added_at DESC").all();

export function poolAction(body) {
  const a = body?.action;
  if (a === 'add') {
    const r = db.prepare('SELECT * FROM trend_items WHERE source=? AND item_id=?').get(String(body.source || ''), String(body.itemId || ''));
    const title = r?.title || String(body.title || '').trim();
    if (!title) return { ok: false, error: '没有这条热点，也没写标题' };
    const topic = r ? (r.source === MUSE.id ? museExtra()[r.item_id]?.topic : matchTopic(r.title, trendConfig().topics)?.topic) || '' : String(body.topic || '');
    db.prepare(`INSERT INTO topic_pool (source, item_id, title, url, topic, note, status, added_at) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(source, item_id) DO NOTHING`)
      .run(r ? r.source : 'manual', r ? r.item_id : `manual:${Date.now()}`, title, r?.url || String(body.url || ''), topic, String(body.note || ''), '待做', new Date().toISOString());
    return { ok: true };
  }
  const id = Number(body?.id);
  if (!Number.isInteger(id) || !db.prepare('SELECT 1 FROM topic_pool WHERE id=?').get(id)) return { ok: false, error: '选题池里没有这一条' };
  if (a === 'done' || a === 'todo') { db.prepare('UPDATE topic_pool SET status=? WHERE id=?').run(a === 'done' ? '已做' : '待做', id); return { ok: true }; }
  if (a === 'note') { db.prepare('UPDATE topic_pool SET note=? WHERE id=?').run(String(body.note ?? '').slice(0, 500), id); return { ok: true }; }
  if (a === 'remove') { db.prepare('DELETE FROM topic_pool WHERE id=?').run(id); return { ok: true }; }
  return { ok: false, error: '不认识的操作' };
}
