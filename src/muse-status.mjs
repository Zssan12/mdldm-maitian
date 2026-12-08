// Muse 5 账号状态采集：1 号读 MuseBridge / CCBaga-B，2–5 号读清单与 AliasMode 本地库及代理端口连通性（不强行拉起已关闭的浏览器窗口）
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// 来源：用户原话「先搞5个号吧」「5个号状态能不能显示出来」（默认最小槽位数，实际按清单/桥返回动态扩展）
export const MUSE_ACCOUNT_COUNT = 5;
// 来源：实测单机槽位号上限防御值（避免把端口号如 17906 误当号位）
const MAX_MUSE_SLOT = 99;
const TCP_PROBE_TIMEOUT_MS = 600;
// 来源：实测本机经 Tailscale SSH 隧道请求 Oracle MuseBridge /health 往返约 1124–1526ms，放宽至 4000ms
const HTTP_PROBE_TIMEOUT_MS = 4000;

function isPidAliveDefault(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function tcpProbeDefault(host, port, timeoutMs = TCP_PROBE_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const start = Date.now();
    let settled = false;
    const done = (reachable, error = '') => {
      if (settled) return;
      settled = true;
      resolve({ reachable, latencyMs: reachable ? Math.max(1, Date.now() - start) : null, error });
    };
    const sock = net.createConnection({ host, port });
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => {
      sock.destroy();
      done(true);
    });
    sock.once('timeout', () => {
      sock.destroy();
      done(false, '连接超时');
    });
    sock.once('error', (err) => {
      sock.destroy();
      done(false, err?.code || err?.message || '连接失败');
    });
  });
}

async function fetchJsonDefault(url, timeoutMs = HTTP_PROBE_TIMEOUT_MS) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return { ok: false, status: res.status, data: null, error: `HTTP ${res.status}` };
    const data = await res.json().catch(() => null);
    return { ok: true, status: res.status, data, error: '' };
  } catch (err) {
    return { ok: false, status: 0, data: null, error: err?.message || '请求失败' };
  }
}

function parseSlotNumber(val, maxSlot = MAX_MUSE_SLOT) {
  if (typeof val === 'number' && Number.isInteger(val) && val >= 1 && val <= maxSlot) return val;
  if (typeof val === 'string') {
    const named = val.match(/(?:muse[\s_-]*|#)(\d+)/i);
    if (named) {
      const n = Number(named[1]);
      if (Number.isInteger(n) && n >= 1 && n <= maxSlot) return n;
    }
    const m = val.match(/(?:^|[^\d])([1-9]\d*)(?:[^\d]|$)/);
    if (m) {
      const n = Number(m[1]);
      if (Number.isInteger(n) && n >= 1 && n <= maxSlot) return n;
    }
  }
  return null;
}

export function parseProxySpec(raw, fallbackHost = '127.0.0.1') {
  if (!raw) return { host: fallbackHost, port: null, type: '', nodeName: '' };
  let obj = raw;
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (!s) return { host: fallbackHost, port: null, type: '', nodeName: '' };
    if (s.startsWith('{')) {
      try { obj = JSON.parse(s); }
      catch { return { host: fallbackHost, port: null, type: '', nodeName: '' }; }
    } else {
      try {
        const u = new URL(s.includes('://') ? s : `http://${s}`);
        const port = Number(u.port);
        return {
          host: u.hostname || fallbackHost,
          port: Number.isInteger(port) && port > 0 && port <= 65535 ? port : null,
          type: u.protocol.replace(/:$/, '').toUpperCase(),
          nodeName: '',
        };
      } catch {
        return { host: fallbackHost, port: null, type: '', nodeName: '' };
      }
    }
  }
  if (typeof obj !== 'object' || Array.isArray(obj)) {
    return { host: fallbackHost, port: null, type: '', nodeName: '' };
  }
  const rawUrl = obj.proxyUrl || obj.proxy_url || obj.url;
  if (rawUrl && typeof rawUrl === 'string') {
    const fromUrl = parseProxySpec(rawUrl, fallbackHost);
    return {
      host: obj.proxyHost || obj.proxy_host || obj.host || fromUrl.host,
      port: Number(obj.proxyPort || obj.proxy_port || obj.port) || fromUrl.port,
      type: String(obj.proxyType || obj.proxy_type || obj.type || obj.protocol || fromUrl.type || '').toUpperCase(),
      nodeName: String(obj.nodeName || obj.node || obj.proxyNode || obj.clashNode || obj.node_name || fromUrl.nodeName || '').trim(),
    };
  }
  const portVal = Number(obj.proxyPort ?? obj.proxy_port ?? obj.port);
  const port = Number.isInteger(portVal) && portVal > 0 && portVal <= 65535 ? portVal : null;
  const host = String(obj.proxyHost || obj.proxy_host || obj.host || obj.server || obj.ip || fallbackHost).trim() || fallbackHost;
  const type = String(obj.proxyType || obj.proxy_type || obj.type || obj.protocol || obj.scheme || '').trim().toUpperCase();
  const nodeName = String(obj.nodeName || obj.node || obj.proxyNode || obj.clashNode || obj.node_name || obj.remark || '').trim();
  return { host, port, type, nodeName };
}

function normalizeManifestEntry(item, keyHint = '') {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  const slot = parseSlotNumber(item.slot ?? item.index ?? item.accountNo ?? item.num ?? item.id ?? keyHint ?? item.name);
  const envRaw = String(item.env || item.envType || item.browser || item.runtime || '').toLowerCase();
  const env = (slot === 1 || /ccbag|musebridge/.test(envRaw)) ? 'ccbag' : 'aliasmode';
  const proxyFromObj = parseProxySpec(item.proxy);
  const proxyFromUrl = parseProxySpec(item.proxyUrl || item.proxy_url);
  const flatPort = Number(item.proxyPort ?? item.proxy_port ?? item.port);
  const port = (Number.isInteger(flatPort) && flatPort > 0 && flatPort <= 65535 ? flatPort : null)
    ?? proxyFromObj.port
    ?? proxyFromUrl.port;
  const host = String(item.proxyHost || item.proxy_host || proxyFromObj.host || proxyFromUrl.host || '127.0.0.1').trim() || '127.0.0.1';
  const type = String(item.proxyType || item.proxy_type || proxyFromObj.type || proxyFromUrl.type || (port ? 'HTTP' : '')).toUpperCase();
  const nodeName = String(
    item.clash_proxy_node || item.clashProxyNode || item.nodeName || item.node || item.proxyNode || item.clashNode || item.node_name || proxyFromObj.nodeName || '',
  ).trim();
  return {
    slot,
    id: String(item.id || (slot ? `muse-${slot}` : keyHint || '')).trim(),
    name: String(item.name || item.label || item.title || '').trim(),
    env,
    profileId: String(item.profileId || item.profile_id || item.aliasmodeProfileId || '').trim(),
    profileDir: String(item.profileDir || item.profilePath || item.profile_path || item.userDataDir || '').trim(),
    bridgeUrl: String(item.bridgeUrl || item.muse_bridge_url || item.gatewayUrl || '').trim(),
    verifiedExitIp: String(item.verified_exit_ip || item.verifiedExitIp || '').trim(),
    loginState: item.loginState || (item.loggedIn === true ? 'ok' : item.loggedIn === false ? 'not_logged_in' : ''),
    note: String(item.note || item.notes || item.remark || '').trim(),
    proxy: { host, port, type, nodeName },
  };
}

export function readMuseManifest(manifestPath) {
  if (!manifestPath || !fs.existsSync(manifestPath)) {
    return { exists: false, path: manifestPath || '', accounts: [], error: '' };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    let rows = [];
    if (Array.isArray(raw)) {
      rows = raw.map(x => normalizeManifestEntry(x)).filter(Boolean);
    } else if (raw && typeof raw === 'object') {
      const list = raw.accounts || raw.items || raw.profiles;
      if (Array.isArray(list)) {
        rows = list.map(x => normalizeManifestEntry(x)).filter(Boolean);
      } else {
        const metaKeys = new Set(['version', 'updatedAt', 'updated_at', 'generatedAt', 'generated_at', 'note', 'notes']);
        rows = Object.entries(raw)
          .filter(([k, v]) => !metaKeys.has(k) && v && typeof v === 'object')
          .map(([k, v]) => normalizeManifestEntry(v, k))
          .filter(Boolean);
      }
    }
    return { exists: true, path: manifestPath, accounts: rows, error: '' };
  } catch (err) {
    return { exists: true, path: manifestPath, accounts: [], error: err?.message || '清单解析失败' };
  }
}

const AUTH_COOKIE_RE = /^(?:hatch_sess|__Secure-.*session.*)$/i;

function inspectProfileCookies(profile, profilesDir) {
  let hasAuthSession = false;
  let hasVisitCookies = false;
  if (profile?.cookies_json && profile.cookies_json !== '[]') {
    try {
      const parsed = JSON.parse(profile.cookies_json);
      if (Array.isArray(parsed) && parsed.length) {
        for (const c of parsed) {
          const dom = String(c?.domain || c?.host || '');
          const cname = String(c?.name || '');
          if (/muse\.ai/i.test(dom)) {
            hasVisitCookies = true;
            if (AUTH_COOKIE_RE.test(cname)) hasAuthSession = true;
          }
        }
      }
    } catch { /* ignore */ }
  }
  if (hasAuthSession) return { hasAuthSession: true, hasVisitCookies: true, source: 'cookies_json' };
  if (!profile?.id || !profilesDir) return { hasAuthSession: false, hasVisitCookies, source: '' };

  const candidates = [
    path.join(profilesDir, profile.id, 'Default', 'Network', 'Cookies'),
    path.join(profilesDir, profile.id, 'Default', 'Cookies'),
  ];
  for (const ckPath of candidates) {
    if (!fs.existsSync(ckPath)) continue;
    let cdb = null;
    try {
      cdb = new DatabaseSync(ckPath, { readOnly: true });
      const rows = cdb.prepare("SELECT name FROM cookies WHERE host_key LIKE '%muse.ai%'").all();
      if (rows.length > 0) hasVisitCookies = true;
      if (rows.some(r => AUTH_COOKIE_RE.test(String(r?.name || '')))) {
        return { hasAuthSession: true, hasVisitCookies: true, source: 'chromium_cookies' };
      }
    } catch {
      // If SQLite is temporarily locked, avoid guessing auth from file existence alone.
    } finally {
      try { cdb?.close(); } catch { /* ignore */ }
    }
  }
  return { hasAuthSession: false, hasVisitCookies, source: hasVisitCookies ? 'visit_only' : '' };
}

export function readAliasmodeStore(dbPath, profilesDir) {
  if (!dbPath || !fs.existsSync(dbPath)) {
    return { exists: false, profiles: [], launchesByProfile: new Map(), error: '' };
  }
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const profiles = db.prepare(
      'SELECT id, name, engine, proxy_json, last_open_at, trashed_at, custom_no, cookies_json FROM profiles WHERE COALESCE(trashed_at, 0) = 0 ORDER BY created_at ASC, name ASC',
    ).all().map(p => ({
      ...p,
      proxy: parseProxySpec(p.proxy_json),
      cookieInfo: inspectProfileCookies(p, profilesDir),
    }));
    const launchesByProfile = new Map();
    try {
      const launches = db.prepare('SELECT profile_id, pid, debug_port, ws, started_at, user_data_dir, engine FROM launches').all();
      for (const l of launches) launchesByProfile.set(l.profile_id, l);
    } catch { /* launches table may not exist in an empty DB */ }
    return { exists: true, profiles, launchesByProfile, error: '' };
  } catch (err) {
    return { exists: true, profiles: [], launchesByProfile: new Map(), error: err?.message || '读取 AliasMode 数据库失败' };
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

export function readBridgeTasksSummary(tasksPath) {
  if (!tasksPath || !fs.existsSync(tasksPath)) {
    return { exists: false, total: 0, activeCount: 0, lastTask: null, lastTaskBySlot: new Map(), error: '' };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(tasksPath, 'utf8'));
    const list = raw && typeof raw === 'object' ? Object.values(raw).filter(x => x && typeof x === 'object') : [];
    list.sort((a, b) => Number(b.created_at || 0) - Number(a.created_at || 0));
    const toTaskView = (t) => ({
      id: t.id || '',
      object: t.object || '',
      status: t.status || '',
      slot: Number(t.slot) || 1,
      sessionKey: t.session_key || '',
      createdAt: Number(t.created_at || 0) || null,
      errorCode: t.error?.code || '',
      errorMessage: t.error?.message || '',
    });
    const latest = list[0] ? toTaskView(list[0]) : null;
    const activeCount = list.filter(t => t.status === 'queued' || t.status === 'running').length;
    const lastTaskBySlot = new Map();
    for (const item of list) {
      const slot = Number(item.slot) || 1;
      if (!lastTaskBySlot.has(slot)) lastTaskBySlot.set(slot, toTaskView(item));
    }
    return {
      exists: true,
      total: list.length,
      activeCount,
      lastTask: latest,
      lastTaskBySlot,
      error: '',
    };
  } catch (err) {
    return { exists: true, total: 0, activeCount: 0, lastTask: null, lastTaskBySlot: new Map(), error: err?.message || '读取任务记录失败' };
  }
}

// z家总览「Muse 出视频」：读 MuseBridge 的任务记录（只读），给出在跑/排队/今天完成失败数和最近几条
// 不往外带成片地址、会话链接和提示词原文（用户：前端不能看到上游地址）
const scrubUrl = (s) => String(s || '').replace(/https?:\/\/\S+|sandbox:\/\/\S+/g, '…');
export function readMuseJobs(tasksPath, now = Date.now(), recentN = 8) {   // 8 条：总览一屏放得下
  if (!tasksPath || !fs.existsSync(tasksPath)) return { ok: false, error: '没找到 Muse 任务记录' };
  let list;
  try {
    const raw = JSON.parse(fs.readFileSync(tasksPath, 'utf8'));
    list = Object.values(raw || {}).filter(t => t && typeof t === 'object');
  } catch (err) { return { ok: false, error: '读 Muse 任务记录失败：' + (err?.message || err) }; }
  list.sort((a, b) => Number(b.created_at || 0) - Number(a.created_at || 0));
  const kindOf = (t) => t.operation === 'extend' ? '续写视频' : String(t.object || '').startsWith('image') ? '图片' : '视频';
  const view = (t) => ({
    id: t.id || '',
    kind: kindOf(t),
    status: t.status || '',
    project: t.session_key || '',
    account: t.account_label || (t.slot ? `Muse-${t.slot}` : ''),
    createdAt: Number(t.created_at || 0) * 1000 || null,
    seconds: t.result?.seconds ?? null,
    error: t.status === 'failed' ? scrubUrl(t.error?.message).slice(0, 80) : '',
  });
  const day0 = new Date(now); day0.setHours(0, 0, 0, 0);
  const today = list.filter(t => Number(t.created_at || 0) * 1000 >= day0.getTime());
  const oldest = list.length ? Number(list[list.length - 1].created_at || 0) * 1000 : 0;
  return {
    ok: true,
    running: list.filter(t => t.status === 'running').map(view),
    queued: list.filter(t => t.status === 'queued').map(view),
    today: {
      completed: today.filter(t => t.status === 'completed').length,
      failed: today.filter(t => t.status === 'failed').length,
      videos: today.filter(t => t.status === 'completed' && kindOf(t) !== '图片').length,
      capped: list.length > 0 && oldest >= day0.getTime(),   // 记录只留最近 200 条（沿用 MuseBridge _save_tasks），今天全在里面时数字可能偏少
    },
    recent: list.filter(t => t.status === 'completed' || t.status === 'failed').slice(0, recentN).map(view),
  };
}

// z家总览「Muse 出视频」每个号的额度：只取号名、状态和赠送额度（用户 11-28：不显示周额度，只显示赠送的额度），不带上游地址、代理和窗口信息
export function museQuotaView(status) {
  if (!status?.ok || !Array.isArray(status.accounts)) return null;
  return status.accounts.map(a => ({
    slot: a.slot,
    label: `Muse-${a.slot}`,
    health: a.health || '',
    loginState: a.loginState || '',
    loginLabel: a.loginLabel || '',
    plan: a.quota?.plan || '',
    bonusUsedPct: a.quota?.additionalUsedPct ?? null,
    bonusLeft: a.quota?.bonusLeft || '',
    fetchedAt: a.quota?.fetchedAt || null,
    invite: a.quota?.invite || null,
  }));
}

// Muse 设置页「Additional tokens / 额外的使用额度」剩余：英文「30B tokens left」、中文「剩余 10 亿个口令」，统一成「300 亿」
const TOKEN_UNIT = { K: 1e3, M: 1e6, B: 1e9, T: 1e12 };
export function bonusLeftText(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  let n = null;
  const en = s.match(/([\d.,]+)\s*([KMBT])\b/i);
  const zh = s.match(/([\d.,]+)\s*(万亿|亿|万)/);
  if (en) n = parseFloat(en[1].replace(/,/g, '')) * TOKEN_UNIT[en[2].toUpperCase()];
  else if (zh) n = parseFloat(zh[1].replace(/,/g, '')) * { 万: 1e4, 亿: 1e8, 万亿: 1e12 }[zh[2]];
  if (n == null || !Number.isFinite(n)) return s;
  return n >= 1e8 ? `${+(n / 1e8).toFixed(1)} 亿` : n >= 1e4 ? `${+(n / 1e4).toFixed(1)} 万` : String(n);
}

function normalizeQuota(q) {
  if (!q || typeof q !== 'object') return null;
  return {
    plan: q.plan || '',
    weeklyUsedPct: q.weekly_used_pct ?? null,
    resets: q.resets || '',
    additionalUsedPct: q.additional_used_pct ?? null,
    additionalLeft: q.additional_left || '',
    bonusLeft: bonusLeftText(q.additional_left),
    fetchedAt: q.fetched_at ? Math.round(Number(q.fetched_at) * 1000) : null,
    // 本号邀请码（用户 11-29「muse 邀请码可以也显示在z家吗 就是他们账号里的 方便我邀请别人这样」），MuseBridge 读额度时顺手从邀请面板读
    invite: q.invite?.code ? { code: String(q.invite.code), usesLeft: q.invite.uses_left ?? null } : null,
  };
}

function formatEpoch(val) {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return null;
  // AliasMode timestamps may be seconds or milliseconds
  return n < 1e12 ? n * 1000 : n;
}

function matchAliasmodeProfiles(manifestEntries, dbProfiles, slotCount = MUSE_ACCOUNT_COUNT) {
  const usedIds = new Set();
  const bySlot = new Map();

  for (const entry of manifestEntries) {
    if (entry.env === 'ccbag' || entry.slot === 1) continue;
    let prof = null;
    if (entry.profileId) {
      prof = dbProfiles.find(p => !usedIds.has(p.id) && p.id === entry.profileId) || null;
    }
    if (!prof && entry.name) {
      const targetName = entry.name.toLowerCase();
      prof = dbProfiles.find(p => !usedIds.has(p.id) && String(p.name || '').trim().toLowerCase() === targetName) || null;
    }
    if (!prof && entry.slot) {
      prof = dbProfiles.find(p => !usedIds.has(p.id) && parseSlotNumber(p.name, slotCount) === entry.slot) || null;
    }
    if (prof) usedIds.add(prof.id);
    const slot = entry.slot && entry.slot >= 2 && entry.slot <= slotCount ? entry.slot : null;
    if (slot && !bySlot.has(slot)) bySlot.set(slot, { manifest: entry, profile: prof });
  }

  // Fallback: assign remaining AliasMode profiles (prefer Muse-named ones if many profiles exist)
  const remaining = dbProfiles.filter(p => !usedIds.has(p.id));
  const museNamed = remaining.filter(p => /muse/i.test(String(p.name || '')));
  const pool = museNamed.length ? museNamed : remaining;

  for (const prof of pool) {
    const hinted = parseSlotNumber(prof.name, slotCount);
    if (hinted && hinted >= 2 && hinted <= slotCount && !bySlot.has(hinted)) {
      bySlot.set(hinted, { manifest: null, profile: prof });
      usedIds.add(prof.id);
    }
  }
  for (const prof of pool) {
    if (usedIds.has(prof.id)) continue;
    for (let slot = 2; slot <= slotCount; slot++) {
      if (!bySlot.has(slot)) {
        bySlot.set(slot, { manifest: null, profile: prof });
        usedIds.add(prof.id);
        break;
      }
    }
  }
  return bySlot;
}

async function inspectOpenDebugTabs(debugPort, fetchJson) {
  const port = Number(debugPort);
  if (!Number.isInteger(port) || port <= 0) return { reachable: false, museTabs: [] };
  const res = await fetchJson(`http://127.0.0.1:${port}/json/list`, 450);
  if (!res.ok || !Array.isArray(res.data)) return { reachable: false, museTabs: [] };
  const museTabs = res.data
    .filter(t => t && t.type === 'page' && /muse\.ai/i.test(String(t.url || '')))
    .map(t => ({ url: String(t.url || ''), title: String(t.title || '') }));
  return { reachable: true, museTabs };
}

export async function collectMuseAccountsStatus(config = {}, opts = {}) {
  const home = os.homedir();
  const manifestPath = opts.manifestPath ?? process.env.MAITIAN_MUSE_MANIFEST ?? config.muse?.manifestPath
    ?? path.join(home, 'agents-demo', 'notes', 'muse-5accounts-manifest.json');
  const aliasmodeDbPath = opts.aliasmodeDbPath ?? process.env.MAITIAN_ALIASMODE_DB ?? config.muse?.aliasmodeDbPath
    ?? path.join(home, 'Library', 'Application Support', 'com.aliasmode.desktop', 'profiles.sqlite');
  const aliasmodeProfilesDir = opts.aliasmodeProfilesDir ?? config.muse?.aliasmodeProfilesDir
    ?? path.join(path.dirname(aliasmodeDbPath), 'profiles');
  const aliasmodeApiUrl = (opts.aliasmodeApiUrl ?? process.env.MAITIAN_ALIASMODE_API ?? config.muse?.aliasmodeApiUrl ?? 'http://127.0.0.1:50400').replace(/\/$/, '');
  const bridgeUrl = (opts.bridgeUrl ?? process.env.MAITIAN_MUSE_BRIDGE_URL ?? config.muse?.bridgeUrl ?? 'http://127.0.0.1:18610').replace(/\/$/, '');
  const bridgeTasksPath = opts.bridgeTasksPath ?? process.env.MAITIAN_MUSE_TASKS ?? config.muse?.bridgeTasksPath
    ?? path.join(home, 'Applications', 'MuseBridge', 'tasks.json');
  const ccbagSockPath = opts.ccbagSockPath ?? process.env.MAITIAN_CCBAG_SOCK ?? config.muse?.ccbagSockPath
    ?? path.join(home, '.claude', 'ccbag-browser', 'automation-run', 'mcp.sock');
  const defaultSlot1ProxyPort = Number(opts.defaultSlot1ProxyPort ?? config.muse?.ccbagProxyPort ?? config.proxy?.overseasPort ?? 17897) || 17897;

  const tcpProbe = opts.tcpProbe || tcpProbeDefault;
  const fetchJson = opts.fetchJson || fetchJsonDefault;
  const isPidAlive = opts.isPidAlive || isPidAliveDefault;

  const manifest = readMuseManifest(manifestPath);
  const aliasStore = readAliasmodeStore(aliasmodeDbPath, aliasmodeProfilesDir);
  const tasksSummary = readBridgeTasksSummary(bridgeTasksPath);

  const [bridgeRes, aliasApiRes] = await Promise.all([
    fetchJson(`${bridgeUrl}/health`, HTTP_PROBE_TIMEOUT_MS),
    fetchJson(`${aliasmodeApiUrl}/api/v1/status`, 450),
  ]);

  const bridgeData = bridgeRes.ok && bridgeRes.data && typeof bridgeRes.data === 'object' ? bridgeRes.data : null;
  const bridgeUp = !!(bridgeData && bridgeData.ok);
  let slotCount = MUSE_ACCOUNT_COUNT;
  for (const a of manifest.accounts) {
    if (Number.isInteger(a?.slot) && a.slot > slotCount && a.slot <= MAX_MUSE_SLOT) slotCount = a.slot;
  }
  if (Array.isArray(bridgeData?.slots)) {
    for (const bs of bridgeData.slots) {
      const sNum = Number(bs?.slot);
      if (Number.isInteger(sNum) && sNum > slotCount && sNum <= MAX_MUSE_SLOT) slotCount = sNum;
    }
  }
  const poolTotal = Number(bridgeData?.pool?.total_slots);
  if (Number.isInteger(poolTotal) && poolTotal > slotCount && poolTotal <= MAX_MUSE_SLOT) slotCount = poolTotal;
  for (const p of aliasStore.profiles) {
    if (/muse/i.test(String(p?.name || ''))) {
      const sNum = parseSlotNumber(p.name, MAX_MUSE_SLOT);
      if (sNum && sNum > slotCount) slotCount = sNum;
    }
  }

  const bridgeBySlot = new Map();
  if (Array.isArray(bridgeData?.slots)) {
    for (const bs of bridgeData.slots) {
      const sNum = Number(bs?.slot);
      if (Number.isInteger(sNum) && sNum >= 1 && sNum <= slotCount) {
        bridgeBySlot.set(sNum, bs);
      }
    }
  }
  const aliasmodeApiUp = !!(aliasApiRes.ok && aliasApiRes.data?.code === 0);
  const sockExists = fs.existsSync(ccbagSockPath);

  // Build raw slot specs before deduplicated proxy TCP checks
  const slot1Manifest = manifest.accounts.find(a => a.slot === 1 || a.env === 'ccbag') || null;
  const slot1Proxy = {
    host: slot1Manifest?.proxy?.host || '127.0.0.1',
    port: slot1Manifest?.proxy?.port ?? defaultSlot1ProxyPort,
    type: slot1Manifest?.proxy?.type || 'HTTP',
    nodeName: slot1Manifest?.proxy?.nodeName || 'CCBaga-B 默认节点',
  };

  const matchedAlias = matchAliasmodeProfiles(manifest.accounts, aliasStore.profiles, slotCount);

  // Deduplicate proxy host:port probes so all slots check fast in parallel
  const proxyTargets = new Map();
  const addProxyTarget = (p) => {
    if (p?.port) proxyTargets.set(`${p.host || '127.0.0.1'}:${p.port}`, { host: p.host || '127.0.0.1', port: p.port });
  };
  addProxyTarget(slot1Proxy);

  const rawSlots = [];
  for (let slot = 2; slot <= slotCount; slot++) {
    const hit = matchedAlias.get(slot) || { manifest: null, profile: null };
    const m = hit.manifest;
    const prof = hit.profile;
    const proxy = {
      host: m?.proxy?.host || prof?.proxy?.host || '127.0.0.1',
      port: m?.proxy?.port ?? prof?.proxy?.port ?? null,
      type: m?.proxy?.type || prof?.proxy?.type || '',
      nodeName: m?.proxy?.nodeName || prof?.proxy?.nodeName || (m?.proxy?.port || prof?.proxy?.port ? `端口 ${m?.proxy?.port ?? prof?.proxy?.port}` : '未绑定节点'),
    };
    addProxyTarget(proxy);
    rawSlots.push({ slot, m, prof, proxy });
  }

  const proxyResults = new Map();
  await Promise.all([...proxyTargets.entries()].map(async ([k, t]) => {
    proxyResults.set(k, await tcpProbe(t.host, t.port, TCP_PROBE_TIMEOUT_MS));
  }));

  const probeResultOf = (p) => {
    if (!p?.port) return { reachable: null, latencyMs: null, error: '未配置代理端口' };
    return proxyResults.get(`${p.host || '127.0.0.1'}:${p.port}`) || { reachable: false, latencyMs: null, error: '未探测' };
  };

  const slotLastTaskError = (lastTask, bridgeSlot, quota, health) => {
    if (lastTask?.status !== 'failed' || !lastTask.errorMessage) return '';
    const isHealthy = !health || health === 'healthy';
    if (isHealthy) {
      // 账号健康且连续报错已清零（如已重新登录或恢复）时，不再把历史失败任务当作当前故障挂红字
      if (bridgeSlot && Number(bridgeSlot.consecutive_errors ?? 0) <= 0) return '';
      // 即使仍有连续报错计数，只要后来已成功刷新额度，说明账号与网关已恢复正常
      const quotaAtMs = quota?.fetchedAt
        ?? (bridgeSlot?.quota_at ? Math.round(Number(bridgeSlot.quota_at) * 1000) : null);
      const taskAtMs = bridgeSlot?.last_finished_at
        ? Math.round(Number(bridgeSlot.last_finished_at) * 1000)
        : (lastTask.createdAt ? Math.round(Number(lastTask.createdAt) * 1000) : null);
      if (quotaAtMs && taskAtMs && quotaAtMs > taskAtMs) return '';
    }
    return lastTask.errorMessage;
  };

  const buildRemoteOracleSlot = ({
    slot,
    m,
    bSlot,
    proxy,
    slotLastTask,
    slotQuota,
    slotHealth,
    bridgeUp,
    threadsCount = null,
    queuedOrRunning = 0,
    maxQueued = null,
  }) => {
    const windowState = bSlot.window_open ? 'open' : 'standby';
    const windowLabel = bSlot.window_open ? '运行中 (Oracle)' : '待机 (Oracle)';
    let workState = bSlot.window_open ? 'idle' : 'standby';
    let workLabel = bSlot.window_open ? '空闲 (Oracle)' : '待机';
    let loginState = 'pending_login';
    let loginLabel = '待检查';
    if (slotHealth === 'healthy') {
      loginState = (bSlot.quota || bSlot.window_open || (bSlot.completed_tasks ?? 0) > 0) ? 'ok' : 'session_present';
      loginLabel = bSlot.window_open ? '已登录 (Oracle)' : '已登录 (待机)';
    }
    if (slotHealth === 'face_verify') {
      loginState = 'not_logged_in';
      loginLabel = '卡在人脸验证';
    } else if (slotHealth === 'auth_expired') {
      loginState = 'not_logged_in';
      loginLabel = '登录失效 (已隔离)';
    } else if (slotQuota && loginState === 'session_present') {
      loginState = 'ok';
      loginLabel = '已登录 (待机)';
    }
    const slotBusy = !!bSlot?.busy;
    const slotActiveProgress = bSlot?.active_task_progress ?? null;
    if (slotBusy) {
      workState = 'busy';
      workLabel = slotActiveProgress != null ? `忙碌中 ${slotActiveProgress}%` : '忙碌中';
    } else if (slotHealth === 'cooldown' || slotHealth === 'quota_exhausted') {
      workState = 'cooldown';
      workLabel = slotHealth === 'quota_exhausted' ? '额度受限 (隔离)' : '冷却中';
    }
    const slotError = (slotHealth !== 'healthy' && bSlot?.isolation_reason)
      ? bSlot.isolation_reason
      : slotLastTaskError(slotLastTask, bSlot, slotQuota, slotHealth);
    return {
      slot,
      id: m?.id || bSlot?.id || `muse-${slot}`,
      name: m?.name || bSlot?.name || `Muse-${slot}`,
      env: 'oracle',
      envLabel: 'Oracle · Chromium',
      configured: true,
      profileId: bSlot?.profile_id || m?.profileId || '',
      windowState,
      windowLabel,
      debugPort: bSlot?.debug_port ?? null,
      loginState,
      loginLabel,
      workState,
      workLabel,
      proxy: {
        ...proxy,
        host: 'oracle-mihomo',
        port: bSlot?.proxy_port ?? proxy.port,
        type: 'HTTP',
        nodeName: bSlot?.proxy_node || proxy.nodeName,
        reachable: bridgeUp && slotHealth !== 'offline',
        latencyMs: null,
        error: bridgeUp ? '' : 'Oracle 网关离线',
      },
      quota: slotQuota,
      threadsCount,
      activeTaskId: bSlot?.active_task_id || null,
      activeTaskProgress: slotActiveProgress,
      queuedOrRunning,
      maxQueued,
      lastTask: slotLastTask,
      health: slotHealth,
      isolationReason: bSlot?.isolation_reason || '',
      totalTasks: bSlot?.total_tasks ?? 0,
      completedTasks: bSlot?.completed_tasks ?? 0,
      failedTasks: bSlot?.failed_tasks ?? 0,
      onVirtualScreen: bSlot?.on_virtual_screen ?? null,
      lastOpenAt: null,
      verifiedExitIp: m?.verifiedExitIp || '',
      error: slotError,
      note: m?.note || '',
    };
  };

  // Assemble Slot 1 (Oracle linux_chromium when migrated, else CCBaga-B + MuseBridge)
  const s1Tcp = probeResultOf(slot1Proxy);
  const s1Bridge = bridgeBySlot.get(1) || null;
  const s1IsRemoteLinux = s1Bridge?.env_type === 'linux_chromium';
  const s1LastTask = tasksSummary.lastTaskBySlot.get(1) || (s1Bridge?.last_task_id ? {
    id: s1Bridge.last_task_id,
    object: '',
    status: s1Bridge.last_task_status || '',
    slot: 1,
    sessionKey: '',
    createdAt: s1Bridge.last_finished_at || null,
    errorCode: '',
    errorMessage: '',
  } : (s1IsRemoteLinux ? null : tasksSummary.lastTask));
  const s1Health = s1Bridge?.health || (s1IsRemoteLinux ? 'healthy' : '');
  const authExpired = s1Health === 'auth_expired' || (s1LastTask?.status === 'failed' && s1LastTask?.errorCode === 'auth_expired');
  const hasBridgeSlots = Array.isArray(bridgeData?.slots);
  const s1Quota = normalizeQuota(s1Bridge?.quota ?? (hasBridgeSlots ? null : bridgeData?.quota));
  const s1Busy = s1Bridge
    ? !!s1Bridge.busy
    : (hasBridgeSlots ? false : !!(bridgeData?.busy || Number(bridgeData?.queued_or_running || 0) > 0));
  const s1ActiveTaskId = s1Bridge ? (s1Bridge.active_task_id || null) : (hasBridgeSlots ? null : (bridgeData?.active_task_id || null));
  const s1ActiveProgress = s1Bridge?.active_task_progress ?? null;
  const s1BridgeOnline = hasBridgeSlots ? !!(s1Bridge && bridgeUp) : bridgeUp;

  const accounts = [];
  if (s1IsRemoteLinux) {
    accounts.push(buildRemoteOracleSlot({
      slot: 1,
      m: slot1Manifest,
      bSlot: s1Bridge,
      proxy: slot1Proxy,
      slotLastTask: s1LastTask,
      slotQuota: s1Quota,
      slotHealth: s1Health,
      bridgeUp,
      threadsCount: bridgeData?.threads_count ?? null,
      queuedOrRunning: bridgeData?.queued_or_running ?? 0,
      maxQueued: bridgeData?.max_queued ?? 4,
    }));
  } else {
    let s1LoginState = 'offline';
    let s1LoginLabel = '网关离线';
    if (s1Health === 'face_verify') {
      // 用户 11-29 同意：卡在人脸验证单独标出来，本人去过
      s1LoginState = 'not_logged_in';
      s1LoginLabel = '卡在人脸验证';
    } else if (authExpired) {
      s1LoginState = 'not_logged_in';
      s1LoginLabel = '登录失效';
    } else if (s1BridgeOnline) {
      if (s1Quota || Number(bridgeData?.threads_count || 0) > 0 || s1LastTask?.status === 'completed') {
        s1LoginState = 'ok';
        s1LoginLabel = '已登录';
      } else {
        s1LoginState = 'unknown';
        s1LoginLabel = '网关在线 · 待确认登录';
      }
    } else if (sockExists) {
      s1LoginState = 'unknown';
      s1LoginLabel = hasBridgeSlots && !s1Bridge ? '仅本机备用 · 浏览器在线' : '浏览器在线 · 网关未连';
    } else if (hasBridgeSlots && !s1Bridge && bridgeUp) {
      s1LoginLabel = '仅本机保留 (未运行)';
    }

    const s1WindowState = s1BridgeOnline || sockExists ? 'open' : 'offline';
    const s1WindowLabel = s1BridgeOnline ? '运行中 (MuseBridge)' : sockExists ? '浏览器运行中' : '未启动';
    const s1WorkState = !s1BridgeOnline ? (sockExists ? 'idle' : 'offline') : s1Busy ? 'busy' : s1Health === 'cooldown' ? 'cooldown' : 'idle';
    const s1WorkLabel = !s1BridgeOnline
      ? (sockExists ? '仅本机空闲' : (hasBridgeSlots && !s1Bridge && bridgeUp ? '本机保留' : '网关离线'))
      : s1Busy
        ? (s1ActiveProgress != null ? `忙碌中 ${s1ActiveProgress}%` : `忙碌中 (${bridgeData?.queued_or_running || 1}/${bridgeData?.max_queued || 4})`)
        : s1Health === 'cooldown'
          ? '冷却中'
          : '空闲';
    const s1Error = !bridgeUp
      ? (bridgeRes.error || 'MuseBridge 未响应')
      : (s1Health && s1Health !== 'healthy' && s1Bridge?.isolation_reason)
        ? s1Bridge.isolation_reason
        : slotLastTaskError(s1LastTask, s1Bridge, s1Quota, s1Health);

    accounts.push({
      slot: 1,
      id: slot1Manifest?.id || 'muse-1',
      name: slot1Manifest?.name || 'Muse-1 · 主号',
      env: 'ccbag',
      envLabel: 'CCBaga-B',
      configured: true,
      profileId: 'automation-profile',
      windowState: s1WindowState,
      windowLabel: s1WindowLabel,
      debugPort: null,
      loginState: s1LoginState,
      loginLabel: s1LoginLabel,
      workState: s1WorkState,
      workLabel: s1WorkLabel,
      proxy: { ...slot1Proxy, ...s1Tcp },
      quota: s1Quota,
      threadsCount: bridgeData?.threads_count ?? null,
      activeTaskId: s1ActiveTaskId,
      activeTaskProgress: s1ActiveProgress,
      queuedOrRunning: bridgeData?.queued_or_running ?? 0,
      maxQueued: bridgeData?.max_queued ?? 4,
      lastTask: s1LastTask,
      health: s1Health || 'healthy',
      isolationReason: s1Bridge?.isolation_reason || '',
      totalTasks: s1Bridge?.total_tasks ?? 0,
      completedTasks: s1Bridge?.completed_tasks ?? 0,
      failedTasks: s1Bridge?.failed_tasks ?? 0,
      onVirtualScreen: s1Bridge?.on_virtual_screen ?? null,
      lastOpenAt: null,
      verifiedExitIp: slot1Manifest?.verifiedExitIp || '',
      error: s1Error,
      note: slot1Manifest?.note || '',
    });
  }

  // Assemble Slots 2..N (Oracle linux_chromium or AliasMode) in parallel for any open debug-port tab checks
  const restAccounts = await Promise.all(rawSlots.map(async ({ slot, m, prof, proxy }) => {
    const pTcp = probeResultOf(proxy);
    const bSlot = bridgeBySlot.get(slot) || null;
    const isRemoteLinux = bSlot?.env_type === 'linux_chromium';
    const configured = !!(m || prof || isRemoteLinux);
    if (!configured) {
      return {
        slot,
        id: `muse-${slot}`,
        name: `Muse-${slot}`,
        env: 'aliasmode',
        envLabel: 'AliasMode',
        configured: false,
        profileId: '',
        windowState: 'unconfigured',
        windowLabel: '待配置',
        debugPort: null,
        loginState: 'unconfigured',
        loginLabel: '未配置',
        workState: 'unconfigured',
        workLabel: '待配置',
        proxy: { ...proxy, ...pTcp },
        quota: null,
        threadsCount: null,
        activeTaskId: null,
        activeTaskProgress: null,
        queuedOrRunning: 0,
        maxQueued: null,
        lastTask: null,
        health: 'unconfigured',
        isolationReason: '',
        totalTasks: 0,
        completedTasks: 0,
        failedTasks: 0,
        onVirtualScreen: null,
        lastOpenAt: null,
        error: '',
        note: '等待新界面与节点配置',
      };
    }

    const slotQuota = normalizeQuota(bSlot?.quota);
    const slotHealth = bSlot?.health || 'healthy';
    const slotLastTask = tasksSummary.lastTaskBySlot.get(slot) || (bSlot?.last_task_id ? {
      id: bSlot.last_task_id,
      object: '',
      status: bSlot.last_task_status || '',
      slot,
      sessionKey: '',
      createdAt: bSlot.last_finished_at || null,
      errorCode: '',
      errorMessage: '',
    } : null);

    if (isRemoteLinux) {
      return buildRemoteOracleSlot({
        slot,
        m,
        bSlot,
        proxy,
        slotLastTask,
        slotQuota,
        slotHealth,
        bridgeUp,
      });
    }

    const profileId = prof?.id || m?.profileId || '';
    const launch = profileId ? aliasStore.launchesByProfile.get(profileId) : null;
    const alive = !!(launch && isPidAlive(launch.pid)) || !!bSlot?.window_open;
    const debugPort = (alive && Number(launch?.debug_port) > 0 ? Number(launch.debug_port) : null) ?? (bSlot?.debug_port ?? null);
    const hasAuthSession = !!prof?.cookieInfo?.hasAuthSession;
    const hasVisitCookies = !!prof?.cookieInfo?.hasVisitCookies;
    const lastOpenAt = formatEpoch(prof?.last_open_at);
    const slotBusy = !!bSlot?.busy;
    const slotActiveTaskId = bSlot?.active_task_id || null;
    const slotActiveProgress = bSlot?.active_task_progress ?? null;

    let windowState = 'standby';
    let windowLabel = '待机未启动';
    let workState = 'standby';
    let workLabel = '待机';
    let loginState = 'pending_login';
    let loginLabel = '待登录';
    let tabHint = '';

    if (alive) {
      windowState = 'open';
      windowLabel = debugPort ? `已打开 :${debugPort}` : '窗口已打开';
      workState = 'idle';
      workLabel = '空闲 (已打开)';
      const tabs = debugPort ? await inspectOpenDebugTabs(debugPort, fetchJson) : { reachable: false, museTabs: [] };
      const authTab = tabs.museTabs.find(t => /\/(auth|login|signin)/i.test(t.url) || /sign in|log in/i.test(t.title));
      const threadTab = tabs.museTabs.find(t => /\/thread\//i.test(t.url));
      const activeMuseTab = tabs.museTabs.find(t => !/\/(auth|login|signin)/i.test(t.url));
      if (authTab && !threadTab) {
        loginState = 'not_logged_in';
        loginLabel = '待登录 (登录页)';
        tabHint = authTab.title || authTab.url;
      } else if (m?.loginState === 'ok' || threadTab || hasAuthSession) {
        loginState = 'ok';
        loginLabel = '已登录';
        tabHint = (threadTab || activeMuseTab)?.title || '';
      } else {
        loginState = 'pending_login';
        loginLabel = '已打开 · 待登录';
        tabHint = activeMuseTab?.title || '';
      }
    } else {
      if (m?.loginState === 'ok') {
        loginState = 'ok';
        loginLabel = '已登录 (待机)';
      } else if (m?.loginState === 'not_logged_in') {
        loginState = 'not_logged_in';
        loginLabel = '未登录';
      } else if (hasAuthSession) {
        loginState = 'session_present';
        loginLabel = '有会话待机';
      } else if (hasVisitCookies || lastOpenAt) {
        loginState = 'pending_login';
        loginLabel = '待登录';
      } else {
        loginState = 'pending_login';
        loginLabel = '待初次登录';
      }
    }

    if (slotHealth === 'face_verify') {
      loginState = 'not_logged_in';
      loginLabel = '卡在人脸验证';
    } else if (slotHealth === 'auth_expired') {
      loginState = 'not_logged_in';
      loginLabel = '登录失效 (已隔离)';
    } else if (slotQuota && loginState === 'session_present') {
      loginState = 'ok';
      loginLabel = '已登录 (待机)';
    }

    if (slotBusy) {
      workState = 'busy';
      workLabel = slotActiveProgress != null ? `忙碌中 ${slotActiveProgress}%` : '忙碌中';
    } else if (slotHealth === 'cooldown' || slotHealth === 'quota_exhausted') {
      workState = 'cooldown';
      workLabel = slotHealth === 'quota_exhausted' ? '额度受限 (隔离)' : '冷却中';
    }

    const engineRaw = String(prof?.engine || 'chromium').trim();
    const engineLabel = engineRaw.toLowerCase() === 'firefox' ? 'AliasMode · Firefox' : 'AliasMode · Chromium';
    const effProxy = { ...proxy, ...pTcp };
    const slotError = pTcp.reachable === false && proxy.port
      ? `代理 ${proxy.port} 不通（${pTcp.error}）`
      : (slotHealth !== 'healthy' && bSlot?.isolation_reason)
        ? bSlot.isolation_reason
        : slotLastTaskError(slotLastTask, bSlot, slotQuota, slotHealth);

    return {
      slot,
      id: m?.id || bSlot?.id || `muse-${slot}`,
      name: m?.name || bSlot?.name || prof?.name || `Muse-${slot}`,
      env: 'aliasmode',
      envLabel: engineLabel,
      configured: true,
      profileId,
      windowState,
      windowLabel,
      debugPort,
      loginState,
      loginLabel,
      workState,
      workLabel,
      proxy: effProxy,
      quota: slotQuota,
      threadsCount: null,
      activeTaskId: slotActiveTaskId,
      activeTaskProgress: slotActiveProgress,
      queuedOrRunning: 0,
      maxQueued: null,
      lastTask: slotLastTask,
      health: slotHealth,
      isolationReason: bSlot?.isolation_reason || '',
      totalTasks: bSlot?.total_tasks ?? 0,
      completedTasks: bSlot?.completed_tasks ?? 0,
      failedTasks: bSlot?.failed_tasks ?? 0,
      onVirtualScreen: bSlot?.on_virtual_screen ?? null,
      lastOpenAt,
      verifiedExitIp: m?.verifiedExitIp || '',
      error: slotError,
      note: tabHint || m?.note || '',
    };
  }));

  accounts.push(...restAccounts);
  accounts.sort((a, b) => a.slot - b.slot);

  const summary = {
    total: accounts.length,
    configured: accounts.filter(a => a.configured).length,
    loggedIn: accounts.filter(a => a.loginState === 'ok').length,
    readyOrLoggedIn: accounts.filter(a => a.loginState === 'ok' || a.loginState === 'session_present').length,
    windowOpen: accounts.filter(a => a.windowState === 'open').length,
    busy: accounts.filter(a => a.workState === 'busy').length,
    proxyOk: accounts.filter(a => a.proxy.reachable === true).length,
    proxyConfigured: accounts.filter(a => a.proxy.port != null).length,
    bridgeUp,
    poolMode: bridgeData?.pool ? `${slotCount}-pool` : 'single',
    queuedOrRunning: bridgeData?.queued_or_running ?? 0,
    maxQueued: bridgeData?.max_queued ?? 4,
    aliasmodeApiUp,
    manifestFound: manifest.exists,
  };

  return {
    ok: true,
    updatedAt: new Date().toISOString(),
    summary,
    bridge: {
      url: bridgeUrl,
      ok: bridgeUp,
      error: bridgeUp ? '' : bridgeRes.error,
      driver: bridgeData?.driver || '',
      pool: bridgeData?.pool || null,
      virtualScreen: bridgeData?.virtual_screen || null,
      busy: !!(bridgeData?.busy),
      activeTaskId: bridgeData?.active_task_id || null,
      queuedOrRunning: bridgeData?.queued_or_running ?? 0,
      maxQueued: bridgeData?.max_queued ?? 4,
      threadsCount: bridgeData?.threads_count ?? null,
      quota: s1Quota,
    },
    aliasmode: {
      dbFound: aliasStore.exists,
      dbError: aliasStore.error,
      apiUp: aliasmodeApiUp,
      profilesCount: aliasStore.profiles.length,
    },
    manifest: {
      found: manifest.exists,
      path: manifest.path,
      error: manifest.error,
    },
    accounts,
  };
}
