// 抖音多账号模型、身份核对（防发错号）、跨号防重视频指纹与串行调度锁
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const UID_RE = /^[1-9]\d{0,24}$/;
const PORT_BASE = 21000; // 来源：避开常用低端口与默认 9333，并留出独立高位端口段
const PORT_SPAN = 28000; // 来源：21000..48999 落在安全非特权端口区间内
const FINGERPRINT_CHUNK_BYTES = 65536; // 来源：64KB 头尾采样兼顾大视频计算速度与唯一性
const MAX_NAME_LEN = 40; // 沿用 targets.mjs 账号名称长度上限
const MAX_NICK_LEN = 60; // 抖音创作者昵称校验长度上限（来源：抖音昵称规则留余量）
const MAX_NOTE_LEN = 200; // 账号定位/备注长度上限（来源：本机账号表备注实用上限）
const DEFAULT_LOCK_TTL_MS = 30 * 60000; // 串行锁最长占用 30 分钟，防止异常中断死锁

const homePath = p => path.resolve(String(p).replace(/^~(?=\/|$)/, os.homedir()));

export const isDouyinTarget = (id) => id === 'douyin' || String(id || '').startsWith('douyin@');
export const douyinAccountIdOf = (targetId) => targetId === 'douyin' ? 'default' : (String(targetId || '').startsWith('douyin@') ? String(targetId).slice(7) : null);
export const douyinTargetId = (accountId) => accountId === 'default' ? 'douyin' : `douyin@${accountId}`;

function deterministicPort(accountId, taken) {
  let salt = 0;
  for (let i = 0; i < 64; i++) {
    const key = salt === 0 ? `douyin:${accountId}` : `douyin:${accountId}#${salt}`;
    const port = PORT_BASE + (createHash('sha256').update(key).digest().readUInt16BE() % PORT_SPAN);
    if (!taken.has(port)) return port;
    salt++;
  }
  throw new Error(`无法为抖音账号 ${accountId} 分配独立调试端口`);
}

function collectReservedResources(cfg) {
  const ports = new Set([cfg.chromePort || 9333]);
  const defaultProfile = homePath(cfg.chromeProfile || '~/publish-hub/chrome-profile');
  const profiles = new Set([defaultProfile]);
  for (const [list, suffix] of [[cfg.bilibiliAccounts || [], 'accounts'], [cfg.xhsAccounts || [], 'xhs']]) {
    for (const a of list) {
      if (!a || !a.id || a.id === 'default') continue;
      const key = suffix === 'xhs' ? `xhs:${a.id}` : String(a.id);
      const base = suffix === 'xhs' ? PORT_BASE : 20000;
      const span = suffix === 'xhs' ? PORT_SPAN : 30000;
      const p = a.chromePort ?? (base + createHash('sha256').update(key).digest().readUInt16BE() % span);
      const dir = homePath(a.chromeProfile || `${defaultProfile}-${suffix}/${a.id}`);
      ports.add(p);
      profiles.add(dir);
    }
  }
  return { ports, profiles, defaultPort: cfg.chromePort || 9333, defaultProfile };
}

export function douyinAccountsOf(cfg = {}) {
  const list = cfg.douyinAccounts;
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list)) throw new Error('抖音账号列表无效');
  if (!list.length) return [];

  const { ports: reservedPorts, profiles: reservedProfiles, defaultPort, defaultProfile } = collectReservedResources(cfg);
  const ids = new Set(), uids = new Set();
  const usedPorts = new Set(reservedPorts), usedProfiles = new Set(reservedProfiles);

  const sorted = [...list].sort((a, b) => (a?.id === 'default' ? -1 : b?.id === 'default' ? 1 : 0));
  return sorted.map(a => {
    if (!a || typeof a.id !== 'string' || !ID_RE.test(a.id) || ids.has(a.id)) {
      throw new Error('抖音账号标识无效或重复（只允许小写字母、数字、连字符和下划线）');
    }
    ids.add(a.id);
    if (typeof a.name !== 'string' || !a.name.trim() || a.name.trim().length > MAX_NAME_LEN) {
      throw new Error('抖音账号名称应为 1–40 个字符');
    }
    if ((a.enabled !== undefined && typeof a.enabled !== 'boolean') || (a.removed !== undefined && typeof a.removed !== 'boolean')) {
      throw new Error('抖音账号启用状态无效');
    }
    const nickname = typeof a.nickname === 'string' ? a.nickname.trim() : '';
    if (nickname.length > MAX_NICK_LEN) throw new Error('抖音期望昵称过长');
    const note = typeof a.note === 'string' ? a.note.trim() : '';
    if (note.length > MAX_NOTE_LEN) throw new Error('抖音账号备注过长');
    const uid = a.uid == null ? '' : String(a.uid).trim();
    if (uid && (!UID_RE.test(uid) || uids.has(uid))) throw new Error('抖音账号 UID 无效或重复');
    if (uid) uids.add(uid);

    const isDefault = a.id === 'default';
    const chromePort = isDefault ? defaultPort : (a.chromePort ?? deterministicPort(a.id, usedPorts));
    const chromeProfile = isDefault ? defaultProfile : homePath(a.chromeProfile || `${defaultProfile}-douyin/${a.id}`);
    if (!Number.isInteger(chromePort) || chromePort < 1024 || chromePort > 65535) {
      throw new Error('抖音账号调试端口无效');
    }
    if (!isDefault) {
      if (usedPorts.has(chromePort)) throw new Error('抖音账号调试端口与其他账号冲突');
      if (usedProfiles.has(chromeProfile)) throw new Error('抖音账号不能共用浏览器资料目录');
      usedPorts.add(chromePort);
      usedProfiles.add(chromeProfile);
    }
    const ccbagAccount = typeof a.ccbagAccount === 'string' ? a.ccbagAccount.trim() : '';
    return {
      ...a,
      id: a.id,
      name: a.name.trim(),
      nickname,
      uid,
      note,
      ccbagAccount,
      enabled: a.enabled !== false && !a.removed,
      removed: !!a.removed,
      chromePort,
      chromeProfile,
    };
  });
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
    chromePort: a.chromePort,
    chromeProfile: a.chromeProfile,
    isLegacy: false,
  }));
}

export function resolveDouyinTarget(cfg, spec) {
  const list = douyinTargets(cfg);
  if (!list.length) throw new Error('抖音平台已停用或没有启用的抖音账号');
  if (!spec) return list[0];
  const s = String(spec).trim();
  const hit = list.find(t => t.id === s || t.accountId === s || t.shortName === s || t.name === s || t.ccbagAccount === s);
  if (!hit) throw new Error(`找不到已启用的抖音账号：${s}（现有：${list.map(t => `${t.id}(${t.shortName || t.name})`).join('、')}）`);
  return hit;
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
