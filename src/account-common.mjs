// 多账号公共底座：端口分配、目录防冲突、账号列表校验与目标解析（供 B站 / 抖音 / 小红书 共用）
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

export const ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
export const UID_RE = /^[1-9]\d{0,24}$/;
export const MAX_NAME_LEN = 40; // 沿用 targets.mjs 账号名称长度上限
export const MAX_NICK_LEN = 60; // 沿用 douyin-accounts.mjs 期望昵称长度上限
export const MAX_NOTE_LEN = 200; // 沿用 douyin-accounts.mjs 备注长度上限
export const PORT_BASE = 21000; // 沿用 douyin-accounts.mjs 安全非特权高位端口段
export const PORT_SPAN = 28000; // 沿用 douyin-accounts.mjs 端口跨度（21000..48999）
export const BILI_PORT_BASE = 20000; // 沿用 targets.mjs B 站独立调试端口起始段
export const BILI_PORT_SPAN = 30000; // 沿用 targets.mjs B 站独立调试端口跨度
const MAX_PORT_SALT = 64; // 来源：沿用 douyin-accounts.mjs deterministicPort 最多探测 64 个盐值

export const homePath = (p) => path.resolve(String(p).replace(/^~(?=\/|$)/, os.homedir()));

/** 为非默认账号计算确定性且不冲突的高位调试端口。 */
export function deterministicPort(keyPrefix, accountId, taken, { base = PORT_BASE, span = PORT_SPAN, label = keyPrefix } = {}) {
  for (let salt = 0; salt < MAX_PORT_SALT; salt++) {
    const key = salt === 0 ? `${keyPrefix}:${accountId}` : `${keyPrefix}:${accountId}#${salt}`;
    const port = base + (createHash('sha256').update(key).digest().readUInt16BE() % span);
    if (!taken.has(port)) return port;
  }
  throw new Error(`无法为${label}账号 ${accountId} 分配独立调试端口`);
}

function rawAccountResource(a, { defaultPort, defaultProfile, suffix, keyPrefix, base, span }) {
  const isDefault = a.id === 'default';
  if (isDefault) return { chromePort: defaultPort, chromeProfile: defaultProfile };
  const key = keyPrefix ? `${keyPrefix}:${a.id}` : String(a.id);
  const chromePort = a.chromePort ?? (base + createHash('sha256').update(key).digest().readUInt16BE() % span);
  const chromeProfile = homePath(a.chromeProfile || `${defaultProfile}-${suffix}/${a.id}`);
  return { chromePort, chromeProfile };
}

/** 收集其他平台账号已占用的调试端口与资料目录，防止多平台浏览器资源撞车。 */
export function collectReservedResources(cfg = {}, { exclude = '', resolveSibling = null } = {}) {
  const defaultPort = cfg.chromePort || 9333;
  const defaultProfile = homePath(cfg.chromeProfile || '~/publish-hub/chrome-profile');
  const ports = new Set([defaultPort]);
  const profiles = new Set([defaultProfile]);

  const specs = [
    { key: 'bilibili', list: cfg.bilibiliAccounts, suffix: 'accounts', keyPrefix: '', base: BILI_PORT_BASE, span: BILI_PORT_SPAN },
    { key: 'douyin', list: cfg.douyinAccounts, suffix: 'douyin', keyPrefix: 'douyin', base: PORT_BASE, span: PORT_SPAN },
    { key: 'xhs', list: cfg.xhsAccounts, suffix: 'xhs', keyPrefix: 'xhs', base: PORT_BASE, span: PORT_SPAN },
  ];

  for (const s of specs) {
    if (s.key === exclude) continue;
    if (resolveSibling?.[s.key]) {
      try {
        for (const a of resolveSibling[s.key](cfg)) {
          if (a.id === 'default') continue;
          ports.add(a.chromePort);
          profiles.add(a.chromeProfile);
        }
        continue;
      } catch {
        // 兄弟平台自身校验交由其入口独立报错，这里仅采集显式声明端口与目录避免撞车
      }
    }
    for (const a of s.list || []) {
      if (!a || !a.id || a.id === 'default') continue;
      if (resolveSibling?.[s.key]) {
        if (a.chromePort) ports.add(a.chromePort);
        if (a.chromeProfile) profiles.add(homePath(a.chromeProfile));
      } else {
        const res = rawAccountResource(a, { defaultPort, defaultProfile, ...s });
        ports.add(res.chromePort);
        profiles.add(res.chromeProfile);
      }
    }
  }
  return { ports, profiles, defaultPort, defaultProfile };
}

/** 校验并规范化抖音/小红书多账号列表（含端口/资料目录唯一性分配）。 */
export function normalizeSocialAccounts(cfg = {}, list, {
  platform,
  label,
  suffix = platform,
  hasUid = false,
  hasCcbag = false,
  resolveSibling = null,
} = {}) {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list)) throw new Error(`${label}账号列表无效`);
  if (!list.length) return [];

  const { ports: reservedPorts, profiles: reservedProfiles, defaultPort, defaultProfile } = collectReservedResources(cfg, {
    exclude: platform,
    resolveSibling,
  });
  const ids = new Set();
  const uids = new Set();
  const usedPorts = new Set(reservedPorts);
  const usedProfiles = new Set(reservedProfiles);

  const sorted = [...list].sort((a, b) => (a?.id === 'default' ? -1 : b?.id === 'default' ? 1 : 0));
  return sorted.map((a) => {
    if (!a || typeof a.id !== 'string' || !ID_RE.test(a.id) || ids.has(a.id)) {
      throw new Error(`${label}账号标识无效或重复（只允许小写字母、数字、连字符和下划线）`);
    }
    ids.add(a.id);
    if (typeof a.name !== 'string' || !a.name.trim() || a.name.trim().length > MAX_NAME_LEN) {
      throw new Error(`${label}账号名称应为 1–40 个字符`);
    }
    if ((a.enabled !== undefined && typeof a.enabled !== 'boolean') || (a.removed !== undefined && typeof a.removed !== 'boolean')) {
      throw new Error(`${label}账号启用状态无效`);
    }
    const nickname = typeof a.nickname === 'string' ? a.nickname.trim() : '';
    if (nickname.length > MAX_NICK_LEN) throw new Error(`${label}期望昵称过长`);
    const note = typeof a.note === 'string' ? a.note.trim() : '';
    if (note.length > MAX_NOTE_LEN) throw new Error(`${label}账号备注过长`);

    let uid = '';
    if (hasUid) {
      uid = a.uid == null ? '' : String(a.uid).trim();
      if (uid && (!UID_RE.test(uid) || uids.has(uid))) throw new Error(`${label}账号 UID 无效或重复`);
      if (uid) uids.add(uid);
    }

    const isDefault = a.id === 'default';
    const chromePort = isDefault
      ? defaultPort
      : (a.chromePort ?? deterministicPort(platform, a.id, usedPorts, { label }));
    const chromeProfile = isDefault
      ? defaultProfile
      : homePath(a.chromeProfile || `${defaultProfile}-${suffix}/${a.id}`);
    if (!Number.isInteger(chromePort) || chromePort < 1024 || chromePort > 65535) {
      throw new Error(`${label}账号调试端口无效`);
    }
    if (!isDefault) {
      if (usedPorts.has(chromePort)) throw new Error(`${label}账号调试端口与其他账号冲突`);
      if (usedProfiles.has(chromeProfile)) throw new Error(`${label}账号不能共用浏览器资料目录`);
      usedPorts.add(chromePort);
      usedProfiles.add(chromeProfile);
    }

    const extra = {};
    if (hasUid) extra.uid = uid;
    if (hasCcbag) extra.ccbagAccount = typeof a.ccbagAccount === 'string' ? a.ccbagAccount.trim() : '';

    return {
      ...a,
      id: a.id,
      name: a.name.trim(),
      nickname,
      note,
      ...extra,
      enabled: a.enabled !== false && !a.removed,
      removed: !!a.removed,
      chromePort,
      chromeProfile,
    };
  });
}

/** 根据 id / accountId / 简称 / 全名 / 可选 ccbagAccount 解析已启用的平台账号目标。 */
export function resolveSocialTarget(list, spec, { emptyError, notFoundLabel, matchCcbag = false } = {}) {
  if (!list.length) throw new Error(emptyError);
  if (!spec) return list[0];
  const s = String(spec).trim();
  const hit = list.find(t => t.id === s || t.accountId === s || t.shortName === s || t.name === s || (matchCcbag && t.ccbagAccount === s));
  if (!hit) {
    throw new Error(`找不到已启用的${notFoundLabel}：${s}（现有：${list.map(t => `${t.id}(${t.shortName || t.name})`).join('、')}）`);
  }
  return hit;
}
