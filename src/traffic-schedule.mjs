// 每日随机时间自动采集调度：把账号作品与粉丝采集从固定 10:00 日报拆出来，每天在白天窗口内随机挑 1 个不重复时刻执行
import crypto from 'node:crypto';
import { getMeta, setMeta } from './db.mjs';

// 来源：沿用现有守护进程 09:00 体检起算到夜间 21:00 前，避开凌晨非常规操作降低风控特征
export const WINDOW_START_MIN = 9 * 60;
// 来源：晚间 21:00 后不再自动开新采集任务，给当天采集留足时间并错开深夜休息时段
export const WINDOW_END_MIN = 21 * 60;
// 来源：防连续两天随机分钟撞车或过近，至少错开 15 分钟
const MIN_GAP_FROM_PREV_MIN = 15;
// 来源：默认提前规划并展示未来 7 天排期，方便验收连看多天时间不固定且每天一次
export const SCHEDULE_HORIZON_DAYS = 7;

const META_KEY = 'trafficAutoSchedule';

export function localDayOf(now = Date.now()) {
  return new Date(now).toLocaleDateString('sv-SE');
}

export function localMinuteOf(now = Date.now()) {
  const d = new Date(now);
  return d.getHours() * 60 + d.getMinutes();
}

export function addLocalDays(day, delta) {
  const [y, m, d] = day.split('-').map(Number);
  const dt = new Date(y, m - 1, d + delta, 12, 0, 0);
  return dt.toLocaleDateString('sv-SE');
}

export function formatMinute(minute) {
  const h = String(Math.floor(minute / 60)).padStart(2, '0');
  const m = String(minute % 60).padStart(2, '0');
  return `${h}:${m}`;
}

function loadStore(getFn = getMeta) {
  try {
    const parsed = JSON.parse(getFn(META_KEY) || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function saveStore(store, setFn = setMeta) {
  setFn(META_KEY, JSON.stringify(store));
}

function pickRandomMinute(prevMinute, rng = crypto.randomInt, minMinute = WINDOW_START_MIN, maxMinute = WINDOW_END_MIN) {
  const lo = Math.max(WINDOW_START_MIN, Math.min(minMinute, WINDOW_END_MIN - 1));
  const hi = Math.max(lo + 1, maxMinute);
  // 尽量避开与前一天完全相同或 +/-15 分钟内的钟点
  for (let attempt = 0; attempt < 24; attempt++) {
    const candidate = rng(lo, hi);
    if (prevMinute == null) return candidate;
    if (hi - lo <= MIN_GAP_FROM_PREV_MIN * 2) {
      if (candidate !== prevMinute) return candidate;
    } else if (Math.abs(candidate - prevMinute) >= MIN_GAP_FROM_PREV_MIN) {
      return candidate;
    }
  }
  // 兜底保证至少不等于前一天同一分钟
  const fallback = rng(lo, hi);
  if (prevMinute != null && fallback === prevMinute && hi - lo > 1) {
    return fallback + 1 < hi ? fallback + 1 : fallback - 1;
  }
  return fallback;
}

/**
 * 确保从今天起连续 horizonDays 天都已生成每日随机排期；
 * 已生成的日期保持不变，连续两天时间不重复。
 */
export function ensureTrafficSchedule({
  now = Date.now(),
  horizonDays = SCHEDULE_HORIZON_DAYS,
  getFn = getMeta,
  setFn = setMeta,
  rng = crypto.randomInt,
} = {}) {
  const store = loadStore(getFn);
  const today = localDayOf(now);
  const nowMin = localMinuteOf(now);
  let changed = false;

  // 清理 14 天以前的旧排期，保留近期历史方便核对
  const cutoff = addLocalDays(today, -14);
  for (const k of Object.keys(store)) {
    if (k < cutoff) {
      delete store[k];
      changed = true;
    }
  }

  for (let i = 0; i < horizonDays; i++) {
    const day = addLocalDays(today, i);
    if (store[day] && Number.isInteger(store[day].minute)) continue;
    const prevDay = addLocalDays(day, -1);
    const prevMin = Number.isInteger(store[prevDay]?.minute) ? store[prevDay].minute : null;
    // 若当天尚未建排期且当前已过窗口起点、但距窗口结束还有余量，排在当前之后（不误在已过钟点立刻补跑，也不排到明天）
    const minLo = i === 0 && nowMin >= WINDOW_START_MIN && nowMin < WINDOW_END_MIN - 5 ? nowMin + 2 : WINDOW_START_MIN;
    const minute = pickRandomMinute(prevMin, rng, minLo, WINDOW_END_MIN);
    store[day] = {
      day,
      minute,
      time: formatMinute(minute),
      createdAt: new Date(now).toISOString(),
      doneAt: null,
      accountsOk: null,
      followersOk: null,
      aiOk: null,
    };
    changed = true;
  }

  if (changed) saveStore(store, setFn);
  return store;
}

/**
 * 判断此刻是否到达今日随机采集窗口且今日尚未执行过（每天最多一次）。
 */
export function dueTrafficSchedule({ now = Date.now(), getFn = getMeta, setFn = setMeta, rng = crypto.randomInt } = {}) {
  const store = ensureTrafficSchedule({ now, getFn, setFn, rng });
  const today = localDayOf(now);
  const slot = store[today];
  if (!slot || slot.doneAt) return null;
  if (localMinuteOf(now) < slot.minute) return null;
  return slot;
}

export function markTrafficScheduleDone({
  now = Date.now(),
  day = localDayOf(now),
  accountsOk = null,
  followersOk = null,
  aiOk = null,
  getFn = getMeta,
  setFn = setMeta,
} = {}) {
  const store = ensureTrafficSchedule({ now, getFn, setFn });
  const slot = store[day] || { day, minute: localMinuteOf(now), time: formatMinute(localMinuteOf(now)), createdAt: new Date(now).toISOString() };
  slot.doneAt = new Date(now).toISOString();
  if (accountsOk !== null) slot.accountsOk = accountsOk;
  if (followersOk !== null) slot.followersOk = followersOk;
  if (aiOk !== null) slot.aiOk = aiOk;
  store[day] = slot;
  saveStore(store, setFn);
  return slot;
}

/** 只记某天的 Muse 总结进度：'pending' 正在等、true 出了、false 没出；不动采集的完成时间。 */
export function markTrafficAi(day, aiOk, { getFn = getMeta, setFn = setMeta } = {}) {
  const store = loadStore(getFn);
  if (!store[day]) return;
  store[day].aiOk = aiOk;
  saveStore(store, setFn);
}

export const trafficAiState = (day, { getFn = getMeta } = {}) => loadStore(getFn)[day]?.aiOk ?? null;

/**
 * 供网页、CLI 和验收检查使用的排期视图：展示开关状态与未来数天随机排期。
 */
export function trafficScheduleView({ now = Date.now(), cfg = {}, horizonDays = SCHEDULE_HORIZON_DAYS, getFn = getMeta, setFn = setMeta } = {}) {
  const store = ensureTrafficSchedule({ now, horizonDays, getFn, setFn });
  const today = localDayOf(now);
  const days = [];
  for (let i = 0; i < horizonDays; i++) {
    const d = addLocalDays(today, i);
    const s = store[d];
    if (s) {
      days.push({
        day: s.day,
        time: s.time,
        minute: s.minute,
        done: !!s.doneAt,
        doneAt: s.doneAt || null,
        accountsOk: s.accountsOk ?? null,
        followersOk: s.followersOk ?? null,
        aiOk: s.aiOk ?? null,
      });
    }
  }
  return {
    enabled: cfg.accountTrafficAuto === true,
    window: `${formatMinute(WINDOW_START_MIN)}–${formatMinute(WINDOW_END_MIN)}`,
    frequency: '每天 1 次（每天时间随机）',
    todayDone: !!store[today]?.doneAt,
    days,
  };
}

/**
 * 守护进程每日随机采集周期：
 * 到今日随机钟点后每天只执行一次，顺序跑：账号作品（若开启 accountTrafficAuto）→ 粉丝采集 → 异常提醒 → 每日 Muse AI 总结。
 */
export async function runScheduledTrafficCycle({
  now = Date.now(),
  cfg = {},
  getFn = getMeta,
  setFn = setMeta,
  rng = crypto.randomInt,
  collectAccounts = async () => ({ skipped: true }),
  collectFollowersFn = async () => ({}),
  evaluateAlertsFn = async () => {},
  syncBoardFn = async () => {},
  runAiFn = async () => ({ ok: false, skipped: true }),
} = {}) {
  const slot = dueTrafficSchedule({ now, getFn, setFn, rng });
  if (!slot) return null;

  // 先落盘标记今日已触发，防止单次内部报错导致同日 5 分钟后重复抓取触发风控
  markTrafficScheduleDone({ now, day: slot.day, getFn, setFn });

  let accountsOk = null;
  if (cfg.accountTrafficAuto === true) {
    try {
      await collectAccounts();
      accountsOk = true;
    } catch (e) {
      accountsOk = false;
      console.error('定时随机账号作品采集失败：' + e.message);
    }
  }

  let followersOk = false;
  try {
    await collectFollowersFn();
    followersOk = true;
  } catch (e) {
    followersOk = false;
    console.error('定时随机粉丝采集失败：' + e.message);
  }

  await evaluateAlertsFn().catch((e) => console.error('流量异常提醒出错：' + e.message));
  await syncBoardFn().catch((e) => console.error('看板同步出错：' + e.message));

  let aiOk = null;
  if (cfg.accountTrafficAuto === true || followersOk) {
    try {
      const r = await runAiFn();
      aiOk = r?.pending ? null : !!r?.ok;   // pending：在后台等 Muse，写好了由调用方补记
    } catch (e) {
      aiOk = false;
      console.error('每日 Muse 流量总结失败：' + e.message);
    }
  }

  const finalSlot = markTrafficScheduleDone({ now, day: slot.day, accountsOk, followersOk, aiOk, getFn, setFn });
  setFn('metricsSuccessAt', Date.now());
  return finalSlot;
}
