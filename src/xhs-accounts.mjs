// 小红书多账号模型：每个非默认账号拥有独立 Chrome 调试端口与资料目录，与抖音/B站互不冲突
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { douyinAccountsOf, groupDisabledTargetIds } from './douyin-accounts.mjs';

const ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const PORT_BASE = 21000; // 沿用 douyin-accounts.mjs 安全非特权高位端口段
const PORT_SPAN = 28000; // 沿用 douyin-accounts.mjs 端口跨度（21000..48999）
const MAX_NAME_LEN = 40; // 沿用 targets.mjs 账号名称长度上限
const MAX_NICK_LEN = 60; // 沿用 douyin-accounts.mjs 期望昵称长度上限
const MAX_NOTE_LEN = 200; // 沿用 douyin-accounts.mjs 备注长度上限

const homePath = p => path.resolve(String(p).replace(/^~(?=\/|$)/, os.homedir()));

export const isXhsTarget = (id) => id === 'xhs' || String(id || '').startsWith('xhs@');
export const xhsAccountIdOf = (targetId) => targetId === 'xhs' ? 'default' : (String(targetId || '').startsWith('xhs@') ? String(targetId).slice(4) : null);
export const xhsTargetId = (accountId) => accountId === 'default' ? 'xhs' : `xhs@${accountId}`;

function collectReservedResources(cfg) {
  const defaultPort = cfg.chromePort || 9333;
  const defaultProfile = homePath(cfg.chromeProfile || '~/publish-hub/chrome-profile');
  const ports = new Set([defaultPort]);
  const profiles = new Set([defaultProfile]);

  for (const a of cfg.bilibiliAccounts || []) {
    if (!a || !a.id || a.id === 'default') continue;
    const p = a.chromePort ?? (20000 + createHash('sha256').update(String(a.id)).digest().readUInt16BE() % 30000);
    const dir = homePath(a.chromeProfile || `${defaultProfile}-accounts/${a.id}`);
    ports.add(p);
    profiles.add(dir);
  }
  try {
    for (const a of douyinAccountsOf(cfg)) {
      if (a.id === 'default') continue;
      ports.add(a.chromePort);
      profiles.add(a.chromeProfile);
    }
  } catch {
    // 抖音账号校验交由 douyinAccountsOf 独立报错，这里仅采集已声明端口避免撞车
    for (const a of cfg.douyinAccounts || []) {
      if (a?.chromePort) ports.add(a.chromePort);
      if (a?.chromeProfile) profiles.add(homePath(a.chromeProfile));
    }
  }
  return { ports, profiles, defaultPort, defaultProfile };
}

function deterministicPort(accountId, taken) {
  let salt = 0;
  for (let i = 0; i < 64; i++) {
    const key = salt === 0 ? `xhs:${accountId}` : `xhs:${accountId}#${salt}`;
    const port = PORT_BASE + (createHash('sha256').update(key).digest().readUInt16BE() % PORT_SPAN);
    if (!taken.has(port)) return port;
    salt++;
  }
  throw new Error(`无法为小红书账号 ${accountId} 分配独立调试端口`);
}

export function xhsAccountsOf(cfg = {}) {
  const list = cfg.xhsAccounts;
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list)) throw new Error('小红书账号列表无效');
  if (!list.length) return [];

  const { ports: reservedPorts, profiles: reservedProfiles, defaultPort, defaultProfile } = collectReservedResources(cfg);
  const ids = new Set();
  const usedPorts = new Set(reservedPorts), usedProfiles = new Set(reservedProfiles);

  const sorted = [...list].sort((a, b) => (a?.id === 'default' ? -1 : b?.id === 'default' ? 1 : 0));
  return sorted.map(a => {
    if (!a || typeof a.id !== 'string' || !ID_RE.test(a.id) || ids.has(a.id)) {
      throw new Error('小红书账号标识无效或重复（只允许小写字母、数字、连字符和下划线）');
    }
    ids.add(a.id);
    if (typeof a.name !== 'string' || !a.name.trim() || a.name.trim().length > MAX_NAME_LEN) {
      throw new Error('小红书账号名称应为 1–40 个字符');
    }
    if ((a.enabled !== undefined && typeof a.enabled !== 'boolean') || (a.removed !== undefined && typeof a.removed !== 'boolean')) {
      throw new Error('小红书账号启用状态无效');
    }
    const nickname = typeof a.nickname === 'string' ? a.nickname.trim() : '';
    if (nickname.length > MAX_NICK_LEN) throw new Error('小红书期望昵称过长');
    const note = typeof a.note === 'string' ? a.note.trim() : '';
    if (note.length > MAX_NOTE_LEN) throw new Error('小红书账号备注过长');

    const isDefault = a.id === 'default';
    const chromePort = isDefault ? defaultPort : (a.chromePort ?? deterministicPort(a.id, usedPorts));
    const chromeProfile = isDefault ? defaultProfile : homePath(a.chromeProfile || `${defaultProfile}-xhs/${a.id}`);
    if (!Number.isInteger(chromePort) || chromePort < 1024 || chromePort > 65535) {
      throw new Error('小红书账号调试端口无效');
    }
    if (!isDefault) {
      if (usedPorts.has(chromePort)) throw new Error('小红书账号调试端口与其他账号冲突');
      if (usedProfiles.has(chromeProfile)) throw new Error('小红书账号不能共用浏览器资料目录');
      usedPorts.add(chromePort);
      usedProfiles.add(chromeProfile);
    }
    return {
      ...a,
      id: a.id,
      name: a.name.trim(),
      nickname,
      note,
      enabled: a.enabled !== false && !a.removed,
      removed: !!a.removed,
      chromePort,
      chromeProfile,
    };
  });
}

export function xhsTargets(cfg = {}) {
  if ((cfg.disabled || []).includes('xhs') || (cfg.disabledPlatforms || []).includes('xhs')) return [];
  if (Array.isArray(cfg.enabledPlatforms) && !cfg.enabledPlatforms.includes('xhs')) return [];
  const groupOff = groupDisabledTargetIds(cfg);
  const accounts = xhsAccountsOf(cfg);
  const defaultPort = cfg.chromePort || 9333;
  const defaultProfile = homePath(cfg.chromeProfile || '~/publish-hub/chrome-profile');
  if (!accounts.length) {
    return groupOff.has('xhs') ? [] : [{
      id: 'xhs',
      platform: 'xhs',
      accountId: 'default',
      name: '小红书',
      nickname: '',
      note: '',
      chromePort: defaultPort,
      chromeProfile: defaultProfile,
      isLegacy: true,
    }];
  }
  return accounts.filter(a => a.enabled && !groupOff.has(xhsTargetId(a.id))).map(a => ({
    id: xhsTargetId(a.id),
    platform: 'xhs',
    accountId: a.id,
    name: a.id === 'default' && a.name === '默认账号' ? '小红书' : `小红书 · ${a.name}`,
    shortName: a.name,
    nickname: a.nickname,
    note: a.note,
    chromePort: a.chromePort,
    chromeProfile: a.chromeProfile,
    isLegacy: false,
  }));
}

export function resolveXhsTarget(cfg, spec) {
  const list = xhsTargets(cfg);
  if (!list.length) throw new Error('小红书平台已停用或没有启用的小红书账号');
  if (!spec) return list[0];
  const s = String(spec).trim();
  const hit = list.find(t => t.id === s || t.accountId === s || t.shortName === s || t.name === s);
  if (!hit) throw new Error(`找不到已启用的小红书账号：${s}（现有：${list.map(t => `${t.id}(${t.shortName || t.name})`).join('、')}）`);
  return hit;
}
