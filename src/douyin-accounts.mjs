// 抖音多账号模型、身份核对（防发错号）、跨号防重视频指纹与串行调度锁
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ID_RE,
  MAX_NAME_LEN,
  MAX_NICK_LEN,
  MAX_NOTE_LEN,
  homePath,
  normalizeSocialAccounts,
  resolveSocialTarget,
} from './account-common.mjs';

const FINGERPRINT_CHUNK_BYTES = 65536; // 来源：64KB 头尾采样兼顾大视频计算速度与唯一性
const DEFAULT_LOCK_TTL_MS = 30 * 60000; // 串行锁最长占用 30 分钟，防止异常中断死锁
export const DEFAULT_DOUYIN_DAILY_CAP = 2; // 来源：用户 2026-11-30 要求保护毛小宅账号，方案 4.3 节建议起步 dailyCap 为 2 条/号/天
export const DEFAULT_DOUYIN_QUIET_HOURS = '00:00-07:00'; // 来源：方案 4.3 节与 humanized-social-publisher safety 默认静默时段 00:00–07:00
const BEIJING_TZ_OFFSET_HOURS = 8; // 来源：麦田 publish.mjs 与 hub.mjs 统一使用北京时间 +08:00
const MINUTES_PER_DAY = 1440; // 来源：24 小时 × 60 分钟
const MANAGE_API_PAGE_SIZE = 20; // 来源：异常复核仅需核对最近作品，20 条足够覆盖当前期
const MANAGE_BODY_HINT_LEN = 16; // 来源：沿用 humanized-social-publisher _find_verified_post_on_manage 正文前缀比对 16 字

const QUIET_HOURS_RE = /^([01]\d|2[0-3]):([0-5]\d)\s*[-–~]\s*([01]\d|2[0-3]):([0-5]\d)$/;

export function normalizeDouyinDailyCap(raw, fallback = DEFAULT_DOUYIN_DAILY_CAP) {
  if (raw === undefined) return fallback;
  if (raw === null || raw === false || raw === '') return null;
  const n = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isInteger(n) || n < 0) throw new Error('抖音账号每日上限 dailyCap 必须为非负整数');
  return n;
}

export function parseQuietHours(spec) {
  if (spec === undefined) spec = DEFAULT_DOUYIN_QUIET_HOURS;
  if (spec === null || spec === false) return null;
  if (typeof spec === 'object' && !Array.isArray(spec)) {
    const s = Number(spec.start), e = Number(spec.end);
    if (!Number.isInteger(s) || !Number.isInteger(e) || s < 0 || s > 23 || e < 0 || e > 23) {
      throw new Error('抖音静默时段 quietHours 对象格式无效');
    }
    return { startMin: s * 60, endMin: e * 60, label: `${String(s).padStart(2, '0')}:00-${String(e).padStart(2, '0')}:00` };
  }
  const s = String(spec).trim();
  if (!s || /^(none|off|false|关闭|无)$/i.test(s)) return null;
  const m = s.match(QUIET_HOURS_RE);
  if (!m) throw new Error(`抖音静默时段 quietHours 格式无效（应为 HH:MM-HH:MM，如 00:00-07:00）：${s}`);
  const startMin = Number(m[1]) * 60 + Number(m[2]);
  const endMin = Number(m[3]) * 60 + Number(m[4]);
  return {
    startMin,
    endMin,
    label: `${m[1]}:${m[2]}-${m[3]}:${m[4]}`,
  };
}

export function normalizeDouyinQuietHours(raw, fallback = DEFAULT_DOUYIN_QUIET_HOURS) {
  if (raw === undefined) return fallback;
  const parsed = parseQuietHours(raw);
  return parsed ? parsed.label : '';
}

export const isDouyinTarget = (id) => id === 'douyin' || String(id || '').startsWith('douyin@');
export const douyinAccountIdOf = (targetId) => targetId === 'douyin' ? 'default' : (String(targetId || '').startsWith('douyin@') ? String(targetId).slice(7) : null);
export const douyinTargetId = (accountId) => accountId === 'default' ? 'douyin' : `douyin@${accountId}`;

export function douyinAccountsOf(cfg = {}) {
  const defaultCap = normalizeDouyinDailyCap(cfg.douyinDailyCap, DEFAULT_DOUYIN_DAILY_CAP);
  const defaultQuiet = normalizeDouyinQuietHours(cfg.douyinQuietHours, DEFAULT_DOUYIN_QUIET_HOURS);
  return normalizeSocialAccounts(cfg, cfg.douyinAccounts, {
    platform: 'douyin',
    label: '抖音',
    suffix: 'douyin',
    hasUid: true,
    hasCcbag: true,
  }).map(a => ({
    ...a,
    dailyCap: normalizeDouyinDailyCap(a.dailyCap, defaultCap),
    quietHours: normalizeDouyinQuietHours(a.quietHours, defaultQuiet),
  }));
}

export function groupDisabledTargetIds(cfg = {}) {
  const out = new Set();
  for (const g of Array.isArray(cfg.groups) ? cfg.groups : []) {
    if (!g || g.removed || g.enabled === false) continue;
    const offPlats = Array.isArray(g.disabledPlatforms) ? g.disabledPlatforms : [];
    if (!offPlats.length || !g.accounts || typeof g.accounts !== 'object') continue;
    for (const plat of offPlats) {
      const ref = g.accounts[plat];
      if (ref == null) continue;
      const s = String(ref).trim();
      if (!s) continue;
      if (!['douyin', 'xhs', 'bilibili'].includes(plat)) {
        out.add(plat);
        continue;
      }
      if (s === plat || s === 'default') out.add(plat);
      else if (s.startsWith(`${plat}@`)) out.add(s === `${plat}@default` ? plat : s);
      else out.add(`${plat}@${s}`);
    }
  }
  return out;
}

export function douyinTargets(cfg = {}) {
  if ((cfg.disabled || []).includes('douyin') || (cfg.disabledPlatforms || []).includes('douyin')) return [];
  if (Array.isArray(cfg.enabledPlatforms) && !cfg.enabledPlatforms.includes('douyin')) return [];
  const groupOff = groupDisabledTargetIds(cfg);
  const accounts = douyinAccountsOf(cfg);
  const defaultPort = cfg.chromePort || 9333;
  const defaultProfile = homePath(cfg.chromeProfile || '~/publish-hub/chrome-profile');
  const defaultCap = normalizeDouyinDailyCap(cfg.douyinDailyCap, DEFAULT_DOUYIN_DAILY_CAP);
  const defaultQuiet = normalizeDouyinQuietHours(cfg.douyinQuietHours, DEFAULT_DOUYIN_QUIET_HOURS);
  if (!accounts.length) {
    return groupOff.has('douyin') ? [] : [{
      id: 'douyin',
      platform: 'douyin',
      accountId: 'default',
      name: '抖音',
      nickname: '',
      uid: '',
      note: '',
      ccbagAccount: '',
      dailyCap: defaultCap,
      quietHours: defaultQuiet,
      chromePort: defaultPort,
      chromeProfile: defaultProfile,
      isLegacy: true,
    }];
  }
  return accounts.filter(a => a.enabled && !groupOff.has(douyinTargetId(a.id))).map(a => ({
    id: douyinTargetId(a.id),
    platform: 'douyin',
    accountId: a.id,
    name: a.id === 'default' && a.name === '默认账号' ? '抖音' : `抖音 · ${a.name}`,
    shortName: a.name,
    nickname: a.nickname,
    uid: a.uid,
    note: a.note,
    ccbagAccount: a.ccbagAccount,
    dailyCap: a.dailyCap,
    quietHours: a.quietHours,
    chromePort: a.chromePort,
    chromeProfile: a.chromeProfile,
    isLegacy: false,
  }));
}

export function resolveDouyinTarget(cfg, spec) {
  return resolveSocialTarget(douyinTargets(cfg), spec, {
    emptyError: '抖音平台已停用或没有启用的抖音账号',
    notFoundLabel: '抖音账号',
    matchCcbag: true,
  });
}

const BASE_NAMES = {
  bilibili: 'B站', xhs: '小红书', douyin: '抖音', channels: '视频号',
  youtube: 'YouTube', x: 'X', instagram: 'Instagram', threads: 'Threads', wechat: '公众号', zsz: '知识站',
};

export function targetDisplayName(id, cfg = {}) {
  if (!id) return '';
  if (BASE_NAMES[id]) {
    if (id === 'zsz' && cfg?.site?.name) return cfg.site.name;
    if (id === 'douyin') {
      const def = (cfg?.douyinAccounts || []).find(a => a?.id === 'default' && !a.removed);
      if (def?.name && def.name !== '默认账号') return `抖音 · ${def.name}`;
    }
    if (id === 'xhs') {
      const def = (cfg?.xhsAccounts || []).find(a => a?.id === 'default' && !a.removed);
      if (def?.name && def.name !== '默认账号') return `小红书 · ${def.name}`;
    }
    if (id === 'bilibili') {
      const def = (cfg?.bilibiliAccounts || []).find(a => a?.id === 'default' && !a.removed);
      if (def?.name && def.name !== '默认账号') return `B站 · ${def.name}`;
    }
    return BASE_NAMES[id];
  }
  if (String(id).startsWith('douyin@')) {
    const accId = id.slice(7);
    const acc = (cfg?.douyinAccounts || []).find(a => a?.id === accId);
    return acc?.name ? `抖音 · ${acc.name}` : `抖音 · ${accId}`;
  }
  if (String(id).startsWith('xhs@')) {
    const accId = id.slice(4);
    const acc = (cfg?.xhsAccounts || []).find(a => a?.id === accId);
    return acc?.name ? `小红书 · ${acc.name}` : `小红书 · ${accId}`;
  }
  if (String(id).startsWith('bilibili@')) {
    const accId = id.slice(9);
    const acc = (cfg?.bilibiliAccounts || []).find(a => a?.id === accId);
    return acc?.name ? `B站 · ${acc.name}` : `B站 · ${accId}`;
  }
  return id;
}

// 常见中文名到稳定 ASCII 账号 ID 的映射，便于从 CCBagB 导入时生成易读标识
const KNOWN_SLUGS = { '借光': 'jieguang', '主号': 'main', '副号': 'second' };

export function slugifyAccountName(name, existingIds = new Set()) {
  const trimmed = String(name || '').trim();
  let base = KNOWN_SLUGS[trimmed];
  if (!base) {
    const hao = trimmed.match(/^号(\d+)$/);
    if (hao) base = `hao${hao[1]}`;
  }
  if (!base) {
    const ascii = trimmed.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    base = ascii && ID_RE.test(ascii) ? ascii.slice(0, 32) : `dy-${createHash('sha256').update(trimmed).digest('hex').slice(0, 8)}`;
  }
  if (!ID_RE.test(base)) base = `dy-${createHash('sha256').update(trimmed).digest('hex').slice(0, 8)}`;
  let id = base, n = 2;
  while (existingIds.has(id)) id = `${base.slice(0, 40)}-${n++}`;
  return id;
}

// 只读导入本机 ~/.claude/ccbag-browser/accounts.json 里的抖音号清单，不改 CCBagB 文件
export function planCcbagImport(cfg, ccbagPath = '~/.claude/ccbag-browser/accounts.json') {
  const file = homePath(ccbagPath);
  if (!fs.existsSync(file)) throw new Error(`找不到 CCBagB 账号表：${file}`);
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const entries = Object.entries(raw.accounts || {});
  if (!entries.length) throw new Error('CCBagB 账号表里没有账号');

  const existing = Array.isArray(cfg.douyinAccounts) ? cfg.douyinAccounts.map(a => ({ ...a })) : [];
  const existingIds = new Set(existing.map(a => a.id));
  const added = [], updated = [];

  for (const [ccName, info] of entries) {
    const note = String(info?.note || '').trim().slice(0, MAX_NOTE_LEN);
    const isPlaceholder = /占位/.test(note) || /^号\d+$/.test(ccName);
    const found = existing.find(a => a.ccbagAccount === ccName || a.name === ccName);
    if (found) {
      let changed = false;
      if (!found.ccbagAccount) { found.ccbagAccount = ccName; changed = true; }
      if (!found.note && note) { found.note = note; changed = true; }
      if (found.removed) { delete found.removed; found.enabled = true; changed = true; }
      if (changed) updated.push(found.id);
      continue;
    }
    const id = slugifyAccountName(ccName, existingIds);
    existingIds.add(id);
    const row = {
      id,
      name: ccName.slice(0, MAX_NAME_LEN),
      nickname: isPlaceholder ? '' : ccName.slice(0, MAX_NICK_LEN),
      uid: '',
      note,
      ccbagAccount: ccName,
      enabled: true,
    };
    existing.push(row);
    added.push(id);
  }

  // 验证生成后的配置合法无冲突
  douyinAccountsOf({ ...cfg, douyinAccounts: existing });
  return { douyinAccounts: existing, added, updated, source: file };
}

// ---------- SQLite 表与多号防风控守卫 ----------

export function initDouyinTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS douyin_identities (
      target_id TEXT PRIMARY KEY,
      uid TEXT,
      sec_uid TEXT,
      nickname TEXT,
      unique_id TEXT,
      verified_at TEXT
    );
    CREATE TABLE IF NOT EXISTS douyin_video_fingerprints (
      hash TEXT NOT NULL,
      target_id TEXT NOT NULL,
      episode_id TEXT,
      video_path TEXT,
      created_at TEXT,
      PRIMARY KEY (hash, target_id)
    );
    CREATE INDEX IF NOT EXISTS idx_douyin_fp_hash ON douyin_video_fingerprints(hash);
    CREATE TABLE IF NOT EXISTS douyin_publish_lock (
      id INTEGER PRIMARY KEY CHECK(id=1),
      owner TEXT,
      target_id TEXT,
      until INTEGER
    );
    CREATE TABLE IF NOT EXISTS douyin_daily_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      target_id TEXT NOT NULL,
      episode_id TEXT NOT NULL DEFAULT '',
      day TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_douyin_daily_runs_target_day ON douyin_daily_runs(target_id, day);
  `);
}

export function getDouyinIdentity(db, targetId) {
  return db.prepare('SELECT * FROM douyin_identities WHERE target_id=?').get(targetId) || null;
}

export function listDouyinIdentities(db) {
  return db.prepare('SELECT * FROM douyin_identities').all();
}

export function computeVideoFingerprint(filePath) {
  const st = fs.statSync(filePath);
  const hash = createHash('sha256');
  hash.update(`size:${st.size}:`);
  const fd = fs.openSync(filePath, 'r');
  try {
    if (st.size <= FINGERPRINT_CHUNK_BYTES * 2) {
      const buf = Buffer.alloc(st.size);
      if (st.size > 0) fs.readSync(fd, buf, 0, st.size, 0);
      hash.update(buf);
    } else {
      const head = Buffer.alloc(FINGERPRINT_CHUNK_BYTES);
      const tail = Buffer.alloc(FINGERPRINT_CHUNK_BYTES);
      fs.readSync(fd, head, 0, FINGERPRINT_CHUNK_BYTES, 0);
      fs.readSync(fd, tail, 0, FINGERPRINT_CHUNK_BYTES, st.size - FINGERPRINT_CHUNK_BYTES);
      hash.update(head);
      hash.update(tail);
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

export function checkDuplicateVideo(db, hash, targetId) {
  return db.prepare('SELECT * FROM douyin_video_fingerprints WHERE hash=? AND target_id<>? LIMIT 1').get(hash, targetId) || null;
}

export function recordVideoFingerprint(db, hash, targetId, episodeId, videoPath) {
  db.prepare(`INSERT INTO douyin_video_fingerprints (hash, target_id, episode_id, video_path, created_at) VALUES (?,?,?,?,?)
    ON CONFLICT(hash, target_id) DO UPDATE SET episode_id=excluded.episode_id, video_path=excluded.video_path, created_at=excluded.created_at`)
    .run(hash, targetId, episodeId || '', videoPath || '', new Date().toISOString());
}

export function acquireDouyinLock(db, targetId, ttlMs = DEFAULT_LOCK_TTL_MS) {
  const owner = randomUUID(), now = Date.now(), until = now + ttlMs;
  db.exec('BEGIN IMMEDIATE');
  try {
    const cur = db.prepare('SELECT owner, target_id, until FROM douyin_publish_lock WHERE id=1').get();
    if (cur && cur.until > now) {
      throw new Error(`另一个抖音账号正在发布中（${cur.target_id}），为防风控必须串行发片，请等它完成`);
    }
    db.prepare('INSERT INTO douyin_publish_lock (id, owner, target_id, until) VALUES (1,?,?,?) ON CONFLICT(id) DO UPDATE SET owner=excluded.owner, target_id=excluded.target_id, until=excluded.until')
      .run(owner, targetId, until);
    db.exec('COMMIT');
    return owner;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

export function releaseDouyinLock(db, owner) {
  if (!owner) return;
  db.prepare('DELETE FROM douyin_publish_lock WHERE id=1 AND owner=?').run(owner);
}

export function checkDouyinCooldown(db, targetId, minGapMinutes = 0, now = Date.now()) {
  const gap = Number(minGapMinutes) || 0;
  if (gap <= 0) return { ok: true, waitMs: 0 };
  const lastAt = Number((db.prepare("SELECT value FROM meta WHERE key='douyin:lastRunAt'").get() || {}).value || 0);
  const lastTarget = (db.prepare("SELECT value FROM meta WHERE key='douyin:lastTarget'").get() || {}).value || '';
  if (!lastAt || !lastTarget || lastTarget === targetId) return { ok: true, waitMs: 0 };
  const elapsed = now - lastAt;
  const need = gap * 60000;
  if (elapsed < need) {
    return { ok: false, waitMs: need - elapsed, lastTarget, lastAt };
  }
  return { ok: true, waitMs: 0 };
}

export function recordDouyinRun(db, targetId, now = Date.now()) {
  const up = db.prepare('INSERT INTO meta (key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
  up.run('douyin:lastRunAt', String(now));
  up.run('douyin:lastTarget', String(targetId));
}

export function localDayKey(nowMs = Date.now(), tzOffsetHours = BEIJING_TZ_OFFSET_HOURS) {
  return new Date(nowMs + tzOffsetHours * 3600000).toISOString().slice(0, 10);
}

export function countDouyinDailyRuns(db, targetId, day = localDayKey()) {
  const row = db.prepare('SELECT COUNT(*) AS c FROM douyin_daily_runs WHERE target_id=? AND day=?').get(targetId, day);
  return Number(row?.c || 0);
}

export function recordDouyinDailyRun(db, targetId, episodeId = '', nowMs = Date.now(), tzOffsetHours = BEIJING_TZ_OFFSET_HOURS) {
  const day = localDayKey(nowMs, tzOffsetHours);
  const ep = String(episodeId || '');
  if (ep) {
    const existing = db.prepare('SELECT id FROM douyin_daily_runs WHERE target_id=? AND episode_id=? AND day=? LIMIT 1').get(targetId, ep, day);
    if (existing) return existing.id;
  }
  const r = db.prepare('INSERT INTO douyin_daily_runs (target_id, episode_id, day, created_at) VALUES (?,?,?,?)')
    .run(targetId, ep, day, new Date(nowMs).toISOString());
  return Number(r.lastInsertRowid);
}

export function checkDouyinDailyCap(db, target, nowMs = Date.now(), tzOffsetHours = BEIJING_TZ_OFFSET_HOURS) {
  const cap = target?.dailyCap === undefined ? DEFAULT_DOUYIN_DAILY_CAP : target.dailyCap;
  const day = localDayKey(nowMs, tzOffsetHours);
  const count = countDouyinDailyRuns(db, target?.id || 'douyin', day);
  if (cap === null || cap === false) return { ok: true, count, cap: null, day };
  const limit = Number(cap);
  if (!Number.isFinite(limit)) return { ok: true, count, cap: null, day };
  if (count >= limit) {
    return {
      ok: false,
      count,
      cap: limit,
      day,
      reason: `今日（${day}）${target?.name || target?.id} 已达每日发帖上限 ${limit} 条（已跑 ${count} 条），为保护账号已拦截`,
    };
  }
  return { ok: true, count, cap: limit, day };
}

export function checkDouyinQuietHours(target, nowMs = Date.now(), tzOffsetHours = BEIJING_TZ_OFFSET_HOURS) {
  const spec = target?.quietHours === undefined ? DEFAULT_DOUYIN_QUIET_HOURS : target.quietHours;
  const parsed = parseQuietHours(spec);
  if (!parsed) return { ok: true, quietHours: '' };
  const d = new Date(nowMs + tzOffsetHours * 3600000);
  const curMin = d.getUTCHours() * 60 + d.getUTCMinutes();
  const hhmm = `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
  const { startMin, endMin, label } = parsed;
  const inQuiet = startMin === endMin
    ? false
    : startMin < endMin
      ? (curMin >= startMin && curMin < endMin)
      : (curMin >= startMin || curMin < endMin);
  if (inQuiet) {
    return {
      ok: false,
      quietHours: label,
      currentTime: hhmm,
      reason: `当前时间（${hhmm}）处于账号静默时段 ${label}，为保护账号不触发抖音发布操作`,
    };
  }
  return { ok: true, quietHours: label, currentTime: hhmm };
}

const normDraftText = (s) => String(s || '').replace(/\s+/g, '').trim();
const DOUYIN_TITLE_MAX = 30; // 来源：validate.mjs 与抖音创作者后台标题上限 30 字

// 草稿续跑前校验页面标题与当前任务一致，防串稿（借鉴 humanized-social-publisher _resume_matching_draft）
export function verifyDouyinDraftTitle({ actualTitle = '', actualBody = '', expectedTitle = '', expectedBody = '', hasDraftPrompt = false } = {}) {
  const gotTitle = String(actualTitle || '').trim();
  const expTitleFull = String(expectedTitle || '').trim();
  const expTitleClipped = [...expTitleFull].slice(0, DOUYIN_TITLE_MAX).join('').trim();
  const gotBodyNorm = normDraftText(actualBody);
  const expBodyNorm = normDraftText(expectedBody);
  const bodyHint = expBodyNorm.slice(0, MANAGE_BODY_HINT_LEN);

  if (gotTitle) {
    const matchTitle = normDraftText(gotTitle) === normDraftText(expTitleFull)
      || (expTitleClipped && normDraftText(gotTitle) === normDraftText(expTitleClipped));
    if (!matchTitle) {
      return {
        ok: false,
        reason: `检测到抖音页面草稿标题「${gotTitle}」与当前任务「${expTitleFull || '(无标题)'}」不一致，为防串稿已中止，请先在网页清理草稿后再试`,
      };
    }
  } else if (hasDraftPrompt && expTitleFull) {
    return {
      ok: false,
      reason: `检测到抖音存在未发布草稿但未读到页面标题，无法核对是否与当前任务「${expTitleFull}」一致，已中止防止串稿`,
    };
  }

  if (gotBodyNorm && bodyHint && !gotBodyNorm.includes(bodyHint)) {
    return {
      ok: false,
      reason: '检测到抖音页面已有正文草稿与当前任务正文不一致，为防串稿已中止，请先清理草稿后再试',
    };
  }
  return { ok: true };
}

// 从作品管理接口数据或页面文本匹配当前视频是否已发出/进审核/已定时，防止超时后盲目重传
export function findMatchingDouyinWork(items = [], { title = '', body = '' } = {}) {
  const cleanTitle = normDraftText(title);
  const clippedTitle = normDraftText([...String(title || '').trim()].slice(0, DOUYIN_TITLE_MAX).join(''));
  const bodyHint = normDraftText(body).slice(0, MANAGE_BODY_HINT_LEN);
  if (!cleanTitle && !bodyHint) return null;

  for (const item of items || []) {
    if (!item || item.status?.is_delete) continue;
    const itemTitle = normDraftText(item.item_title || '');
    const itemDesc = normDraftText(item.desc || '');
    const titleMatched = cleanTitle && (
      (itemTitle && (itemTitle === cleanTitle || itemTitle === clippedTitle || itemTitle.includes(clippedTitle)))
      || (itemDesc && (itemDesc.startsWith(cleanTitle) || itemDesc.startsWith(clippedTitle)))
    );
    const bodyMatched = bodyHint && itemDesc.includes(bodyHint);
    if (!titleMatched && !bodyMatched) continue;
    const awemeId = item.aweme_id ? String(item.aweme_id) : '';
    const status = item.status?.in_reviewing
      ? '审核中'
      : item.status?.is_private
        ? '仅自己可见'
        : '已发布';
    return {
      found: true,
      awemeId,
      status,
      url: awemeId ? `https://www.douyin.com/video/${awemeId}` : '',
      title: String(item.item_title || item.desc || '').trim(),
    };
  }
  return null;
}

export function assessDouyinManageText(text = '', { title = '', body = '' } = {}) {
  const s = String(text || '');
  if (!s.trim()) return { checked: false, reason: '作品管理页内容为空' };
  if (/扫码登录|登录后查看|请先登录/.test(s)) return { checked: false, reason: '抖音未登录或登录已过期' };
  if (/为保护账号安全|页面暂时无法打开|拖动滑块/.test(s)) return { checked: false, reason: '作品管理页触发安全验证' };
  const cleanTitle = String(title || '').trim();
  const clippedTitle = [...cleanTitle].slice(0, DOUYIN_TITLE_MAX).join('').trim();
  const needle = clippedTitle || cleanTitle;
  const idx = needle ? s.indexOf(needle) : -1;
  if (idx >= 0) {
    const ctx = s.slice(idx, idx + 600);
    const stateMatch = ctx.match(/已发布|审核中|定时发布中/);
    if (stateMatch) {
      return { checked: true, found: true, status: stateMatch[0], title: needle, url: '', context: ctx.slice(0, 200) };
    }
    const hint = normDraftText(body).slice(0, MANAGE_BODY_HINT_LEN);
    if (!hint || normDraftText(ctx).includes(hint)) {
      return { checked: true, found: true, status: '状态待确认', title: needle, url: '', context: ctx.slice(0, 200) };
    }
  }
  if (/作品管理|暂无作品|共\s*\d+\s*(?:条|个)/.test(s)) {
    return { checked: true, found: false };
  }
  return { checked: false, reason: '未确认是否到达抖音作品管理页' };
}

// 异常/超时后只读核对抖音作品管理页确认是否已经发出，绝不盲目重复上传
export async function checkDouyinManageForExisting(drv, { title = '', body = '' } = {}) {
  return drv.withTab('https://creator.douyin.com/creator-micro/content/manage', async (tabId) => {
    const apiRes = await drv.evaluate(tabId, `(async () => {
      try {
        const r = await fetch('/janus/douyin/creator/pc/work_list?status=0&count=${MANAGE_API_PAGE_SIZE}&max_cursor=0&scene=star_atlas&device_platform=android&aid=1128', { credentials: 'include', signal: AbortSignal.timeout(15000) });
        const data = await r.json().catch(() => null);
        return { ok: r.ok, status: r.status, body: data, text: (document.body && document.body.innerText) || '' };
      } catch (e) {
        return { ok: false, error: e.message || '请求失败', text: (document.body && document.body.innerText) || '' };
      }
    })()`, 20000);

    if (apiRes?.body?.status_code === 0 && Array.isArray(apiRes.body.aweme_list)) {
      const hit = findMatchingDouyinWork(apiRes.body.aweme_list, { title, body });
      if (hit) return { checked: true, ...hit };
      return { checked: true, found: false };
    }
    if (apiRes?.body?.status_code === 8 || apiRes?.body?.status_code === 401) {
      return { checked: false, reason: '抖音未登录或登录已过期' };
    }
    return assessDouyinManageText(apiRes?.text || '', { title, body });
  }, { wait: 4000 });
}

// 校验抖音页面当前登录账号身份（防发错号 / 防串号采集）
export async function verifyDouyinAccountIdentity(db, target, readIdentityFn) {
  const info = await readIdentityFn();
  if (!info || !info.loggedIn) {
    throw new Error(info?.reason || `抖音账号「${target.name || target.id}」未登录，请先运行 hub douyin login ${target.accountId || ''}`);
  }
  const actualNick = String(info.nickname || '').trim();
  const actualUid = String(info.uid || '').trim();
  const actualSecUid = String(info.secUid || '').trim();
  const actualUniqueId = String(info.uniqueId || '').trim();

  if (target.nickname && actualNick && actualNick.toLowerCase() !== target.nickname.trim().toLowerCase()) {
    throw new Error(`抖音账号昵称不匹配：期望「${target.nickname}」，页面实际登录「${actualNick}」，已中止防止发错号`);
  }
  if (target.nickname && !actualNick) {
    throw new Error(`未读到抖音页面昵称，无法核对期望账号「${target.nickname}」，已中止防止发错号`);
  }
  if (target.uid && actualUid && target.uid !== actualUid) {
    throw new Error(`抖音账号 UID 不匹配：配置 ${target.uid}，实际 ${actualUid}（${actualNick || '未知昵称'}），已中止`);
  }

  if (actualUid) {
    const saved = getDouyinIdentity(db, target.id);
    if (saved?.uid && saved.uid !== actualUid) {
      throw new Error(`抖音登录账号与历史绑定不一致：历史为「${saved.nickname || saved.uid}」，当前为「${actualNick || actualUid}」，请切回原账号`);
    }
    const conflict = db.prepare('SELECT target_id, nickname FROM douyin_identities WHERE uid=? AND target_id<>?').get(actualUid, target.id);
    if (conflict) {
      throw new Error(`当前登录的抖音号「${actualNick || actualUid}」已绑定到 ${conflict.target_id}，不能重复绑定到 ${target.id}`);
    }
    const trafficConflict = db.prepare('SELECT platform FROM account_traffic_identity WHERE uid=? AND platform<>?').get(actualUid, target.id);
    if (trafficConflict) {
      throw new Error(`当前登录的抖音号「${actualNick || actualUid}」已被流量账号 ${trafficConflict.platform} 使用`);
    }
  }

  const verifiedAt = new Date().toISOString();
  db.prepare(`INSERT INTO douyin_identities (target_id, uid, sec_uid, nickname, unique_id, verified_at) VALUES (?,?,?,?,?,?)
    ON CONFLICT(target_id) DO UPDATE SET uid=COALESCE(NULLIF(excluded.uid,''), douyin_identities.uid),
    sec_uid=COALESCE(NULLIF(excluded.sec_uid,''), douyin_identities.sec_uid),
    nickname=COALESCE(NULLIF(excluded.nickname,''), douyin_identities.nickname),
    unique_id=COALESCE(NULLIF(excluded.unique_id,''), douyin_identities.unique_id),
    verified_at=excluded.verified_at`)
    .run(target.id, actualUid, actualSecUid, actualNick, actualUniqueId, verifiedAt);

  return {
    loggedIn: true,
    uid: actualUid,
    secUid: actualSecUid,
    nickname: actualNick,
    uniqueId: actualUniqueId,
    followerCount: info.followerCount ?? null,
    verifiedAt,
  };
}

export function assessDouyinIdentityPage({ url = '', text = '', api = {}, domNickname = '' } = {}) {
  const u = api.user || {};
  const uid = u.uid != null ? String(u.uid) : '';
  const secUid = u.sec_uid != null ? String(u.sec_uid) : '';
  const nickname = String(u.nickname || '').trim();
  if (nickname || uid || secUid) {
    return {
      loggedIn: true,
      uid,
      secUid,
      nickname,
      uniqueId: String(u.unique_id || u.short_id || '').trim(),
      followerCount: typeof u.follower_count === 'number' ? u.follower_count : null,
    };
  }
  // 8 是 2026-11-29 实测抖音创作者接口在未登录时返回的 status_code。
  const loginPage = /login|passport|signin/i.test(url) || /扫码登录|验证码登录|请先登录/.test(text) || api.statusCode === 8 || /未登录/.test(api.statusMsg || '');
  if (loginPage) return { loggedIn: false, reason: '抖音未登录或登录已过期' };
  const nick = String(domNickname || '').trim();
  if (nick) return { loggedIn: true, uid: '', secUid: '', nickname: nick, uniqueId: '', followerCount: null };
  return { loggedIn: false, reason: '未读到抖音登录信息' };
}

// 从当前抖音创作者后台读取登录态、昵称、UID、粉丝数
export async function readDouyinPageIdentity(drv) {
  return drv.withTab('https://creator.douyin.com/creator-micro/home', async (tabId) => {
    await drv.sleep(3000);
    const facts = await drv.evaluate(tabId, `(async () => {
      const text = (document.body && document.body.innerText) || '';
      const api = {};
      try {
        const res = await fetch('/web/api/media/user/info/', { credentials: 'include' });
        const data = await res.json().catch(() => null);
        const u = data && (data.user || data.data?.user || data.data);
        api.statusCode = data && data.status_code;
        api.statusMsg = data && data.status_msg || '';
        api.user = u && typeof u === 'object' ? u : null;
      } catch {}
      // DOM 兜底读取侧栏或头像旁昵称
      const nickEl = document.querySelector('[class*="name-"][class*="avatar"], [class*="header-right"] [class*="name"], [class*="user-name"], [class*="nickname"]');
      const nick = nickEl ? nickEl.innerText.trim().split('\\n')[0].trim() : '';
      return { url: location.href, text, api, domNickname: nick };
    })()`);
    return assessDouyinIdentityPage(facts);
  }, { wait: 6000 });
}

// 将单批平台列表拆分成「非抖音并发批 + 每个抖音账号各自独立串行批」
export function serializeDouyinBatches(batches, todo) {
  const out = [];
  for (const b of batches) {
    const active = b.filter(id => todo.includes(id));
    if (!active.length) continue;
    const nonDouyin = active.filter(id => !isDouyinTarget(id));
    const douyins = active.filter(id => isDouyinTarget(id));
    if (nonDouyin.length) out.push(nonDouyin);
    for (const dy of douyins) out.push([dy]);
  }
  // 把 todo 里不在 batches 里的遗漏项补在末尾（抖音账号同样逐个串行）
  const scheduled = new Set(out.flat());
  const rest = todo.filter(id => !scheduled.has(id));
  const restNonDouyin = rest.filter(id => !isDouyinTarget(id));
  const restDouyin = rest.filter(id => isDouyinTarget(id));
  if (restNonDouyin.length) out.push(restNonDouyin);
  for (const dy of restDouyin) out.push([dy]);
  return out;
}
