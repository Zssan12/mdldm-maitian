// 流量异常提醒：同龄明显偏低、突然暴涨、连续没采到数据。
import { db, episodes, getTasks, NAMES, getMeta, setMeta } from './db.mjs';
import { config } from './feishu.mjs';
import { notifyDiscordAlert } from './discord.mjs';
import { targetDisplayName } from './douyin-accounts.mjs';

// 来源：调研示例「播放比同类低了七成」，用户 2026-11-28 回「做」采纳该提醒方向。
const DEFAULT_LOW_RATIO = 0.3;
// 来源：调研示例「昨天播放突然涨三倍」，用户 2026-11-28 回「做」采纳该提醒方向。
const DEFAULT_SURGE_FACTOR = 3;
// 来源：调研示例「连续两天没采到数」，用户 2026-11-28 回「做」采纳该提醒方向。
const DEFAULT_NO_DATA_DAYS = 2;
// 来源：现有守护进程每天采一次流量，冷却先按一天，避免同一异常每天重复轰炸。
const DEFAULT_COOLDOWN_HOURS = 24;
// 来源：沿用 review.mjs 的 DAY，按一整天的毫秒数计算发布龄。
const DAY_MS = 864e5;
// 来源：调研示例说「昨天播放突然涨三倍」，暴涨按 24 小时窗口比较。
const SURGE_WINDOW_MS = 24 * 3600e3;
// 来源：沿用 hub.mjs 每日流量采集只看最近 30 天期数的范围。
const COLLECT_WINDOW_DAYS = 30;

const RULE_KEYS = ['low', 'surge', 'noData'];
const num = (v, d) => typeof v === 'number' && Number.isFinite(v) ? v : d;
const bool = (v, d = true) => typeof v === 'boolean' ? v : d;

export function normalizeTrafficAlertConfig(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    low: { enabled: bool(src.low?.enabled), ratio: num(src.low?.ratio, DEFAULT_LOW_RATIO) },
    surge: { enabled: bool(src.surge?.enabled), factor: num(src.surge?.factor, DEFAULT_SURGE_FACTOR) },
    noData: { enabled: bool(src.noData?.enabled), days: num(src.noData?.days, DEFAULT_NO_DATA_DAYS) },
    cooldownHours: num(src.cooldownHours, DEFAULT_COOLDOWN_HOURS),
  };
}

export const trafficAlertConfig = () => normalizeTrafficAlertConfig(config.trafficAlerts || {});

export function validateTrafficAlertConfig(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, error: '提醒设置格式不对' };
  const keys = [...RULE_KEYS, 'cooldownHours'];
  if (Object.keys(body).some(k => !keys.includes(k))) return { ok: false, error: '提醒设置里有不认识的字段' };
  for (const rule of RULE_KEYS) {
    const v = body[rule];
    if (v === undefined) continue;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return { ok: false, error: '提醒规则格式不对' };
    const allowed = rule === 'low' ? ['enabled', 'ratio'] : rule === 'surge' ? ['enabled', 'factor'] : ['enabled', 'days'];
    if (Object.keys(v).some(k => !allowed.includes(k))) return { ok: false, error: '提醒规则里有不认识的字段' };
    if (v.enabled !== undefined && typeof v.enabled !== 'boolean') return { ok: false, error: '开关只能是开或关' };
  }
  const merged = normalizeTrafficAlertConfig(body);
  if (!(merged.low.ratio > 0 && merged.low.ratio < 1)) return { ok: false, error: '偏低阈值要是 0 到 1 之间的小数' };
  if (!(merged.surge.factor > 1)) return { ok: false, error: '暴涨倍数要大于 1' };
  if (!(Number.isInteger(merged.noData.days) && merged.noData.days >= 1)) return { ok: false, error: '没采到数据的天数要是正整数' };
  if (!(Number.isInteger(merged.cooldownHours) && merged.cooldownHours >= 1)) return { ok: false, error: '提醒冷却小时数要是正整数' };
  return { ok: true, config: merged };
}

const bjDay = (t) => new Date(t + 8 * 3600e3).toISOString().slice(0, 10);
const pubAt = (ep) => Date.parse(ep.schedule || ep.created_at);
const short = (n) => (n || '').split(/[｜|]/)[0].trim();
const nickOf = (ep) => (short(ep.name).split(/[，,？?！!：:。]/)[0].trim() || short(ep.name)).slice(0, 16);
const nameOf = (p) => targetDisplayName(p, config) || NAMES[p] || p;
const fmt = (n) => n == null ? '–' : Math.round(n).toLocaleString('en-US');
const pct = (a, b) => b ? `${(a / b * 100).toFixed(0)}%` : '–';

// 某期某平台在时间 t 时的数据：优先用加密采样，没有就用不晚于那天的每日流量。
function at(eid, p, t) {
  const s = db.prepare('SELECT * FROM samples WHERE episode_id=? AND platform=? AND ts<=? ORDER BY ts DESC LIMIT 1').get(eid, p, new Date(t).toISOString().slice(0, 16));
  const m = db.prepare('SELECT * FROM metrics WHERE episode_id=? AND platform=? AND day<=? ORDER BY day DESC LIMIT 1').get(eid, p, bjDay(t));
  const r = s && (!m || s.ts.slice(0, 10) >= m.day) ? s : m;
  return r && r.views != null ? { views: r.views } : null;
}
const median = (xs) => {
  const a = [...xs].sort((x, y) => x - y), mid = Math.floor(a.length / 2);
  return a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
};
const dayIndex = (day) => Math.floor(Date.parse(`${day}T00:00:00+08:00`) / DAY_MS);

function lowIncident(ep, task, cfg, now) {
  const key = `trafficAlert:low:${ep.id}:${task.platform}`;
  const pub = pubAt(ep);
  const ageDays = Math.floor((now - pub) / DAY_MS);
  if (!Number.isFinite(pub) || ageDays < 1) return { key };
  const cur = at(ep.id, task.platform, pub + ageDays * DAY_MS);
  if (!cur) return { key };
  const peers = [];
  for (const other of episodes()) {
    const op = pubAt(other);
    if (other.id === ep.id || !Number.isFinite(op)) continue;
    const m = at(other.id, task.platform, op + ageDays * DAY_MS);
    if (m && m.views > 0) peers.push(m.views);
  }
  if (!peers.length) return { key };
  const base = median(peers);
  if (!(base > 0) || cur.views > base * cfg.low.ratio) return { key };
  return { key, rule: 'low', target: `${ep.id}:${task.platform}`,
    message: `⚠️ 流量异常提醒｜播放明显低于同类\n「${nickOf(ep)}」${nameOf(task.platform)}：发布第 ${ageDays} 天播放 ${fmt(cur.views)}，只有同平台同龄中位数 ${fmt(base)} 的 ${pct(cur.views, base)}，低于设定的 ${pct(cfg.low.ratio, 1)}。` };
}

function surgeIncident(ep, task, cfg, now) {
  const key = `trafficAlert:surge:${ep.id}:${task.platform}`;
  const cur = at(ep.id, task.platform, now), before = at(ep.id, task.platform, now - SURGE_WINDOW_MS);
  if (!cur || !before || !(before.views > 0) || cur.views <= before.views) return { key };
  const factor = cur.views / before.views;
  if (factor < cfg.surge.factor) return { key };
  return { key, rule: 'surge', target: `${ep.id}:${task.platform}`,
    message: `🚀 流量异常提醒｜播放突然暴涨\n「${nickOf(ep)}」${nameOf(task.platform)}：24 小时前播放 ${fmt(before.views)}，现在 ${fmt(cur.views)}，涨到 ${factor.toFixed(1)} 倍，超过设定的 ${cfg.surge.factor} 倍。` };
}

function noDataIncident(platform, firstPub, cfg, now) {
  const key = `trafficAlert:noData:${platform}`;
  const today = bjDay(now);
  const metricDay = db.prepare('SELECT MAX(day) day FROM metrics WHERE platform=?').get(platform)?.day || '';
  const sampleTs = db.prepare('SELECT MAX(ts) ts FROM samples WHERE platform=?').get(platform)?.ts || '';
  const sampleDay = sampleTs ? bjDay(Date.parse(`${sampleTs}:00Z`)) : '';
  const latest = metricDay > sampleDay ? metricDay : sampleDay;
  const missing = latest ? dayIndex(today) - dayIndex(latest) : Math.floor((now - firstPub) / DAY_MS);
  if (!(missing >= cfg.noData.days)) return { key };
  return { key, rule: 'noData', target: platform,
    message: `⚠️ 流量异常提醒｜连续没采到数据\n${nameOf(platform)}：有发布内容在最近 30 天采集范围内，但已连续 ${missing} 天没有新的播放数据（${latest ? `上次是 ${latest}` : '还没有成功采到过'}），达到设定的 ${cfg.noData.days} 天。` };
}

export function detectTrafficAlerts(cfg = trafficAlertConfig(), now = Date.now()) {
  const incidents = [], seen = new Set();
  const eps = episodes();
  const platforms = new Map();
  for (const ep of eps) {
    const tasks = getTasks(ep.id).filter(t => t.state === 'published');
    for (const task of tasks) {
      const low = lowIncident(ep, task, cfg, now);
      seen.add(low.key);
      if (cfg.low.enabled && low.rule) incidents.push(low);
      const surge = surgeIncident(ep, task, cfg, now);
      seen.add(surge.key);
      if (cfg.surge.enabled && surge.rule) incidents.push(surge);
      const first = pubAt(ep);
      if (Number.isFinite(first) && first <= now && now - first < COLLECT_WINDOW_DAYS * DAY_MS) {
        platforms.set(task.platform, Math.min(platforms.get(task.platform) ?? first, first));
      }
    }
  }
  for (const [platform, firstPub] of platforms) {
    const miss = noDataIncident(platform, firstPub, cfg, now);
    seen.add(miss.key);
    if (cfg.noData.enabled && miss.rule) incidents.push(miss);
  }
  return { incidents, seen: [...seen] };
}

const readState = (key) => { try { return JSON.parse(getMeta(key) || '{}'); } catch { return {}; } };
const writeState = (key, state) => setMeta(key, JSON.stringify(state));

export function shouldSendTrafficAlert(key, active, cfg = trafficAlertConfig(), now = Date.now()) {
  const state = readState(key), cooldownMs = cfg.cooldownHours * 3600e3;
  if (!active) {
    if (state.active) writeState(key, { ...state, active: false, activeSince: 0, updatedAt: new Date(now).toISOString() });
    return false;
  }
  if (state.active) {
    const since = state.activeSince || now;
    const alreadySent = state.lastSentAt && state.lastSentAt >= since;
    if (alreadySent) return false;
    const can = !state.lastSentAt || now - state.lastSentAt >= cooldownMs;
    if (can) {
      writeState(key, { ...state, active: true, activeSince: since, lastSentAt: now, updatedAt: new Date(now).toISOString() });
      return true;
    }
    return false;
  }
  const can = !state.lastSentAt || now - state.lastSentAt >= cooldownMs;
  writeState(key, { active: true, activeSince: now, lastSentAt: can ? now : state.lastSentAt || 0, updatedAt: new Date(now).toISOString() });
  return can;
}

export async function evaluateTrafficAlerts({ now = Date.now(), notifyFn = notifyDiscordAlert } = {}) {
  const cfg = trafficAlertConfig();
  const result = detectTrafficAlerts(cfg, now);
  const byKey = new Map(result.incidents.map(x => [x.key, x]));
  const sent = [];
  for (const key of result.seen) {
    const hit = byKey.get(key);
    if (shouldSendTrafficAlert(key, !!hit, cfg, now) && hit) {
      await notifyFn(hit.message);
      sent.push(hit);
    }
  }
  return { ...result, sent };
}

export function trafficAlertBasis() {
  const count = (table) => db.prepare(`SELECT COUNT(*) c FROM ${table}`).get().c;
  return {
    metricRows: count('metrics'),
    sampleRows: count('samples'),
    episodeRows: count('episodes'),
    note: '默认阈值取自用户点头的调研示例；有真实流量数据后可在流量页直接改阈值。',
  };
}
