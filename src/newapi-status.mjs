// 中转站（zzzxx.online / new-api）只读运行概况：实时并发、近 1 小时请求与报错率、盈利概况、渠道健康与故障预警。
// 凭据仅在本模块（后端）只读读取，绝不进前端或返回体；未配置或拉取失败时优雅降级，不编数。
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOME = os.homedir();
const DEFAULT_ENV_FILE = path.join(HOME, '.config', 'bothouse', 'zzzxx-readonly.env');
const DEFAULT_BASE_URL = 'https://zzzxx.online';
const REQUEST_TIMEOUT_MS = 8000;   // 来源：沿用 gateway.mjs 外部 HTTP/SSH 8 秒级超时风格，公网请求留足余量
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
const SESSION_SKEW_SECONDS = 60;   // 来源：提前 60 秒刷新即将过期的浏览器会话 access_token

const sessionCache = new Map();
const sessionInflight = new Map();

export function invalidateNewapiSessionCache() {
  sessionCache.clear();
  sessionInflight.clear();
}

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
  if (!trimmed) return DEFAULT_BASE_URL;
  return trimmed.replace(/\/+$/, '').replace(/\/v1$/, '');
}

function normalizeRefreshCookie(raw) {
  const val = String(raw || '').trim();
  if (!val) return '';
  const m = val.match(/(?:^|;\s*)new_api_refresh=([^;]+)/);
  return m ? m[1].trim() : val;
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
  const pick = (...keys) => {
    for (const k of keys) {
      if (envObj && typeof envObj[k] === 'string' && envObj[k].trim()) return envObj[k].trim();
      if (typeof fileVars[k] === 'string' && fileVars[k].trim()) return fileVars[k].trim();
    }
    return '';
  };

  const rawBase = pick('ZZZXX_BASE_URL', 'NEWAPI_BASE_URL', 'BASE_URL') || config?.gateway?.newapiUrl || DEFAULT_BASE_URL;
  const baseUrl = normalizeBaseUrl(rawBase);
  const accessToken = pick('ZZZXX_ACCESS_TOKEN', 'NEWAPI_ACCESS_TOKEN', 'API_KEY');
  const sessionToken = pick('ZZZXX_SESSION_TOKEN', 'NEWAPI_SESSION_TOKEN');
  const refreshCookie = normalizeRefreshCookie(pick('ZZZXX_REFRESH_COOKIE', 'NEWAPI_REFRESH_COOKIE'));
  const configured = !!(accessToken || sessionToken || refreshCookie);

  return {
    configured,
    baseUrl,
    consoleUrl: `${baseUrl}/dashboard/overview`,
    profitUrl: `${baseUrl}/dashboard/profit`,
    channelsUrl: `${baseUrl}/channels`,
    securityUrl: `${baseUrl}/security`,
    accessToken,
    sessionToken,
    refreshCookie,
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
  return { ok: res.ok, status: res.status, headers: res.headers, data };
}

function extractRefreshCookieFromHeaders(headers) {
  if (!headers) return '';
  const list = typeof headers.getSetCookie === 'function'
    ? headers.getSetCookie()
    : (headers.get?.('set-cookie') ? [headers.get('set-cookie')] : []);
  for (const raw of list) {
    const m = String(raw || '').match(/(?:^|,\s*)new_api_refresh=([^;]+)/);
    if (m && m[1]) return m[1].trim();
  }
  return '';
}

async function resolveSessionToken(cfg, { fetchFn = fetch, now = Date.now(), timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  if (cfg.sessionToken) return { token: cfg.sessionToken, error: '' };
  if (!cfg.refreshCookie) return { token: '', error: '' };

  const cacheKey = `${cfg.baseUrl}:${crypto.createHash('sha256').update(cfg.refreshCookie).digest('hex')}`;
  const cached = sessionCache.get(cacheKey);
  const nowSec = Math.floor(now / 1000);
  if (cached?.accessToken && cached.expiresAt > nowSec + SESSION_SKEW_SECONDS) {
    return { token: cached.accessToken, error: '' };
  }
  if (sessionInflight.has(cacheKey)) return sessionInflight.get(cacheKey);

  const task = (async () => {
    const activeRefresh = cached?.refreshCookie || cfg.refreshCookie;
    try {
      const res = await fetchJson(`${cfg.baseUrl}/api/user/auth/refresh`, {
        fetchFn,
        method: 'POST',
        headers: { cookie: `new_api_refresh=${activeRefresh}` },
        timeoutMs,
      });
      const d = res.data?.data;
      if (!res.ok || !res.data?.success || !d?.access_token) {
        sessionCache.delete(cacheKey);
        return { token: '', error: res.data?.message || `会话续期失败（HTTP ${res.status}）` };
      }
      const nextRefresh = extractRefreshCookieFromHeaders(res.headers) || activeRefresh;
      const expiresAt = Number(d.access_expires_at) || (nowSec + HOUR_SECONDS);
      sessionCache.set(cacheKey, { accessToken: d.access_token, expiresAt, refreshCookie: nextRefresh });
      return { token: d.access_token, error: '' };
    } catch (e) {
      return { token: '', error: `会话续期失败：${e.message}` };
    }
  })().finally(() => sessionInflight.delete(cacheKey));

  sessionInflight.set(cacheKey, task);
  return task;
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

function localDayStartSec(nowMs) {
  const d = new Date(nowMs);
  d.setHours(0, 0, 0, 0);
  return Math.floor(d.getTime() / 1000);
}

async function fetchProfitOverview(baseUrl, { sessionToken, accessToken, sessionError }, nowMs, quotaPerUnit, opts) {
  const token = sessionToken || accessToken;
  const res = await fetchApiWithBearer(`${baseUrl}/api/log/profit?window=24h&exclude_self=true`, token, opts);
  if (res.ok) {
    const d = res.data || {};
    const s = d.summary || {};
    const revenueUsd = quotaToUsd(s.revenue ?? 0, quotaPerUnit);
    const costUsd = quotaToUsd(s.cost ?? 0, quotaPerUnit);
    const profitUsd = quotaToUsd(s.profit ?? 0, quotaPerUnit);
    return {
      mode: 'profit',
      window: '24h',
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

  const sessionBlocked = res.code === 'AUTH_SESSION_REQUIRED' || (res.status === 403 && /session/i.test(res.error));
  if ((sessionBlocked || (!sessionToken && sessionError)) && accessToken) {
    const todayStart = localDayStartSec(nowMs);
    const nowSec = Math.floor(nowMs / 1000);
    const stat = await fetchApiWithBearer(`${baseUrl}/api/log/stat?start_timestamp=${todayStart}&end_timestamp=${nowSec}`, accessToken, opts);
    return {
      mode: 'token_fallback',
      window: 'today',
      excludeSelf: false,
      sessionRequired: true,
      todayUsedUsd: stat.ok ? quotaToUsd(stat.data?.quota ?? 0, quotaPerUnit) : null,
      note: sessionError || '盈利明细仅支持浏览器会话，当前只读令牌已拉取今日消耗总额',
      error: stat.ok ? '' : stat.error,
    };
  }

  return { error: `盈利概况读不到：${sessionError || res.error}` };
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
    };
  }

  const reqOpts = { fetchFn, timeoutMs };
  const [siteStatus, sessionRes] = await Promise.all([
    fetchSiteStatus(cfg.baseUrl, reqOpts),
    resolveSessionToken(cfg, { fetchFn, now, timeoutMs }),
  ]);

  const primaryToken = cfg.accessToken || sessionRes.token;
  const [concurrency, hourStats, profit, channels] = await Promise.all([
    fetchConcurrency(cfg.baseUrl, primaryToken, reqOpts),
    fetchHourStats(cfg.baseUrl, primaryToken, nowSec, siteStatus.quotaPerUnit, reqOpts),
    fetchProfitOverview(cfg.baseUrl, { sessionToken: sessionRes.token, accessToken: cfg.accessToken, sessionError: sessionRes.error }, now, siteStatus.quotaPerUnit, reqOpts),
    fetchChannelsHealth(cfg.baseUrl, primaryToken, reqOpts),
  ]);

  const alerts = [];
  if (channels?.autoDisabled > 0) alerts.push(`${channels.autoDisabled} 个渠道被自动禁用`);
  if (channels?.cooling > 0) alerts.push(`${channels.cooling} 个渠道冷却中`);
  if (hourStats?.errorSpike) alerts.push(`近 1 小时报错率 ${(hourStats.errorRate * 100).toFixed(1)}%（${hourStats.errorRequests}/${hourStats.totalRequests}）`);
  if (profit?.loss) alerts.push('近 24 小时净利为负');
  const fetchErrors = [
    concurrency?.error,
    hourStats?.error,
    channels?.error,
    profit?.error && !profit?.sessionRequired ? profit.error : '',
  ].filter(Boolean);
  if (fetchErrors.length) alerts.push('部分运行数据拉取失败');

  const ok = !!(
    (concurrency && !concurrency.error) ||
    (hourStats && !hourStats.error) ||
    (channels && !channels.error) ||
    (profit && !profit.error)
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
  };
}
