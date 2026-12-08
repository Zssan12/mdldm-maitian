// 中转站（zzzxx.online / new-api）只读运行概况：实时并发、近 1 小时请求与报错率、盈利概况、渠道健康与故障预警。
// 凭据仅在本模块（后端）只读读取专用只读 PAT，绝不进前端或返回体；未配置或拉取失败时优雅降级，不编数。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOME = os.homedir();
const DEFAULT_ENV_FILE = path.join(HOME, '.config', 'bothouse', 'zzzxx-readonly.env');
const DEFAULT_BASE_URL = 'https://zzzxx.online';
const REQUEST_TIMEOUT_MS = 8000;   // 来源：沿用 gateway.mjs 外部 HTTP/SSH 8 秒级超时风格，公网请求留足余量
const WALLETS_REQUEST_TIMEOUT_MS = 22000;   // 来源：newapi /api/channel/upstream_wallets 上限 15s 探测全部上游，客户端留足 22s 避免提前断连
const WALLETS_CACHE_TTL_MS = 4 * 60e3;   // 来源：守护进程每 5 分钟巡检一轮，4 分钟内存缓存避免首页 30s 刷新反复打爆上游
const DEFAULT_QUOTA_PER_UNIT = 500000;   // 来源：沿用 new-api common/constants.go:22 QuotaPerUnit = 500*1000 且实测 zzzxx.online /api/status 返回 500000
const HOUR_SECONDS = 3600;   // 来源：沿用 new-api controller/profit.go:21 1h 窗口时长（3600 秒）
const LOG_TYPE_CONSUME = 2;   // 来源：沿用 new-api model/log.go:128 LogTypeConsume = 2
const LOG_TYPE_ERROR = 5;   // 来源：沿用 new-api model/log.go:131 LogTypeError = 5
const CHANNEL_STATUS_ENABLED = 1;   // 来源：沿用 new-api common/constants.go:272 ChannelStatusEnabled = 1
const CHANNEL_STATUS_MANUAL_DISABLED = 2;   // 来源：沿用 new-api common/constants.go:273 ChannelStatusManuallyDisabled = 2
const CHANNEL_STATUS_AUTO_DISABLED = 3;   // 来源：沿用 new-api common/constants.go:274 ChannelStatusAutoDisabled = 3
const CHANNEL_PAGE_SIZE = 100;   // 来源：按常见分页上限 100 条每页拉取渠道列表，兼顾性能与完整度
const MAX_CHANNEL_PAGES = 10;   // 来源：最多翻 10 页（1000 个渠道）防止异常上游响应导致死循环
const TOP_CONCURRENCY_ITEMS = 5;   // 来源：前端看板最多展示前 5 个高并发活跃渠道，保持卡片紧凑
const TOP_ISSUE_CHANNELS = 5;   // 来源：前端故障预警列表最多展示前 5 个异常渠道，与并发榜单对齐
const ERROR_RATE_ALERT_THRESHOLD = 0.1;   // 来源：沿用 home.html:140 一成（10%）异常标红档位
const ERROR_MIN_SAMPLE = 5;   // 来源：防止极低样本（如 1/1 报错）误触发飙红告警，至少 5 次请求才按报错率判断
const ERROR_COUNT_ALERT_THRESHOLD = 20;   // 来源：近 1 小时累计 20 次以上报错（约每 3 分钟 1 次），防高流量下比例被稀释漏报
export const WALLET_LOW_BALANCE_USD = 15;   // 来源：#1761 摸排方案第四节建议安全阈值 $15
export const WALLET_LOW_HOURS_LEFT = 48;   // 来源：#1761 摸排方案第四节建议续航阈值 48 小时
export const WALLET_RECOVERY_HYSTERESIS = 1.2;   // 来源：#1761 摸排方案第四节与交接指定 1.2 倍恢复迟滞防抖
const HOURS_PER_DAY = 24;   // 来源：一天 24 小时用于换算预计可撑天数

export function parseEnvText(text = '') {
  const out = {};
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

function normalizeBaseUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return { url: DEFAULT_BASE_URL, error: '' };
  const cleaned = trimmed.replace(/\/+$/, '').replace(/\/v1$/, '');
  try {
    const u = new URL(cleaned);
    const isLoopback = u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1';
    if (u.protocol !== 'https:' && !(isLoopback && u.protocol === 'http:')) {
      return { url: DEFAULT_BASE_URL, error: '中转站地址必须使用 HTTPS' };
    }
    return { url: u.origin, error: '' };
  } catch {
    return { url: DEFAULT_BASE_URL, error: '中转站地址格式无效' };
  }
}

export function readNewapiConfig(config = {}, opts = {}) {
  const envFile = opts.envFile ?? DEFAULT_ENV_FILE;
  const envObj = opts.env ?? process.env;
  let fileVars = {};
  if (envFile) {
    try {
      fileVars = parseEnvText(fs.readFileSync(envFile, 'utf8'));
    } catch {}
  }
  // 环境变量仅认专用前缀 ZZZXX_* / NEWAPI_*，绝不读取通用的 BASE_URL / API_KEY，避免把别的服务凭据发错目标
  const pickScoped = (...keys) => {
    for (const k of keys) {
      if (envObj && typeof envObj[k] === 'string' && envObj[k].trim()) return envObj[k].trim();
      if (typeof fileVars[k] === 'string' && fileVars[k].trim()) return fileVars[k].trim();
    }
    return '';
  };

  const rawBase = pickScoped('ZZZXX_BASE_URL', 'NEWAPI_BASE_URL') || config?.gateway?.newapiUrl || DEFAULT_BASE_URL;
  const { url: baseUrl, error: urlError } = normalizeBaseUrl(rawBase);
  const accessToken = pickScoped('ZZZXX_ACCESS_TOKEN', 'NEWAPI_ACCESS_TOKEN');
  const configured = !!accessToken;

  return {
    configured,
    urlError,
    baseUrl,
    consoleUrl: `${baseUrl}/dashboard/overview`,
    profitUrl: `${baseUrl}/dashboard/profit`,
    channelsUrl: `${baseUrl}/channels`,
    securityUrl: `${baseUrl}/security`,
    accessToken,
  };
}

function quotaToUsd(quota, quotaPerUnit = DEFAULT_QUOTA_PER_UNIT) {
  const n = Number(quota);
  const qpu = Number(quotaPerUnit) > 0 ? Number(quotaPerUnit) : DEFAULT_QUOTA_PER_UNIT;
  if (!Number.isFinite(n)) return null;
  return n / qpu;
}

async function fetchJson(url, { fetchFn = fetch, method = 'GET', headers = {}, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  const res = await fetchFn(url, {
    method,
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await res.json().catch(() => null);
  return { ok: res.ok, status: res.status, data };
}

async function fetchApiWithBearer(url, token, { fetchFn = fetch, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  if (!token) return { ok: false, status: 401, code: 'NO_TOKEN', error: '缺少只读访问令牌', data: null };
  try {
    const res = await fetchJson(url, {
      fetchFn,
      headers: { authorization: `Bearer ${token}` },
      timeoutMs,
    });
    const body = res.data;
    if (!res.ok || !body?.success) {
      return {
        ok: false,
        status: res.status,
        code: body?.code || '',
        error: body?.message || `HTTP ${res.status}`,
        data: body?.data ?? null,
      };
    }
    return { ok: true, status: res.status, code: '', error: '', data: body.data };
  } catch (e) {
    return { ok: false, status: 0, code: 'FETCH_ERROR', error: e.message || '请求失败', data: null };
  }
}

async function fetchSiteStatus(baseUrl, opts) {
  try {
    const res = await fetchJson(`${baseUrl}/api/status`, opts);
    const d = res.data?.success ? (res.data.data || {}) : {};
    return {
      ok: !!(res.ok && res.data?.success),
      quotaPerUnit: Number(d.quota_per_unit) > 0 ? Number(d.quota_per_unit) : DEFAULT_QUOTA_PER_UNIT,
      version: d.version || '',
      systemName: d.system_name || '',
    };
  } catch {
    return { ok: false, quotaPerUnit: DEFAULT_QUOTA_PER_UNIT, version: '', systemName: '' };
  }
}

async function fetchConcurrency(baseUrl, token, opts) {
  const res = await fetchApiWithBearer(`${baseUrl}/api/dashboard/concurrency`, token, opts);
  if (!res.ok) return { error: `并发读不到：${res.error}` };
  const d = res.data || {};
  const items = Array.isArray(d.items) ? d.items : [];
  return {
    total: Number.isFinite(Number(d.total)) ? Number(d.total) : 0,
    activeChannels: items.length,
    items: items.slice(0, TOP_CONCURRENCY_ITEMS).map(x => ({
      channelId: Number(x.channel_id) || 0,
      current: Number(x.current) || 0,
    })),
    scope: d.scope || '',
    audience: d.audience || '',
    sampledAt: Number(d.sampled_at) || 0,
  };
}

async function fetchHourStats(baseUrl, token, nowSec, quotaPerUnit, opts) {
  const startTs = nowSec - HOUR_SECONDS;
  const [okLogs, errLogs, stat] = await Promise.all([
    fetchApiWithBearer(`${baseUrl}/api/log/?start_timestamp=${startTs}&end_timestamp=${nowSec}&type=${LOG_TYPE_CONSUME}&p=1&page_size=1`, token, opts),
    fetchApiWithBearer(`${baseUrl}/api/log/?start_timestamp=${startTs}&end_timestamp=${nowSec}&type=${LOG_TYPE_ERROR}&p=1&page_size=1`, token, opts),
    fetchApiWithBearer(`${baseUrl}/api/log/stat?start_timestamp=${startTs}&end_timestamp=${nowSec}`, token, opts),
  ]);
  if (!okLogs.ok || !errLogs.ok) {
    return { error: `近1小时请求读不到：${(!okLogs.ok ? okLogs.error : errLogs.error)}` };
  }
  const successRequests = Number(okLogs.data?.total) || 0;
  const errorRequests = Number(errLogs.data?.total) || 0;
  const totalRequests = successRequests + errorRequests;
  const errorRate = totalRequests > 0 ? errorRequests / totalRequests : 0;
  const errorSpike = (totalRequests >= ERROR_MIN_SAMPLE && errorRate >= ERROR_RATE_ALERT_THRESHOLD)
    || errorRequests >= ERROR_COUNT_ALERT_THRESHOLD;
  return {
    windowSeconds: HOUR_SECONDS,
    successRequests,
    errorRequests,
    totalRequests,
    errorRate,
    errorSpike,
    rpm: stat.ok ? (Number(stat.data?.rpm) || 0) : null,
    tpm: stat.ok ? (Number(stat.data?.tpm) || 0) : null,
    usedUsd: stat.ok ? quotaToUsd(stat.data?.quota ?? 0, quotaPerUnit) : null,
  };
}

export function normalizeProfitWindow(rawWindow) {
  return String(rawWindow || '').trim().toLowerCase() === '24h' ? '24h' : 'today';
}

async function fetchProfitOverview(baseUrl, token, quotaPerUnit, opts, rawWindow = 'today') {
  const win = normalizeProfitWindow(rawWindow);
  const res = await fetchApiWithBearer(`${baseUrl}/api/log/profit?window=${win}&exclude_self=true`, token, opts);
  if (!res.ok) {
    return { error: `盈利概况读不到：${res.error}` };
  }
  const d = res.data || {};
  const s = d.summary || {};
  const revenueUsd = quotaToUsd(s.revenue ?? 0, quotaPerUnit);
  const costUsd = quotaToUsd(s.cost ?? 0, quotaPerUnit);
  const profitUsd = quotaToUsd(s.profit ?? 0, quotaPerUnit);
  return {
    mode: 'profit',
    window: normalizeProfitWindow(d.window || win),
    excludeSelf: !!d.exclude_self,
    excludedRequests: Number(d.excluded_requests) || 0,
    selfRequests: Number(d.self_requests) || 0,
    requests: Number(s.requests) || 0,
    revenueUsd,
    costUsd,
    profitUsd,
    marginRate: typeof s.margin_rate === 'number' && Number.isFinite(s.margin_rate) ? s.margin_rate : null,
    coverageRate: typeof s.coverage_rate === 'number' && Number.isFinite(s.coverage_rate) ? s.coverage_rate : null,
    unknownCosts: Number(s.unknown_costs) || 0,
    errors: Number(s.errors) || 0,
    loss: profitUsd != null && profitUsd < 0,
  };
}

export async function fetchNewapiProfit(config = {}, opts = {}) {
  const now = opts.now ?? Date.now();
  const win = normalizeProfitWindow(opts.window);
  const fetchFn = opts.fetchFn ?? fetch;
  const timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const cfg = readNewapiConfig(config, opts);
  if (!cfg.configured) {
    return { configured: false, ok: false, window: win, profit: null, error: '未配置中转站只读凭据', at: new Date(now).toISOString() };
  }
  if (cfg.urlError) {
    return { configured: true, ok: false, window: win, profit: { error: cfg.urlError }, error: cfg.urlError, at: new Date(now).toISOString() };
  }
  const reqOpts = { fetchFn, timeoutMs };
  const siteStatus = await fetchSiteStatus(cfg.baseUrl, reqOpts);
  const profit = await fetchProfitOverview(cfg.baseUrl, cfg.accessToken, siteStatus.quotaPerUnit, reqOpts, win);
  return {
    configured: true,
    ok: !profit?.error,
    window: win,
    profit,
    error: profit?.error || '',
    at: new Date(now).toISOString(),
  };
}

function parseChannelReason(otherInfo) {
  if (!otherInfo || typeof otherInfo !== 'string') return '';
  try {
    const parsed = JSON.parse(otherInfo);
    return String(parsed?.status_reason || '').trim();
  } catch {
    return '';
  }
}

async function fetchChannelsHealth(baseUrl, token, opts) {
  const items = [];
  let totalReported = null;
  for (let page = 1; page <= MAX_CHANNEL_PAGES; page++) {
    const res = await fetchApiWithBearer(`${baseUrl}/api/channel/?p=${page}&page_size=${CHANNEL_PAGE_SIZE}`, token, opts);
    if (!res.ok) return { error: `渠道健康读不到：${res.error}` };
    const pageItems = Array.isArray(res.data?.items) ? res.data.items : [];
    totalReported = Number.isFinite(Number(res.data?.total)) ? Number(res.data.total) : totalReported;
    items.push(...pageItems);
    if (pageItems.length < CHANNEL_PAGE_SIZE || (totalReported != null && items.length >= totalReported)) break;
  }

  let enabled = 0;
  let manualDisabled = 0;
  let autoDisabled = 0;
  let cooling = 0;
  let hasCoolingField = false;
  const issues = [];
  const channelNames = {};

  for (const ch of items) {
    const id = Number(ch?.id) || 0;
    if (id > 0 && ch?.name) channelNames[id] = String(ch.name);
    const status = Number(ch?.status);
    const isCooling = Boolean(ch?.cooling || ch?.cooling_down || (Number(ch?.cooling_until) > 0));
    if ('cooling' in (ch || {}) || 'cooling_down' in (ch || {}) || 'cooling_until' in (ch || {})) {
      hasCoolingField = true;
    }
    if (isCooling) cooling++;

    if (status === CHANNEL_STATUS_ENABLED) {
      enabled++;
      if (!isCooling) continue;
    } else if (status === CHANNEL_STATUS_AUTO_DISABLED) {
      autoDisabled++;
    } else if (status === CHANNEL_STATUS_MANUAL_DISABLED) {
      manualDisabled++;
    }

    issues.push({
      id,
      name: String(ch?.name || `#${ch?.id || '?'}`),
      group: String(ch?.group || 'default'),
      status,
      cooling: isCooling,
      reason: parseChannelReason(ch?.other_info),
      responseTime: Number(ch?.response_time) || 0,
    });
  }

  // 自动禁用优先排最前，其次冷却中，再其次手动禁用
  issues.sort((a, b) => {
    const rank = (x) => x.status === CHANNEL_STATUS_AUTO_DISABLED ? 0 : x.cooling ? 1 : 2;
    return rank(a) - rank(b) || a.id - b.id;
  });

  return {
    total: totalReported ?? items.length,
    enabled,
    manualDisabled,
    autoDisabled,
    disabled: manualDisabled + autoDisabled,
    cooling: hasCoolingField ? cooling : null,
    coolingSupported: hasCoolingField,
    issues: issues.slice(0, TOP_ISSUE_CHANNELS),
    _channelNames: channelNames,
  };
}

function attachChannelNames(concurrency, channelNames) {
  if (!concurrency || concurrency.error || !Array.isArray(concurrency.items)) return concurrency;
  const map = channelNames || {};
  return {
    ...concurrency,
    items: concurrency.items.map(it => ({ ...it, channelName: map[it.channelId] || '' })),
  };
}

function readWalletAlertThresholds(config = {}, opts = {}) {
  const minUsdRaw = opts.alertMinUsd ?? config?.gateway?.newapiAlertMinUsd ?? config?.newapiWallets?.minBalanceUsd;
  const minHoursRaw = opts.alertMinHours ?? config?.gateway?.newapiAlertMinHours ?? config?.newapiWallets?.minHoursLeft;
  const minBalanceUsd = Number(minUsdRaw) > 0 ? Number(minUsdRaw) : WALLET_LOW_BALANCE_USD;
  const minHoursLeft = Number(minHoursRaw) > 0 ? Number(minHoursRaw) : WALLET_LOW_HOURS_LEFT;
  return { minBalanceUsd, minHoursLeft };
}

function readManualWalletLedgers(config = {}, opts = {}) {
  const list = opts.manualWallets
    ?? config?.newapiWallets?.manualLedgers
    ?? config?.gateway?.newapiManualWallets
    ?? [];
  if (!Array.isArray(list)) return [];
  return list
    .filter(item => item && typeof item === 'object' && (item.name || item.origin))
    .map((item, idx) => {
      const balanceUsd = Number(item.estimatedBalanceUsd ?? item.balanceUsd ?? item.initialBalanceUsd);
      const burnRate24hUsd = Number(item.burnRate24hUsd);
      const hasBal = Number.isFinite(balanceUsd);
      const hasBurn = Number.isFinite(burnRate24hUsd) && burnRate24hUsd > 0;
      const estimatedHoursLeft = hasBal && hasBurn ? Math.max(0, (balanceUsd / burnRate24hUsd) * HOURS_PER_DAY) : null;
      const thresholdUsd = Number(item.thresholdUsd) > 0 ? Number(item.thresholdUsd) : null;
      return {
        id: String(item.id || `manual_${idx + 1}`),
        name: String(item.name || item.origin || `手工台账 #${idx + 1}`),
        origin: String(item.origin || ''),
        host: String(item.host || item.origin || item.name || ''),
        channelIds: Array.isArray(item.channelIds) ? item.channelIds.map(Number).filter(Number.isFinite) : [],
        balanceUsd: hasBal ? balanceUsd : null,
        burnRate24hUsd: hasBurn ? burnRate24hUsd : null,
        estimatedHoursLeft,
        recordedAt: String(item.recordedAt || ''),
        note: String(item.note || ''),
        thresholdUsd,
      };
    });
}

function normalizeWalletEntity(raw, thresholds) {
  const kind = raw?.kind === 'pool' ? 'pool' : 'wallet';
  const status = String(raw?.status || 'probe_error');
  const balanceUsd = typeof raw?.balance_usd === 'number' && Number.isFinite(raw.balance_usd) ? raw.balance_usd : null;
  const burnRate24hUsd = typeof raw?.burn_rate_24h_usd === 'number' && Number.isFinite(raw.burn_rate_24h_usd) ? raw.burn_rate_24h_usd : null;
  const estimatedHoursLeft = typeof raw?.estimated_hours_left === 'number' && Number.isFinite(raw.estimated_hours_left)
    ? raw.estimated_hours_left
    : (balanceUsd != null && burnRate24hUsd != null && burnRate24hUsd > 0 ? Math.max(0, (balanceUsd / burnRate24hUsd) * HOURS_PER_DAY) : null);
  const lowBalance = kind === 'wallet' && status === 'ok' && balanceUsd != null && balanceUsd < thresholds.minBalanceUsd;
  const lowRunway = kind === 'wallet' && status === 'ok' && estimatedHoursLeft != null && estimatedHoursLeft < thresholds.minHoursLeft;
  const pool = raw?.pool ? {
    totalAccounts: Number(raw.pool.total_accounts) || 0,
    enabledAccounts: Number(raw.pool.enabled_accounts) || 0,
    healthyAccounts: Number(raw.pool.healthy_accounts) || 0,
    unhealthyAccounts: Number(raw.pool.unhealthy_accounts) || 0,
    maxWeeklyUsedPct: typeof raw.pool.max_weekly_used_pct === 'number' ? raw.pool.max_weekly_used_pct : null,
    minWeeklyLeftPct: typeof raw.pool.min_weekly_left_pct === 'number' ? raw.pool.min_weekly_left_pct : null,
    accounts: Array.isArray(raw.pool.accounts) ? raw.pool.accounts.map(a => ({
      label: String(a?.label || ''),
      enabled: !!a?.enabled,
      ok: !!a?.ok,
      proxyOk: a?.proxy_ok !== false,
      weeklyUsedPct: typeof a?.weekly_used_pct === 'number' ? a.weekly_used_pct : null,
      extraLeft: String(a?.extra_left || ''),
      weeklyReset: String(a?.weekly_reset || ''),
      note: String(a?.note || ''),
    })) : [],
  } : null;
  const poolDead = kind === 'pool' && pool && pool.totalAccounts > 0 && pool.healthyAccounts === 0;
  const setupHint = status === 'user_quota_disabled';
  const urgentAlert = status === 'invalid' || lowBalance || lowRunway || poolDead;

  return {
    walletId: String(raw?.wallet_id || ''),
    kind,
    source: 'upstream',
    origin: String(raw?.origin || ''),
    host: String(raw?.host || raw?.origin || ''),
    protocol: String(raw?.protocol || ''),
    status,
    balanceUsd,
    upstreamTodayCostUsd: typeof raw?.upstream_today_cost_usd === 'number' && Number.isFinite(raw.upstream_today_cost_usd) ? raw.upstream_today_cost_usd : null,
    localCost24hUsd: Number(raw?.local_cost_24h_usd) || 0,
    localRevenue24hUsd: Number(raw?.local_revenue_24h_usd) || 0,
    localRequests24h: Number(raw?.local_requests_24h) || 0,
    localUnknownCosts24h: Number(raw?.local_unknown_costs_24h) || 0,
    burnRate24hUsd,
    estimatedHoursLeft,
    errorCode: String(raw?.error_code || ''),
    errorMessage: String(raw?.error_message || ''),
    lowBalance,
    lowRunway,
    setupHint,
    urgentAlert,
    alertThresholdUsd: thresholds.minBalanceUsd,
    alertThresholdHours: thresholds.minHoursLeft,
    channels: Array.isArray(raw?.channels) ? raw.channels.map(ch => ({
      id: Number(ch?.id) || 0,
      name: String(ch?.name || `#${ch?.id || '?'}`),
      type: Number(ch?.type) || 0,
      group: String(ch?.group || 'default'),
      probeStatus: String(ch?.probe_status || ''),
      protocol: String(ch?.protocol || ''),
      localCost24hUsd: Number(ch?.local_cost_24h_usd) || 0,
      localRevenue24hUsd: Number(ch?.local_revenue_24h_usd) || 0,
      localRequests24h: Number(ch?.local_requests_24h) || 0,
      upstreamTodayCostUsd: typeof ch?.upstream_today_cost_usd === 'number' && Number.isFinite(ch.upstream_today_cost_usd) ? ch.upstream_today_cost_usd : null,
      errorCode: String(ch?.error_code || ''),
      errorMessage: String(ch?.error_message || ''),
    })) : [],
    pool,
  };
}

let WALLETS_CACHE = { key: '', at: 0, value: null };
export function invalidateNewapiWalletsCache() { WALLETS_CACHE = { key: '', at: 0, value: null }; }

/**
 * 上游钱包展示排序：
 * 0) 真正异常或预警（invalid / poolDead / lowBalance / lowRunway）最前
 * 1) 正常可显示余额的钱包按余额升序
 * 2) 自建号池（如 muse自建）
 * 3) 未开放查余额或不显示余额的卡片（probe_error / unlimited / user_quota_disabled 等）排到最后
 */
function walletSortTier(w) {
  if (w?.urgentAlert) return 0;
  if (w?.kind !== 'pool' && typeof w?.balanceUsd === 'number' && Number.isFinite(w.balanceUsd)) return 1;
  if (w?.kind === 'pool') return 2;
  return 3;
}

function walletUrgentSubRank(w) {
  if (w?.status === 'invalid') return 0;
  if (w?.kind === 'pool') return 1;
  if (w?.lowBalance) return 2;
  return 3;
}

function walletHiddenSubRank(w) {
  if (w?.status === 'probe_error') return 0;
  if (w?.setupHint || w?.status === 'user_quota_disabled') return 2;
  return 1;
}

export function sortWalletItems(items) {
  return [...items].sort((a, b) => {
    const tier = walletSortTier(a);
    const tierDiff = tier - walletSortTier(b);
    if (tierDiff !== 0) return tierDiff;
    if (tier === 0) {
      const subDiff = walletUrgentSubRank(a) - walletUrgentSubRank(b);
      if (subDiff !== 0) return subDiff;
    } else if (tier === 3) {
      const subDiff = walletHiddenSubRank(a) - walletHiddenSubRank(b);
      if (subDiff !== 0) return subDiff;
    }
    const balA = typeof a?.balanceUsd === 'number' && Number.isFinite(a.balanceUsd) ? a.balanceUsd : Infinity;
    const balB = typeof b?.balanceUsd === 'number' && Number.isFinite(b.balanceUsd) ? b.balanceUsd : Infinity;
    if (balA !== balB) return balA - balB;
    const hrsA = typeof a?.estimatedHoursLeft === 'number' && Number.isFinite(a.estimatedHoursLeft) ? a.estimatedHoursLeft : Infinity;
    const hrsB = typeof b?.estimatedHoursLeft === 'number' && Number.isFinite(b.estimatedHoursLeft) ? b.estimatedHoursLeft : Infinity;
    if (hrsA !== hrsB) return hrsA - hrsB;
    return String(a?.host || a?.origin || a?.walletId || '').localeCompare(String(b?.host || b?.origin || b?.walletId || ''));
  });
}

async function fetchUpstreamWallets(baseUrl, token, config, opts = {}) {
  const thresholds = readWalletAlertThresholds(config, opts);
  const manualLedgers = readManualWalletLedgers(config, opts);
  const now = opts.now ?? Date.now();
  const canShareCache = !opts.hasCustomFetch && !opts.manualWallets;
  const cacheKey = `${baseUrl}|${thresholds.minBalanceUsd}|${thresholds.minHoursLeft}|${manualLedgers.length}`;
  if (!opts.noCache && canShareCache && WALLETS_CACHE.value && WALLETS_CACHE.key === cacheKey && now - WALLETS_CACHE.at < WALLETS_CACHE_TTL_MS) {
    return WALLETS_CACHE.value;
  }

  const walletTimeoutMs = opts.walletTimeoutMs ?? opts.timeoutMs ?? WALLETS_REQUEST_TIMEOUT_MS;
  const res = await fetchApiWithBearer(`${baseUrl}/api/channel/upstream_wallets`, token, { fetchFn: opts.fetchFn, timeoutMs: walletTimeoutMs });
  if (!res.ok) {
    return {
      error: `上游钱包读不到：${res.error}`,
      thresholds,
      manualLedgerConfig: { supported: true, count: manualLedgers.length, items: manualLedgers },
    };
  }
  const d = res.data || {};
  const rawWallets = Array.isArray(d.wallets) ? d.wallets : [];
  const items = rawWallets.map(w => normalizeWalletEntity(w, thresholds));

  // 如果存在手工台账配置且未命中上游直拉钱包，按本地记录补充展示
  for (const ledger of manualLedgers) {
    const exists = items.some(it =>
      (ledger.origin && it.origin === ledger.origin && it.status === 'ok')
      || (ledger.channelIds.length > 0 && it.channels.some(ch => ledger.channelIds.includes(ch.id) && it.status === 'ok'))
    );
    if (!exists) {
      const thUsd = ledger.thresholdUsd ?? thresholds.minBalanceUsd;
      const lowBalance = ledger.balanceUsd != null && ledger.balanceUsd < thUsd;
      const lowRunway = ledger.estimatedHoursLeft != null && ledger.estimatedHoursLeft < thresholds.minHoursLeft;
      items.push({
        walletId: ledger.id,
        kind: 'wallet',
        source: 'manual_ledger',
        origin: ledger.origin,
        host: ledger.host || ledger.name,
        protocol: 'manual_ledger',
        status: ledger.balanceUsd != null ? 'ok' : 'unsupported',
        balanceUsd: ledger.balanceUsd,
        upstreamTodayCostUsd: null,
        localCost24hUsd: ledger.burnRate24hUsd ?? 0,
        localRevenue24hUsd: 0,
        localRequests24h: 0,
        localUnknownCosts24h: 0,
        burnRate24hUsd: ledger.burnRate24hUsd,
        estimatedHoursLeft: ledger.estimatedHoursLeft,
        errorCode: '',
        errorMessage: ledger.note,
        lowBalance,
        lowRunway,
        setupHint: false,
        urgentAlert: lowBalance || lowRunway,
        alertThresholdUsd: thUsd,
        alertThresholdHours: thresholds.minHoursLeft,
        channels: ledger.channelIds.map(id => ({ id, name: `#${id}`, type: 0, group: 'manual', probeStatus: 'manual_ledger', protocol: 'manual_ledger', localCost24hUsd: 0, localRevenue24hUsd: 0, localRequests24h: 0 })),
        pool: null,
      });
    }
  }

  const autoDisabledAlerts = Array.isArray(d.auto_disabled_alerts) ? d.auto_disabled_alerts.map(a => ({
    channelId: Number(a?.channel_id) || 0,
    channelName: String(a?.channel_name || ''),
    group: String(a?.group || 'default'),
    reason: String(a?.reason || ''),
    statusTime: Number(a?.status_time) || 0,
    keywordMatch: String(a?.keyword_match || ''),
  })) : [];

  const recentKeywordErrors = Array.isArray(d.recent_keyword_errors) ? d.recent_keyword_errors.map(e => ({
    channelId: Number(e?.channel_id) || 0,
    channelName: String(e?.channel_name || ''),
    createdAt: Number(e?.created_at) || 0,
    content: String(e?.content || ''),
    keyword: String(e?.keyword || ''),
  })) : [];

  const sortedItems = sortWalletItems(items);

  const s = d.summary || {};
  const result = {
    checkedAt: Number(d.checked_at) || 0,
    thresholds,
    manualLedgerConfig: { supported: true, count: manualLedgers.length, items: manualLedgers },
    summary: {
      totalEnabledChannels: Number(s.total_enabled_channels) || 0,
      walletCount: sortedItems.length,
      okWallets: sortedItems.filter(x => x.kind === 'wallet' && x.status === 'ok').length,
      poolCount: sortedItems.filter(x => x.kind === 'pool').length,
      invalidChannels: Number(s.invalid_channels) || 0,
      userQuotaDisabledChannels: Number(s.user_quota_disabled_channels) || 0,
      probeErrorChannels: Number(s.probe_error_channels) || 0,
      lowestBalanceUsd: typeof s.lowest_balance_usd === 'number' && Number.isFinite(s.lowest_balance_usd) ? s.lowest_balance_usd : null,
      lowAlertWallets: sortedItems.filter(x => x.lowBalance || x.lowRunway).length,
      autoDisabledKeywordAlerts: autoDisabledAlerts.length,
      recentErrorKeywordMatches: recentKeywordErrors.length,
    },
    items: sortedItems,
    autoDisabledAlerts,
    recentKeywordErrors,
  };
  if (canShareCache) {
    WALLETS_CACHE = { key: cacheKey, at: now, value: result };
  }
  return result;
}

async function fetchUpstreamPriceSync(baseUrl, token, opts) {
  const res = await fetchApiWithBearer(`${baseUrl}/api/channel/upstream_pricing`, token, opts);
  if (!res.ok) {
    if (res.status === 404) return null;
    return { error: `上游定价同步读不到：${res.error}`, inversionAlerts: [] };
  }
  const d = res.data || {};
  const cfg = d.config || {};
  const st = d.state || {};
  const channels = Array.isArray(st.channels) ? st.channels : [];
  const rawAlerts = Array.isArray(st.inversion_alerts) ? st.inversion_alerts : [];
  const inversionAlerts = rawAlerts.map(a => ({
    channelId: Number(a?.channel_id) || 0,
    channelName: String(a?.channel_name || ''),
    group: String(a?.group || 'default'),
    modelName: String(a?.model_name || ''),
    localSellUsd: typeof a?.local_sell_usd === 'number' && Number.isFinite(a.local_sell_usd) ? a.local_sell_usd : null,
    upstreamCostUsd: typeof a?.upstream_cost_usd === 'number' && Number.isFinite(a.upstream_cost_usd) ? a.upstream_cost_usd : null,
    unit: String(a?.unit || ''),
    scenario: String(a?.scenario || ''),
    paused: !!a?.paused,
    channelStatus: Number(a?.channel_status) || 0,
    reason: String(a?.reason || ''),
    detectedAt: Number(a?.detected_at) || 0,
  }));
  return {
    enabled: !!cfg.enabled,
    intervalMinutes: Number(cfg.interval_minutes) || 360,
    autoPauseOnInversion: cfg.auto_pause_on_inversion !== false,
    exemptModels: Array.isArray(cfg.exempt_models) ? cfg.exempt_models : [],
    lastRunAt: Number(st.last_run_at) || 0,
    lastSuccessAt: Number(st.last_success_at) || 0,
    totalChannels: channels.length,
    autoCount: channels.filter(c => c?.price_source === 'auto').length,
    manualCount: channels.filter(c => c?.price_source === 'manual').length,
    errorCount: channels.filter(c => c?.sync_status === 'error').length,
    exemptCount: channels.filter(c => c?.exempted).length,
    inversionAlerts,
  };
}

export async function fetchNewapiOverview(config = {}, opts = {}) {
  const now = opts.now ?? Date.now();
  const nowSec = Math.floor(now / 1000);
  const fetchFn = opts.fetchFn ?? fetch;
  const timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const cfg = readNewapiConfig(config, opts);

  const base = {
    configured: cfg.configured,
    baseUrl: cfg.baseUrl,
    consoleUrl: cfg.consoleUrl,
    profitUrl: cfg.profitUrl,
    channelsUrl: cfg.channelsUrl,
    securityUrl: cfg.securityUrl,
    at: new Date(now).toISOString(),
  };

  if (!cfg.configured) {
    return {
      ...base,
      ok: false,
      alert: false,
      alerts: [],
      error: '',
      concurrency: null,
      hourStats: null,
      profit: null,
      channels: null,
      wallets: null,
    };
  }

  if (cfg.urlError) {
    return {
      ...base,
      ok: false,
      alert: true,
      alerts: [cfg.urlError],
      error: cfg.urlError,
      concurrency: { error: cfg.urlError },
      hourStats: { error: cfg.urlError },
      profit: { error: cfg.urlError },
      channels: { error: cfg.urlError },
      wallets: { error: cfg.urlError },
    };
  }

  const reqOpts = { fetchFn, timeoutMs };
  const walletOpts = {
    fetchFn,
    hasCustomFetch: typeof opts.fetchFn === 'function',
    timeoutMs: opts.walletTimeoutMs ?? opts.timeoutMs ?? WALLETS_REQUEST_TIMEOUT_MS,
    now,
    noCache: !!opts.noCache,
    alertMinUsd: opts.alertMinUsd,
    alertMinHours: opts.alertMinHours,
    manualWallets: opts.manualWallets,
  };
  const siteStatus = await fetchSiteStatus(cfg.baseUrl, reqOpts);

  const [concurrency, hourStats, profit, channels, wallets, priceSync] = await Promise.all([
    fetchConcurrency(cfg.baseUrl, cfg.accessToken, reqOpts),
    fetchHourStats(cfg.baseUrl, cfg.accessToken, nowSec, siteStatus.quotaPerUnit, reqOpts),
    fetchProfitOverview(cfg.baseUrl, cfg.accessToken, siteStatus.quotaPerUnit, reqOpts),
    fetchChannelsHealth(cfg.baseUrl, cfg.accessToken, reqOpts),
    fetchUpstreamWallets(cfg.baseUrl, cfg.accessToken, config, walletOpts),
    fetchUpstreamPriceSync(cfg.baseUrl, cfg.accessToken, reqOpts),
  ]);

  const alerts = [];
  if (channels?.autoDisabled > 0) alerts.push(`${channels.autoDisabled} 个渠道被自动禁用`);
  if (channels?.cooling > 0) alerts.push(`${channels.cooling} 个渠道冷却中`);
  if (hourStats?.errorSpike) alerts.push(`近 1 小时报错率 ${(hourStats.errorRate * 100).toFixed(1)}%（${hourStats.errorRequests}/${hourStats.totalRequests}）`);
  if (profit?.loss) alerts.push('当天净利为负');
  if (priceSync?.inversionAlerts?.length > 0) {
    alerts.push(`${priceSync.inversionAlerts.length} 个渠道触发价格倒挂熔断`);
  }
  if (wallets && !wallets.error) {
    const lowCount = wallets.summary?.lowAlertWallets || 0;
    const invalidCount = wallets.items?.filter(w => w.status === 'invalid').length || 0;
    if (lowCount > 0) alerts.push(`${lowCount} 个上游钱包水位或续航低于预警线`);
    if (invalidCount > 0) alerts.push(`${invalidCount} 个上游分组或密钥已失效`);
    if ((wallets.recentKeywordErrors?.length || 0) > 0 || (wallets.autoDisabledAlerts?.length || 0) > 0) {
      alerts.push('检测到上游欠费/配额关键词异常');
    }
  }
  const fetchErrors = [
    concurrency?.error,
    hourStats?.error,
    channels?.error,
    profit?.error,
  ].filter(Boolean);
  if (fetchErrors.length) alerts.push('部分运行数据拉取失败');

  const ok = !!(
    (concurrency && !concurrency.error) ||
    (hourStats && !hourStats.error) ||
    (channels && !channels.error) ||
    (profit && !profit.error) ||
    (wallets && !wallets.error)
  );

  const channelNames = channels?._channelNames || null;
  const cleanChannels = channels && !channels.error
    ? (({ _channelNames, ...rest }) => rest)(channels)
    : channels;

  return {
    ...base,
    ok,
    version: siteStatus.version,
    systemName: siteStatus.systemName,
    alert: alerts.length > 0,
    alerts,
    error: !ok ? (fetchErrors[0] || '中转站接口暂时连不上') : '',
    concurrency: attachChannelNames(concurrency, channelNames),
    hourStats,
    profit,
    channels: cleanChannels,
    wallets,
    priceSync,
  };
}
