// 账号受众与粉丝画像采集、归一化存储与只读摘要（不编造缺失字段，未达门槛/平台未提供如实记录）
import fs from 'node:fs';
import { CFG } from './feishu.mjs';
import { accountTargets } from './account-targets.mjs';
import { verifyDouyinAccountIdentity, readDouyinPageIdentity } from './douyin-accounts.mjs';
import { getXhsSiteOrigin, hasRememberedXhsSite, setXhsSiteOrigin, xhsAlternativeOrigin, xhsUrlsForOrigin } from './xhs-accounts.mjs';
import * as drv from './driver.mjs';

// 来源：2026-12-01 实测抖音创作者中心页面原文「粉丝数达到300可查看粉丝画像」
export const DOUYIN_PORTRAIT_MIN_FANS = 300;
// 来源：沿用抖音创作者中心 300 粉画像解锁门槛，低于该样本量时附加低样本参考提示
export const LOW_SAMPLE_AUDIENCE_THRESHOLD = 300;
// 来源：沿用 traffic-analytics.mjs TOP_BOTTOM_LIMIT，地域/兴趣/关键词列表最多保留前 8 项保持清爽
export const AUDIENCE_TOP_LIMIT = 8;
// 来源：沿用 account-traffic.mjs 北京时间 UTC+8 日期切分口径
const BJ_OFFSET_MS = 8 * 3600e3;
// 来源：沿用 followers.mjs XHS/B站后台页面渲染等待 3000ms
const PAGE_READY_WAIT_MS = 3000;
// 来源：沿用 account-douyin.mjs 交互式打开抖音页面后的就绪等待 3500ms
const DOUYIN_TAB_WAIT_MS = 3500;
// 来源：沿用 followers.mjs 小红书粉丝页等待 6000ms
const XHS_TAB_WAIT_MS = 6000;
// 来源：沿用 account-bilibili.mjs 与 account-douyin.mjs 单次接口请求 15000ms 超时
const FETCH_TIMEOUT_MS = 15000;
// 来源：单页内执行 evaluate 的 20000ms 超时保护（沿用 account-douyin.mjs）
const EVAL_TIMEOUT_MS = 20000;
// 来源：沿用 account-traffic.mjs 近 30 天历史窗口
const AUDIENCE_HISTORY_DAYS = 30;
// 来源：百分比满值 100，用于将小数/比例规范化为 0–100 区间
const PCT_SCALE = 100;

const VALID_STATUSES = new Set(['available', 'below_threshold', 'unavailable', 'error']);
const GENDER_LABELS = { male: '男', female: '女', unknown: '未知', 男: '男', 女: '女', 男性: '男', 女性: '女' };
const GENDER_KEYS = { male: 'male', female: 'female', unknown: 'unknown', 男: 'male', 女: 'female', 男性: 'male', 女性: 'female' };

export function initAccountAudience(conn) {
  conn.exec(`CREATE TABLE IF NOT EXISTS account_audience_snapshots (
    day TEXT NOT NULL,
    platform TEXT NOT NULL,
    source_type TEXT NOT NULL DEFAULT 'followers',
    status TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    sample_size INTEGER,
    threshold_min INTEGER,
    gender_json TEXT NOT NULL DEFAULT '[]',
    age_json TEXT NOT NULL DEFAULT '[]',
    region_json TEXT NOT NULL DEFAULT '[]',
    active_hours_json TEXT NOT NULL DEFAULT '[]',
    interests_json TEXT NOT NULL DEFAULT '[]',
    extra_json TEXT NOT NULL DEFAULT '{}',
    collected_at TEXT NOT NULL,
    PRIMARY KEY (day, platform, source_type)
  );`);
}

function bjDayOf(isoOrMs = Date.now()) {
  const ms = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs);
  return new Date((Number.isFinite(ms) ? ms : Date.now()) + BJ_OFFSET_MS).toISOString().slice(0, 10);
}

function safeJsonParse(raw, fallback) {
  try {
    const parsed = JSON.parse(raw);
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

function toNumber(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim()) {
    const n = Number(v.trim().replace(/%$/, ''));
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function round1(n) {
  return Math.round(n * 10) / 10;
}

function normalizeDistList(list, { limit = null, sortDesc = false, labelMap = null, keyMap = null, alreadyFraction = false } = {}) {
  if (!Array.isArray(list) || !list.length) return [];
  const rawItems = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const rawLabel = String(item.label ?? item.name ?? item.title ?? item.key ?? '').trim();
    const rawVal = toNumber(item.pct ?? item.percent ?? item.ratio ?? item.count ?? item.value);
    if (!rawLabel || rawVal == null || rawVal < 0) continue;
    rawItems.push({ rawLabel, rawVal });
  }
  if (!rawItems.length) return [];

  const maxVal = Math.max(...rawItems.map(x => x.rawVal));
  const sumVal = rawItems.reduce((s, x) => s + x.rawVal, 0);
  // 若平台返回的是 0~1 小数分布（例如 0.67 / 0.33），自动换算为 0~100 百分比
  const isFraction = alreadyFraction || (maxVal <= 1 && sumVal > 0 && sumVal <= 1.05);
  const mapped = rawItems.map(({ rawLabel, rawVal }) => {
    const pct = round1(isFraction ? rawVal * PCT_SCALE : rawVal);
    const label = labelMap?.[rawLabel] || labelMap?.[rawLabel.toLowerCase()] || rawLabel;
    const key = keyMap?.[rawLabel] || keyMap?.[rawLabel.toLowerCase()] || null;
    return key ? { key, label, pct } : { label, pct };
  });
  if (sortDesc) mapped.sort((a, b) => b.pct - a.pct);
  // 实测部分刚过门槛/待产出账号会返回全 0 占位分布（如 douyin@hao2），全 0 视作平台暂无有效占比
  if (!mapped.some(x => x.pct > 0)) return [];
  return limit != null ? mapped.slice(0, limit) : mapped;
}

function normalizeActiveHours(list) {
  if (!Array.isArray(list) || !list.length) return [];
  const valid = list
    .map(item => {
      const label = String(item?.label ?? item?.hour ?? item?.name ?? '').trim();
      const val = toNumber(item?.pct ?? item?.count ?? item?.value);
      return label && val != null && val >= 0 ? { label, value: val } : null;
    })
    .filter(Boolean);
  if (!valid.length) return [];
  const total = valid.reduce((s, x) => s + x.value, 0);
  // 抖音 active_time_range 实测为相对权重/排序分值（1,2,3），不强行伪装成百分比
  const isPct = total >= 95 && total <= 105;
  return valid
    .map(x => ({ label: x.label, value: round1(x.value), isPct }))
    .sort((a, b) => b.value - a.value)
    .slice(0, AUDIENCE_TOP_LIMIT);
}

/**
 * 解析抖音创作者后台 `/janus/douyin/creator/bff/data/fans/summary/v2` 返回。
 */
export function parseDouyinAudienceSummary(body, { portalUrl = 'https://creator.douyin.com/creator-micro/data-center/operation' } = {}) {
  if (!body || typeof body !== 'object') {
    return { sourceType: 'followers', status: 'error', reason: '抖音画像接口响应为空', sampleSize: null, thresholdMin: DOUYIN_PORTRAIT_MIN_FANS, gender: [], age: [], region: [], activeHours: [], interests: [], extra: { portalUrl } };
  }
  const code = body.status_code ?? body.BaseResp?.StatusCode;
  if (code === 8 || code === 401) {
    return { sourceType: 'followers', status: 'error', reason: '抖音未登录或登录态失效', sampleSize: null, thresholdMin: DOUYIN_PORTRAIT_MIN_FANS, gender: [], age: [], region: [], activeHours: [], interests: [], extra: { portalUrl } };
  }
  if (code !== 0) {
    return { sourceType: 'followers', status: 'error', reason: `抖音画像接口返回错误(${code ?? '未知'})`, sampleSize: null, thresholdMin: DOUYIN_PORTRAIT_MIN_FANS, gender: [], age: [], region: [], activeHours: [], interests: [], extra: { portalUrl } };
  }

  const sampleSize = Number.isSafeInteger(body.fans_cnt_sum) ? body.fans_cnt_sum : toNumber(body.fans_cnt_sum);
  const gender = normalizeDistList(body.gender_distribution, { sortDesc: true, labelMap: GENDER_LABELS, keyMap: GENDER_KEYS });
  const age = normalizeDistList(body.age_distribution);
  const region = normalizeDistList(body.city_distribution, { limit: AUDIENCE_TOP_LIMIT, sortDesc: true });
  const activeHours = normalizeActiveHours(body.active_time_range);
  const interests = normalizeDistList(body.fans_interest_distribution, { limit: AUDIENCE_TOP_LIMIT, sortDesc: true });
  const devices = normalizeDistList(body.device_brand_distribution, { limit: AUDIENCE_TOP_LIMIT, sortDesc: true });
  const activeLevels = normalizeDistList(body.active_levels, { sortDesc: true });
  const keywords = Array.isArray(body.fans_portrait?.like_item_keyword)
    ? body.fans_portrait.like_item_keyword
      .map(k => ({ label: String(k?.name || '').trim(), score: toNumber(k?.value) }))
      .filter(k => k.label && k.score != null)
      .slice(0, AUDIENCE_TOP_LIMIT)
    : [];

  const hasPortrait = Boolean(gender.length || age.length || region.length || activeHours.length || interests.length || keywords.length);
  if (hasPortrait) {
    return {
      sourceType: 'followers',
      status: 'available',
      reason: '',
      sampleSize: sampleSize != null ? Math.round(sampleSize) : null,
      thresholdMin: DOUYIN_PORTRAIT_MIN_FANS,
      gender,
      age,
      region,
      activeHours,
      interests,
      extra: { devices, activeLevels, keywords, portalUrl },
    };
  }

  const belowThreshold = body.has_fans_manage_permission === false
    || (sampleSize != null && sampleSize < DOUYIN_PORTRAIT_MIN_FANS);
  if (belowThreshold) {
    return {
      sourceType: 'followers',
      status: 'below_threshold',
      reason: `未达门槛：当前粉丝 ${sampleSize ?? '不足'}，抖音需满 ${DOUYIN_PORTRAIT_MIN_FANS} 粉次日产出粉丝画像`,
      sampleSize: sampleSize != null ? Math.round(sampleSize) : null,
      thresholdMin: DOUYIN_PORTRAIT_MIN_FANS,
      gender: [],
      age: [],
      region: [],
      activeHours: [],
      interests: [],
      extra: { portalUrl },
    };
  }

  return {
    sourceType: 'followers',
    status: 'unavailable',
    reason: '抖音后台暂无粉丝画像数据（可能尚未满次日统计周期）',
    sampleSize: sampleSize != null ? Math.round(sampleSize) : null,
    thresholdMin: DOUYIN_PORTRAIT_MIN_FANS,
    gender: [],
    age: [],
    region: [],
    activeHours: [],
    interests: [],
    extra: { portalUrl },
  };
}

function parsePctPairsFromSection(sectionText) {
  if (!sectionText || /暂无数据/.test(sectionText)) return [];
  const items = [];
  const re = /([^\s\n%:：]{1,18})[\s:：]+(\d+(?:\.\d+)?)\s*%/g;
  for (const m of sectionText.matchAll(re)) {
    const label = m[1].trim();
    const pct = toNumber(m[2]);
    if (label && pct != null && pct >= 0 && pct <= PCT_SCALE) {
      items.push({ label, pct: round1(pct) });
    }
  }
  return items;
}

function sliceBetween(text, startHeading, stopHeadings) {
  const idx = text.indexOf(startHeading);
  if (idx < 0) return '';
  const tail = text.slice(idx + startHeading.length);
  let end = tail.length;
  for (const h of stopHeadings) {
    const pos = tail.indexOf(h);
    if (pos >= 0 && pos < end) end = pos;
  }
  return tail.slice(0, end);
}

/**
 * 解析小红书 `/statistics/fans-data` 已渲染页面文本（遵守 AGENTS.md：只读渲染结果，不在页内调小红书接口）。
 */
export function parseXhsFansPageText(text, { portalUrl = 'https://creator.xiaohongshu.com/statistics/fans-data' } = {}) {
  const raw = String(text || '');
  if (!raw.trim() || /扫码登录|手机号登录|验证码登录|Log in|Sign in/i.test(raw)) {
    return { sourceType: 'followers', status: 'error', reason: '小红书未登录或页面未就绪', sampleSize: null, thresholdMin: null, gender: [], age: [], region: [], activeHours: [], interests: [], extra: { portalUrl } };
  }
  const fansMatch = raw.match(/总粉丝数\s*\n?\s*([\d,]+)/);
  const sampleSize = fansMatch ? Number(fansMatch[1].replace(/,/g, '')) : null;

  const stops = ['性别分布', '年龄分布', '兴趣分布', '地域分布', '粉丝来源', '完整地域数据'];
  const genderRaw = parsePctPairsFromSection(sliceBetween(raw, '性别分布', stops));
  const gender = normalizeDistList(genderRaw, { sortDesc: true, labelMap: GENDER_LABELS, keyMap: GENDER_KEYS });
  const age = normalizeDistList(parsePctPairsFromSection(sliceBetween(raw, '年龄分布', stops)));
  const interests = normalizeDistList(parsePctPairsFromSection(sliceBetween(raw, '兴趣分布', stops)), { limit: AUDIENCE_TOP_LIMIT, sortDesc: true });
  const region = normalizeDistList(parsePctPairsFromSection(sliceBetween(raw, '地域分布', stops)), { limit: AUDIENCE_TOP_LIMIT, sortDesc: true });
  const sources = normalizeDistList(parsePctPairsFromSection(sliceBetween(raw, '粉丝来源', ['创作服务平台', '活动中心'])), { limit: AUDIENCE_TOP_LIMIT, sortDesc: true });

  const hasPortrait = Boolean(gender.length || age.length || region.length || interests.length);
  if (hasPortrait) {
    return {
      sourceType: 'followers',
      status: 'available',
      reason: '',
      sampleSize: Number.isSafeInteger(sampleSize) ? sampleSize : null,
      thresholdMin: null,
      gender,
      age,
      region,
      activeHours: [],
      interests,
      extra: { sources, portalUrl },
    };
  }

  return {
    sourceType: 'followers',
    status: 'unavailable',
    reason: `平台未提供或未达门槛：小红书粉丝画像显示暂无数据${sampleSize != null ? `（当前粉丝 ${sampleSize}）` : ''}${sources.length ? '，已顺带读取粉丝来源' : ''}`,
    sampleSize: Number.isSafeInteger(sampleSize) ? sampleSize : null,
    thresholdMin: null,
    gender: [],
    age: [],
    region: [],
    activeHours: [],
    interests: [],
    extra: { sources, portalUrl },
  };
}

/**
 * 解析 B 站 `/x/web/data/fan` 粉丝画像接口返回。
 */
export function parseBilibiliFanPortrait(payload, { followers = null, portalUrl = 'https://member.bilibili.com/platform/data-up/index' } = {}) {
  if (!payload || typeof payload !== 'object') {
    return { sourceType: 'followers', status: 'error', reason: 'B站粉丝画像接口响应为空', sampleSize: followers, thresholdMin: null, gender: [], age: [], region: [], activeHours: [], interests: [], extra: { portalUrl } };
  }
  if (payload.code === -101) {
    return { sourceType: 'followers', status: 'error', reason: 'B站没有登录', sampleSize: followers, thresholdMin: null, gender: [], age: [], region: [], activeHours: [], interests: [], extra: { portalUrl } };
  }
  if (payload.code !== 0) {
    return { sourceType: 'followers', status: 'error', reason: `B站粉丝画像接口返回错误(${payload.code})`, sampleSize: followers, thresholdMin: null, gender: [], age: [], region: [], activeHours: [], interests: [], extra: { portalUrl } };
  }
  const d = payload.data;
  if (!d || typeof d !== 'object') {
    return {
      sourceType: 'followers',
      status: 'unavailable',
      reason: `平台未提供或未达门槛：B站粉丝画像接口返回空${followers != null ? `（当前粉丝 ${followers}）` : ''}`,
      sampleSize: followers,
      thresholdMin: null,
      gender: [],
      age: [],
      region: [],
      activeHours: [],
      interests: [],
      extra: { portalUrl },
    };
  }
  const toPairs = (obj) => {
    if (Array.isArray(obj)) return obj;
    if (!obj || typeof obj !== 'object') return [];
    return Object.entries(obj).map(([label, count]) => ({ label, count: toNumber(count) })).filter(x => x.count != null);
  };
  const gender = normalizeDistList(toPairs(d.sex_map || d.gender), { sortDesc: true, labelMap: GENDER_LABELS, keyMap: GENDER_KEYS });
  const age = normalizeDistList(toPairs(d.age_map || d.age));
  const region = normalizeDistList(toPairs(d.area_map || d.area || d.region), { limit: AUDIENCE_TOP_LIMIT, sortDesc: true });
  const hasPortrait = Boolean(gender.length || age.length || region.length);
  return {
    sourceType: 'followers',
    status: hasPortrait ? 'available' : 'unavailable',
    reason: hasPortrait ? '' : '平台未提供或未达门槛：B站粉丝画像暂无分布数据',
    sampleSize: followers,
    thresholdMin: null,
    gender,
    age,
    region,
    activeHours: [],
    interests: [],
    extra: { portalUrl },
  };
}

export function saveAccountAudience(conn, platform, snapshot, now = new Date().toISOString()) {
  if (!platform || typeof platform !== 'string') throw new Error('账号标识无效');
  const status = VALID_STATUSES.has(snapshot?.status) ? snapshot.status : 'error';
  const sourceType = snapshot?.sourceType === 'viewers' ? 'viewers' : 'followers';
  const day = bjDayOf(now);

  // 若当日已有有效或明确的门槛/暂无快照，临时性采集错误不覆盖当日既有可用快照
  if (status === 'error') {
    const existing = conn.prepare('SELECT status FROM account_audience_snapshots WHERE day=? AND platform=? AND source_type=?').get(day, platform, sourceType);
    if (existing && existing.status !== 'error') return { skippedOverwrite: true, day, platform, status: existing.status };
  }

  const sampleSize = Number.isSafeInteger(snapshot?.sampleSize) ? snapshot.sampleSize : null;
  const thresholdMin = Number.isSafeInteger(snapshot?.thresholdMin) ? snapshot.thresholdMin : null;
  conn.prepare(`INSERT INTO account_audience_snapshots (
      day, platform, source_type, status, reason, sample_size, threshold_min,
      gender_json, age_json, region_json, active_hours_json, interests_json, extra_json, collected_at
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(day, platform, source_type) DO UPDATE SET
      status=excluded.status,
      reason=excluded.reason,
      sample_size=COALESCE(excluded.sample_size, account_audience_snapshots.sample_size),
      threshold_min=COALESCE(excluded.threshold_min, account_audience_snapshots.threshold_min),
      gender_json=excluded.gender_json,
      age_json=excluded.age_json,
      region_json=excluded.region_json,
      active_hours_json=excluded.active_hours_json,
      interests_json=excluded.interests_json,
      extra_json=excluded.extra_json,
      collected_at=excluded.collected_at`)
    .run(
      day,
      platform,
      sourceType,
      status,
      String(snapshot?.reason || '').slice(0, 300),
      sampleSize,
      thresholdMin,
      JSON.stringify(Array.isArray(snapshot?.gender) ? snapshot.gender : []),
      JSON.stringify(Array.isArray(snapshot?.age) ? snapshot.age : []),
      JSON.stringify(Array.isArray(snapshot?.region) ? snapshot.region : []),
      JSON.stringify(Array.isArray(snapshot?.activeHours) ? snapshot.activeHours : []),
      JSON.stringify(Array.isArray(snapshot?.interests) ? snapshot.interests : []),
      JSON.stringify(snapshot?.extra && typeof snapshot.extra === 'object' ? snapshot.extra : {}),
      now,
    );
  return { skippedOverwrite: false, day, platform, status };
}

function hydrateAudienceRow(row) {
  if (!row) return null;
  const sampleSize = Number.isSafeInteger(row.sample_size) ? row.sample_size : null;
  const thresholdMin = Number.isSafeInteger(row.threshold_min) ? row.threshold_min : null;
  const lowSample = row.status === 'available' && sampleSize != null && sampleSize < LOW_SAMPLE_AUDIENCE_THRESHOLD;
  return {
    platform: row.platform,
    day: row.day,
    sourceType: row.source_type || 'followers',
    status: row.status,
    reason: row.reason || '',
    sampleSize,
    thresholdMin,
    lowSample,
    gender: safeJsonParse(row.gender_json, []),
    age: safeJsonParse(row.age_json, []),
    region: safeJsonParse(row.region_json, []),
    activeHours: safeJsonParse(row.active_hours_json, []),
    interests: safeJsonParse(row.interests_json, []),
    extra: safeJsonParse(row.extra_json, {}),
    collectedAt: row.collected_at || null,
  };
}

/**
 * 读取指定账号列表的最新受众画像快照（保留最近 30 天内最近一次非 error 快照；若从未成功则返回 error 或未采集状态）。
 */
export function getAccountAudienceView(conn, ids) {
  if (!Array.isArray(ids) || !ids.length) {
    return { accounts: [], availableCount: 0, belowThresholdCount: 0, unavailableCount: 0, notCollectedCount: 0, latestCollectedAt: null };
  }
  const placeholders = ids.map(() => '?').join(',');
  const rows = conn.prepare(`SELECT * FROM account_audience_snapshots
    WHERE platform IN (${placeholders}) AND day >= date('now', '-${AUDIENCE_HISTORY_DAYS} day')
    ORDER BY day DESC, collected_at DESC`).all(...ids);

  const byPlat = new Map();
  for (const r of rows) {
    const arr = byPlat.get(r.platform) || [];
    arr.push(r);
    byPlat.set(r.platform, arr);
  }

  const accounts = ids.map(id => {
    const list = byPlat.get(id) || [];
    const best = list.find(r => r.status !== 'error') || list[0] || null;
    if (!best) {
      return {
        platform: id,
        day: '',
        sourceType: 'followers',
        status: 'not_collected',
        reason: '尚未采集粉丝画像（将在每日采集或点击「采集账号流量」时自动获取）',
        sampleSize: null,
        thresholdMin: id.startsWith('douyin') ? DOUYIN_PORTRAIT_MIN_FANS : null,
        lowSample: false,
        gender: [],
        age: [],
        region: [],
        activeHours: [],
        interests: [],
        extra: {},
        collectedAt: null,
      };
    }
    const hydrated = hydrateAudienceRow(best);
    const latest = list[0];
    if (latest && latest !== best && latest.status === 'error' && latest.reason) {
      hydrated.latestError = latest.reason;
    }
    return hydrated;
  });

  const collectedTimes = accounts.map(a => a.collectedAt).filter(Boolean).sort();
  return {
    accounts,
    availableCount: accounts.filter(a => a.status === 'available').length,
    belowThresholdCount: accounts.filter(a => a.status === 'below_threshold').length,
    unavailableCount: accounts.filter(a => a.status === 'unavailable').length,
    notCollectedCount: accounts.filter(a => a.status === 'not_collected').length,
    latestCollectedAt: collectedTimes.at(-1) || null,
  };
}

/**
 * 生成给 Muse（账号复盘 / 每日流量总结）使用的受众画像结构化摘要（仅列实测产出，缺失不编造）。
 */
export function formatAudienceForAi(audienceView, accountNames = new Map()) {
  const list = audienceView?.accounts || [];
  if (!list.length) return '';
  const nameOf = (id) => (accountNames instanceof Map ? accountNames.get(id) : accountNames?.[id]) || id;
  const lines = ['\n【受众与粉丝画像（仅列平台实测产出，未达门槛/未提供如实标注）】'];

  for (const a of list) {
    const label = `${nameOf(a.platform)}（${a.platform}）`;
    if (a.status === 'available') {
      const parts = [];
      if (a.gender?.length) parts.push(`性别 ${a.gender.map(g => `${g.label} ${g.pct.toFixed(1)}%`).join(' / ')}`);
      if (a.age?.length) parts.push(`年龄 ${a.age.map(x => `${x.label} ${x.pct.toFixed(1)}%`).join('、')}`);
      if (a.region?.length) parts.push(`地域Top5 ${a.region.slice(0, 5).map(x => `${x.label} ${x.pct.toFixed(1)}%`).join('、')}`);
      if (a.activeHours?.length) parts.push(`活跃时段 ${a.activeHours.slice(0, 3).map(x => x.isPct ? `${x.label}(${x.value}%)` : x.label).join('、')}`);
      if (a.interests?.length) parts.push(`粉丝兴趣 ${a.interests.slice(0, 5).map(x => `${x.label} ${x.pct.toFixed(1)}%`).join('、')}`);
      if (a.extra?.activeLevels?.length) parts.push(`活跃度 ${a.extra.activeLevels.map(x => `${x.label} ${x.pct.toFixed(1)}%`).join(' / ')}`);
      if (a.extra?.keywords?.length) parts.push(`偏好关键词 ${a.extra.keywords.slice(0, 5).map(k => k.label).join('、')}`);
      const sampleTag = a.sampleSize != null ? `粉丝样本 ${a.sampleSize}${a.lowSample ? '（样本偏少仅参考）' : ''}` : '样本未知';
      lines.push(`- ${label}［${sampleTag}，快照 ${a.day}］：${parts.join('；')}。`);
    } else if (a.status === 'below_threshold') {
      lines.push(`- ${label}［快照 ${a.day}］：${a.reason || '未达平台粉丝画像展示门槛'}。`);
    } else if (a.status === 'unavailable') {
      const src = a.extra?.sources?.length ? `；粉丝来源：${a.extra.sources.map(s => `${s.label} ${s.pct.toFixed(1)}%`).join('、')}` : '';
      lines.push(`- ${label}［快照 ${a.day}］：${a.reason || '平台未提供粉丝画像'}${src}。`);
    } else if (a.status === 'error') {
      lines.push(`- ${label}［快照 ${a.day}］：画像采集失败（${a.reason || '未知错误'}）。`);
    } else {
      lines.push(`- ${label}：尚未采集粉丝画像。`);
    }
  }
  return lines.join('\n');
}

export async function fetchDouyinAudienceInTab(tab, evalFn = drv.evaluate) {
  const res = await evalFn(tab, `(async()=>{try{
    const r=await fetch('/janus/douyin/creator/bff/data/fans/summary/v2',{credentials:'include',signal:AbortSignal.timeout(${FETCH_TIMEOUT_MS})});
    if(!r.ok)return {error:'HTTP '+r.status};
    return {body:await r.json()};
  }catch(e){return {error:e?.message||'请求失败'}}})()`, EVAL_TIMEOUT_MS);
  if (!res || res.error) {
    return { sourceType: 'followers', status: 'error', reason: `抖音画像请求失败：${res?.error || '无响应'}`, sampleSize: null, thresholdMin: DOUYIN_PORTRAIT_MIN_FANS, gender: [], age: [], region: [], activeHours: [], interests: [], extra: {} };
  }
  return parseDouyinAudienceSummary(res.body);
}

export async function readXhsAudienceInTab(tab, { origin, evalFn = drv.evaluate } = {}) {
  const portalUrl = xhsUrlsForOrigin(origin).fansData;
  const text = await evalFn(tab, `document.body.innerText || ''`, EVAL_TIMEOUT_MS);
  return parseXhsFansPageText(text, { portalUrl });
}

export async function fetchBilibiliAudienceInTab(tab, evalFn = drv.evaluate) {
  const res = await evalFn(tab, `(async()=>{try{
    const [a,b]=await Promise.all([
      fetch('/x/web/index/stat',{credentials:'include',signal:AbortSignal.timeout(${FETCH_TIMEOUT_MS})}).then(r=>r.json()).catch(()=>null),
      fetch('/x/web/data/fan',{credentials:'include',signal:AbortSignal.timeout(${FETCH_TIMEOUT_MS})}).then(r=>r.json()).catch(()=>null),
    ]);
    return {followers:a?.data?.total_fans??null,fan:b};
  }catch(e){return {error:e?.message||'请求失败'}}})()`, EVAL_TIMEOUT_MS);
  if (!res || res.error) {
    return { sourceType: 'followers', status: 'error', reason: `B站画像请求失败：${res?.error || '无响应'}`, sampleSize: null, thresholdMin: null, gender: [], age: [], region: [], activeHours: [], interests: [], extra: {} };
  }
  return parseBilibiliFanPortrait(res.fan, { followers: Number.isSafeInteger(res.followers) ? res.followers : null });
}

export async function collectAccountAudience({ only = null, skip = [], conn = null } = {}) {
  const { db, getMeta, setMeta } = await import('./db.mjs');
  const dbConn = conn || db;
  const cfg = JSON.parse(fs.readFileSync(CFG, 'utf8'));
  const targets = accountTargets(cfg).filter(t => {
    if (skip.includes(t.id) || skip.includes(t.platform)) return false;
    if (only && !only.includes(t.id) && !only.includes(t.platform)) return false;
    return true;
  });
  if (!targets.length) return [];

  const results = [];
  await drv.runByBrowser(targets, async (target, groupErr) => {
    try {
      if (groupErr) throw groupErr;
      const snap = await drv.withTrafficBrowser(target, async () => {
        if (target.platform === 'douyin') {
          await verifyDouyinAccountIdentity(dbConn, target, () => drv.withTab ? readDouyinPageIdentity(drv) : null);
          return drv.withTab('https://creator.douyin.com/creator-micro/content/manage', async tab => {
            return fetchDouyinAudienceInTab(tab);
          }, { wait: DOUYIN_TAB_WAIT_MS, interactive: true });
        }
        if (target.platform === 'xhs') {
          const readXhs = async (origin) => {
            const fansUrl = xhsUrlsForOrigin(origin).fansData;
            return drv.withTab(fansUrl, async tab => {
              await drv.sleep(PAGE_READY_WAIT_MS);
              return readXhsAudienceInTab(tab, { origin });
            }, { wait: XHS_TAB_WAIT_MS, background: true });
          };
          const origin = getXhsSiteOrigin(target.id, getMeta);
          const first = await readXhs(origin);
          if (first.status === 'error' && /未登录/.test(first.reason) && !hasRememberedXhsSite(target.id, getMeta)) {
            const alt = xhsAlternativeOrigin(origin);
            const second = await readXhs(alt);
            if (second.status !== 'error') setXhsSiteOrigin(target.id, alt, setMeta);
            return second;
          }
          return first;
        }
        if (target.platform === 'bilibili') {
          return drv.withTab('https://member.bilibili.com/platform/data-up/index', async tab => {
            await drv.sleep(PAGE_READY_WAIT_MS);
            return fetchBilibiliAudienceInTab(tab);
          }, { wait: PAGE_READY_WAIT_MS, background: true });
        }
        return { sourceType: 'followers', status: 'unavailable', reason: '平台暂不支持受众画像采集', sampleSize: null, thresholdMin: null, gender: [], age: [], region: [], activeHours: [], interests: [], extra: {} };
      });
      saveAccountAudience(dbConn, target.id, snap);
      results.push({ id: target.id, name: target.name, status: snap.status, sampleSize: snap.sampleSize, reason: snap.reason });
    } catch (e) {
      const reason = String(e?.message || e || '采集失败').slice(0, 220);
      saveAccountAudience(dbConn, target.id, { sourceType: 'followers', status: 'error', reason, gender: [], age: [], region: [], activeHours: [], interests: [], extra: {} });
      results.push({ id: target.id, name: target.name, status: 'error', reason });
    }
  });
  return results;
}
