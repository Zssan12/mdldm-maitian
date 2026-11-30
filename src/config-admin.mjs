// 集成配置管理：飞书群机器人、自定义知识站的合并 / 保存 / 测试。
// 另外提供独立的 B 站采集账号配置接口，不改发布设置。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { accountsOf } from './targets.mjs';
import { douyinAccountsOf, planCcbagImport, slugifyAccountName } from './douyin-accounts.mjs';
import { xhsAccountsOf } from './xhs-accounts.mjs';
import { groupsOf, planGroupProvision, normalizeGroupAccountRef, normalizeGroupRuleList, normalizeDisabledPlatforms, MATRIX_ALL_PLATFORMS } from './groups.mjs';
import { ROOT as CCBAG_ROOT, ensureCcbagAccount } from './ccbag.mjs';
import { config, CFG } from './feishu.mjs';
import * as drv from './driver.mjs';

const REPO_CFG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'config.json');

// ---------- 飞书 ----------
export function applyFeishuPatch(config, { webhook = '', login = false } = {}) {
  const hook = String(webhook || '').trim();
  // 飞书验证码登录靠 webhook 发码：没有 webhook 还开着登录，远程就再也登不进来
  if (login && !hook) throw new Error('开启飞书验证码登录前先填 webhook');
  config.feishuWebhook = hook;
  if (login) config.web = { ...(config.web || {}), login: 'feishu' };
  else if (config.web) delete config.web.login;
  return { webhook: config.feishuWebhook, login: !!(config.web && config.web.login === 'feishu') };
}

// ---------- 知识站 ----------
const SITE_DEFAULTS = { name: '知识站', adminPath: '/admin', coursesApi: '/api/courses?admin=1', dashboardApi: '/api/admin/dashboard', coursePath: '/series/{seriesId}?courseId={id}', logo: '' };
export function applySitePatch(config, p = {}) {
  const prev = config.site || {};
  if (prev.provider === 'xiaoe') {
    config.site = { ...prev, enabled: p.enabled === undefined ? prev.enabled !== false : !!p.enabled };
    return config.site;
  }
  const pick = (key, dflt) => p[key] !== undefined && p[key] !== null ? String(p[key]) : (prev[key] !== undefined && prev[key] !== null ? String(prev[key]) : dflt);
  const site = {
    enabled: p.enabled !== undefined ? !!p.enabled : (prev.enabled !== false),
    name: pick('name', SITE_DEFAULTS.name),
    base: pick('base', ''),
    adminPath: pick('adminPath', SITE_DEFAULTS.adminPath),
    coursesApi: pick('coursesApi', SITE_DEFAULTS.coursesApi),
    dashboardApi: pick('dashboardApi', SITE_DEFAULTS.dashboardApi),
    coursePath: pick('coursePath', SITE_DEFAULTS.coursePath),
    logo: pick('logo', SITE_DEFAULTS.logo),
  };
  // 启用时必须有站点地址；停用可以空着
  if (site.enabled && !String(site.base || '').trim()) throw new Error('先填站点地址再启用');
  config.site = site;
  return site;
}

// 写回 config.json；失败抛错（调用方负责回滚内存）
export function saveConfig(config) {
  fs.copyFileSync(CFG, CFG + '.bak');
  fs.writeFileSync(CFG, JSON.stringify(config, null, 2) + '\n');
}

// ---------- B 站采集账号 ----------
export class InvalidBilibiliAccounts extends Error {}
const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);

export function bilibiliAccountView(cfg = config) {
  return accountsOf(cfg).filter(a => !a.removed).map(({ id, name, uid, enabled }) => ({ id, name, uid, enabled }));
}

export function replaceBilibiliAccounts(cfg, body) {
  const fields = ['id', 'name', 'uid', 'enabled'];
  if (!isObject(body) || body.action !== 'replace' || Object.keys(body).some(k => k !== 'action' && k !== 'bilibiliAccounts') || !Array.isArray(body.bilibiliAccounts)) throw new InvalidBilibiliAccounts('账号设置格式无效');
  const old = cfg.bilibiliAccounts ?? [];
  if (!Array.isArray(old)) throw new InvalidBilibiliAccounts('现有账号设置无效，请检查 config.json');
  const previous = new Map(old.map(a => [a?.id, a]));
  const ids = new Set();
  const next = body.bilibiliAccounts.map(a => {
    if (!isObject(a) || Object.keys(a).some(k => !fields.includes(k)) || typeof a.id !== 'string' || typeof a.name !== 'string' || typeof a.uid !== 'string' || typeof a.enabled !== 'boolean' || ids.has(a.id)) throw new InvalidBilibiliAccounts('B站账号字段无效或账号重复');
    ids.add(a.id);
    const row = { ...previous.get(a.id), id: a.id, name: a.name.trim(), uid: a.uid, enabled: a.enabled };
    delete row.removed;
    return row;
  });
  for (const a of old) {
    if (!a || !isObject(a)) throw new InvalidBilibiliAccounts('现有账号设置无效，请检查 config.json');
    if (!ids.has(a.id)) next.push(a.id === 'default' ? a : { ...a, removed: true });
  }
  try { accountsOf({ ...cfg, bilibiliAccounts: next }); }
  catch (e) { throw new InvalidBilibiliAccounts(e.message); }
  return next;
}

export function saveBilibiliAccounts(body) {
  // 在写入前读取磁盘，保留所有其他设置；同步写入和换名避免同一进程
  // 的并发请求交错，也避免写入失败留下半个 JSON。
  const cfgPath = fs.realpathSync(CFG);
  const disk = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  const next = replaceBilibiliAccounts(disk, body);
  const updated = { ...disk, bilibiliAccounts: next };
  const tmpDir = fs.mkdtempSync(path.join(path.dirname(cfgPath), '.bilibili-accounts-'));
  const tmpFile = path.join(tmpDir, 'config.json');
  try {
    fs.writeFileSync(tmpFile, JSON.stringify(updated, null, 2) + '\n', { mode: fs.statSync(cfgPath).mode & 0o777 });
    fs.renameSync(tmpFile, cfgPath);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  config.bilibiliAccounts = next;
  return { bilibiliAccounts: bilibiliAccountView(updated) };
}

// ---------- 抖音多账号 ----------
export class InvalidDouyinAccounts extends Error {}

export function douyinAccountView(cfg = config) {
  return douyinAccountsOf(cfg).filter(a => !a.removed).map(({ id, name, nickname, uid, note, ccbagAccount, enabled }) => ({
    id, name, nickname, uid, note, ccbagAccount, enabled,
  }));
}

export function replaceDouyinAccounts(cfg, body) {
  const fields = ['id', 'name', 'nickname', 'uid', 'note', 'ccbagAccount', 'enabled'];
  if (!isObject(body) || body.action !== 'replace' || Object.keys(body).some(k => k !== 'action' && k !== 'douyinAccounts') || !Array.isArray(body.douyinAccounts)) {
    throw new InvalidDouyinAccounts('抖音账号设置格式无效');
  }
  const old = cfg.douyinAccounts ?? [];
  if (!Array.isArray(old)) throw new InvalidDouyinAccounts('现有抖音账号设置无效，请检查 config.json');
  const previous = new Map(old.map(a => [a?.id, a]));
  const ids = new Set();
  const next = body.douyinAccounts.map(a => {
    if (!isObject(a) || Object.keys(a).some(k => !fields.includes(k)) || typeof a.id !== 'string' || typeof a.name !== 'string' || typeof a.enabled !== 'boolean' || ids.has(a.id)) {
      throw new InvalidDouyinAccounts('抖音账号字段无效或账号重复');
    }
    if (a.nickname !== undefined && typeof a.nickname !== 'string') throw new InvalidDouyinAccounts('抖音期望昵称无效');
    if (a.uid !== undefined && typeof a.uid !== 'string') throw new InvalidDouyinAccounts('抖音账号 UID 无效');
    if (a.note !== undefined && typeof a.note !== 'string') throw new InvalidDouyinAccounts('抖音账号备注无效');
    if (a.ccbagAccount !== undefined && typeof a.ccbagAccount !== 'string') throw new InvalidDouyinAccounts('CCBagB 绑定名无效');
    ids.add(a.id);
    const prev = previous.get(a.id) || {};
    const row = {
      ...prev,
      id: a.id.trim(),
      name: a.name.trim(),
      nickname: (a.nickname ?? prev.nickname ?? '').trim(),
      uid: (a.uid ?? prev.uid ?? '').trim(),
      note: (a.note ?? prev.note ?? '').trim(),
      ccbagAccount: (a.ccbagAccount ?? prev.ccbagAccount ?? '').trim(),
      enabled: a.enabled,
    };
    delete row.removed;
    return row;
  });
  for (const a of old) {
    if (!a || !isObject(a)) throw new InvalidDouyinAccounts('现有抖音账号设置无效，请检查 config.json');
    if (!ids.has(a.id)) next.push({ ...a, removed: true });
  }
  try { douyinAccountsOf({ ...cfg, douyinAccounts: next }); }
  catch (e) { throw new InvalidDouyinAccounts(e.message); }
  return next;
}

function writeConfigAtomic(cfgPath, updated) {
  const tmpDir = fs.mkdtempSync(path.join(path.dirname(cfgPath), '.accounts-'));
  const tmpFile = path.join(tmpDir, 'config.json');
  try {
    fs.writeFileSync(tmpFile, JSON.stringify(updated, null, 2) + '\n', { mode: fs.statSync(cfgPath).mode & 0o777 });
    fs.renameSync(tmpFile, cfgPath);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function shouldSyncCcbag(cfg, cfgPath) {
  const driver = process.env.HUB_DRIVER || cfg?.driver || 'direct';
  if (driver !== 'direct') return false;
  const ccRoot = process.env.CCBAG_ROOT || CCBAG_ROOT;
  const isExplicitCcbag = Boolean(process.env.CCBAG_ROOT);
  const isLiveCfg = !process.env.MAITIAN_CONFIG || path.resolve(cfgPath) === path.resolve(REPO_CFG);
  if (!isExplicitCcbag && !isLiveCfg) return false;
  return fs.existsSync(path.join(ccRoot, 'douyin-account.py'));
}

function bindMissingCcbagAccounts(cfg, accounts, cfgPath) {
  if (!shouldSyncCcbag(cfg, cfgPath)) return accounts;
  const ccRoot = process.env.CCBAG_ROOT || CCBAG_ROOT;
  const usedNames = new Set(accounts.filter(a => !a.removed && a.ccbagAccount).map(a => a.ccbagAccount));
  return accounts.map(a => {
    if (a.removed || a.ccbagAccount) return a;
    try {
      const res = ensureCcbagAccount(a.name || a.id, a.note || '', { fallbackId: a.id, usedNames, root: ccRoot });
      usedNames.add(res.name);
      return { ...a, ccbagAccount: res.name };
    } catch (e) {
      throw new InvalidDouyinAccounts(e.message);
    }
  });
}

export function addDouyinAccount(body) {
  const fields = ['action', 'id', 'name', 'nickname', 'uid', 'note', 'ccbagAccount', 'enabled'];
  if (!isObject(body) || Object.keys(body).some(k => !fields.includes(k))) {
    throw new InvalidDouyinAccounts('新增抖音账号参数格式无效');
  }
  if (typeof body.name !== 'string' || !body.name.trim()) throw new InvalidDouyinAccounts('抖音账号名称不能为空');
  if (body.id !== undefined && typeof body.id !== 'string') throw new InvalidDouyinAccounts('抖音账号标识无效');
  if (body.nickname !== undefined && typeof body.nickname !== 'string') throw new InvalidDouyinAccounts('抖音期望昵称无效');
  if (body.uid !== undefined && typeof body.uid !== 'string') throw new InvalidDouyinAccounts('抖音账号 UID 无效');
  if (body.note !== undefined && typeof body.note !== 'string') throw new InvalidDouyinAccounts('抖音账号备注无效');
  if (body.ccbagAccount !== undefined && typeof body.ccbagAccount !== 'string') throw new InvalidDouyinAccounts('CCBagB 绑定名无效');
  if (body.enabled !== undefined && typeof body.enabled !== 'boolean') throw new InvalidDouyinAccounts('抖音账号启用状态无效');

  const cfgPath = fs.realpathSync(CFG);
  const disk = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  const old = disk.douyinAccounts ?? [];
  if (!Array.isArray(old)) throw new InvalidDouyinAccounts('现有抖音账号设置无效，请检查 config.json');

  const activeIds = new Set(old.filter(a => a && !a.removed).map(a => a.id));
  const allIds = new Set(old.filter(Boolean).map(a => a.id));
  const rawId = typeof body.id === 'string' ? body.id.trim() : '';
  const id = rawId || slugifyAccountName(body.name.trim(), allIds);
  if (activeIds.has(id)) throw new InvalidDouyinAccounts(`抖音账号标识「${id}」已存在`);

  const prevIdx = old.findIndex(a => a && a.id === id);
  const prev = prevIdx >= 0 ? old[prevIdx] : {};
  const row = {
    ...prev,
    id,
    name: body.name.trim(),
    nickname: (body.nickname ?? prev.nickname ?? '').trim(),
    uid: (body.uid ?? prev.uid ?? '').trim(),
    note: (body.note ?? prev.note ?? '').trim(),
    ccbagAccount: (body.ccbagAccount ?? prev.ccbagAccount ?? '').trim(),
    enabled: body.enabled !== false,
  };
  delete row.removed;

  let next = prevIdx >= 0 ? old.map((a, i) => (i === prevIdx ? row : a)) : [...old, row];
  try { douyinAccountsOf({ ...disk, douyinAccounts: next }); }
  catch (e) { throw new InvalidDouyinAccounts(e.message); }

  next = bindMissingCcbagAccounts(disk, next, cfgPath);
  const updated = { ...disk, douyinAccounts: next };
  writeConfigAtomic(cfgPath, updated);
  config.douyinAccounts = next;
  const view = douyinAccountView(updated);
  return { account: view.find(a => a.id === id), douyinAccounts: view };
}

export function backfillDouyinNickname(accountId, nickname) {
  const cleanId = String(accountId || '').trim(), cleanNick = String(nickname || '').trim();
  if (!cleanId || !cleanNick) return false;
  const cfgPath = fs.realpathSync(CFG);
  const disk = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  const old = disk.douyinAccounts ?? [];
  if (!Array.isArray(old)) throw new InvalidDouyinAccounts('现有抖音账号设置无效，请检查 config.json');
  const idx = old.findIndex(a => a && a.id === cleanId && !a.removed);
  if (idx < 0 || String(old[idx].nickname || '').trim()) return false;
  const next = old.map((a, i) => (i === idx ? { ...a, nickname: cleanNick } : a));
  try { douyinAccountsOf({ ...disk, douyinAccounts: next }); }
  catch (e) { throw new InvalidDouyinAccounts(e.message); }
  const updated = { ...disk, douyinAccounts: next };
  writeConfigAtomic(cfgPath, updated);
  config.douyinAccounts = next;
  return true;
}

export function saveDouyinAccounts(body) {
  const cfgPath = fs.realpathSync(CFG);
  const disk = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  let next = replaceDouyinAccounts(disk, body);
  next = bindMissingCcbagAccounts(disk, next, cfgPath);
  const updated = { ...disk, douyinAccounts: next };
  writeConfigAtomic(cfgPath, updated);
  config.douyinAccounts = next;
  return { douyinAccounts: douyinAccountView(updated) };
}

export function syncDouyinFromCcbag(ccbagPath) {
  const cfgPath = fs.realpathSync(CFG);
  const disk = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  let plan;
  try { plan = planCcbagImport(disk, ccbagPath); }
  catch (e) { throw new InvalidDouyinAccounts(e.message); }
  const updated = { ...disk, douyinAccounts: plan.douyinAccounts };
  writeConfigAtomic(cfgPath, updated);
  config.douyinAccounts = plan.douyinAccounts;
  return { douyinAccounts: douyinAccountView(updated), added: plan.added, updated: plan.updated };
}

// ---------- 小红书多账号 ----------
export class InvalidXhsAccounts extends Error {}

export function xhsAccountView(cfg = config) {
  return xhsAccountsOf(cfg).filter(a => !a.removed).map(({ id, name, nickname, note, enabled }) => ({
    id, name, nickname, note, enabled,
  }));
}

export function replaceXhsAccounts(cfg, body) {
  const fields = ['id', 'name', 'nickname', 'note', 'enabled'];
  if (!isObject(body) || body.action !== 'replace' || Object.keys(body).some(k => k !== 'action' && k !== 'xhsAccounts') || !Array.isArray(body.xhsAccounts)) {
    throw new InvalidXhsAccounts('小红书账号设置格式无效');
  }
  const old = cfg.xhsAccounts ?? [];
  if (!Array.isArray(old)) throw new InvalidXhsAccounts('现有小红书账号设置无效，请检查 config.json');
  const previous = new Map(old.map(a => [a?.id, a]));
  const ids = new Set();
  const next = body.xhsAccounts.map(a => {
    if (!isObject(a) || Object.keys(a).some(k => !fields.includes(k)) || typeof a.id !== 'string' || typeof a.name !== 'string' || typeof a.enabled !== 'boolean' || ids.has(a.id)) {
      throw new InvalidXhsAccounts('小红书账号字段无效或账号重复');
    }
    if (a.nickname !== undefined && typeof a.nickname !== 'string') throw new InvalidXhsAccounts('小红书期望昵称无效');
    if (a.note !== undefined && typeof a.note !== 'string') throw new InvalidXhsAccounts('小红书账号备注无效');
    ids.add(a.id);
    const prev = previous.get(a.id) || {};
    const row = {
      ...prev,
      id: a.id.trim(),
      name: a.name.trim(),
      nickname: (a.nickname ?? prev.nickname ?? '').trim(),
      note: (a.note ?? prev.note ?? '').trim(),
      enabled: a.enabled,
    };
    delete row.removed;
    return row;
  });
  for (const a of old) {
    if (!a || !isObject(a)) throw new InvalidXhsAccounts('现有小红书账号设置无效，请检查 config.json');
    if (!ids.has(a.id)) next.push({ ...a, removed: true });
  }
  try { xhsAccountsOf({ ...cfg, xhsAccounts: next }); }
  catch (e) { throw new InvalidXhsAccounts(e.message); }
  return next;
}

export function saveXhsAccounts(body) {
  const cfgPath = fs.realpathSync(CFG);
  const disk = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  const next = replaceXhsAccounts(disk, body);
  const updated = { ...disk, xhsAccounts: next };
  writeConfigAtomic(cfgPath, updated);
  config.xhsAccounts = next;
  return { xhsAccounts: xhsAccountView(updated) };
}

// ---------- 矩阵账号分组 ----------
export class InvalidGroups extends Error {}

export function groupConfigView(cfg = config) {
  return groupsOf(cfg).filter(g => !g.removed).map(({ id, name, topic, note, channels, topics, disabledPlatforms, enabled, accounts }) => ({
    id, name, topic, note, channels, topics, disabledPlatforms, enabled, accounts,
  }));
}

export function replaceGroups(cfg, body) {
  const fields = ['id', 'name', 'topic', 'note', 'channels', 'topics', 'disabledPlatforms', 'enabled', 'accounts'];
  if (!isObject(body) || body.action !== 'replace' || Object.keys(body).some(k => k !== 'action' && k !== 'groups') || !Array.isArray(body.groups)) {
    throw new InvalidGroups('矩阵分组格式无效');
  }
  const old = cfg.groups ?? [];
  if (!Array.isArray(old)) throw new InvalidGroups('现有矩阵分组配置无效，请检查 config.json');
  const previous = new Map(old.map(g => [g?.id, g]));
  const ids = new Set();
  const next = body.groups.map(g => {
    if (!isObject(g) || Object.keys(g).some(k => !fields.includes(k)) || typeof g.id !== 'string' || typeof g.name !== 'string' || (g.enabled !== undefined && typeof g.enabled !== 'boolean') || ids.has(g.id)) {
      throw new InvalidGroups('分组字段无效或分组重复');
    }
    if (g.topic !== undefined && typeof g.topic !== 'string') throw new InvalidGroups('分组内容定位无效');
    if (g.note !== undefined && typeof g.note !== 'string') throw new InvalidGroups('分组备注无效');
    if (g.accounts !== undefined && !isObject(g.accounts)) throw new InvalidGroups('分组账号映射格式无效');
    const cleanAccounts = {};
    for (const [plat, ref] of Object.entries(g.accounts || {})) {
      if (!MATRIX_ALL_PLATFORMS.includes(plat)) throw new InvalidGroups(`分组不支持平台：${plat}`);
      if (ref == null || String(ref).trim() === '') continue;
      const norm = normalizeGroupAccountRef(plat, ref);
      if (norm) cleanAccounts[plat] = norm.accountId;
    }
    ids.add(g.id);
    const prev = previous.get(g.id) || {};
    let cleanChannels;
    let cleanTopics;
    let cleanDisabled;
    try {
      cleanChannels = g.channels !== undefined ? normalizeGroupRuleList(g.channels, 'channel') : normalizeGroupRuleList(prev.channels, 'channel');
      cleanTopics = g.topics !== undefined ? normalizeGroupRuleList(g.topics, 'topic') : normalizeGroupRuleList(prev.topics, 'topic');
      cleanDisabled = g.disabledPlatforms !== undefined ? normalizeDisabledPlatforms(g.disabledPlatforms) : normalizeDisabledPlatforms(prev.disabledPlatforms);
    } catch (e) {
      throw new InvalidGroups(e.message);
    }
    const row = {
      ...prev,
      id: g.id.trim(),
      name: g.name.trim(),
      topic: (g.topic ?? prev.topic ?? '').trim(),
      note: (g.note ?? prev.note ?? '').trim(),
      enabled: g.enabled !== false,
      accounts: cleanAccounts,
    };
    if (cleanChannels.length) row.channels = cleanChannels;
    else delete row.channels;
    if (cleanTopics.length) row.topics = cleanTopics;
    else delete row.topics;
    if (cleanDisabled.length) row.disabledPlatforms = cleanDisabled;
    else delete row.disabledPlatforms;
    delete row.removed;
    return row;
  });
  for (const g of old) {
    if (!g || !isObject(g)) throw new InvalidGroups('现有矩阵分组配置无效，请检查 config.json');
    if (!ids.has(g.id)) next.push({ ...g, removed: true });
  }
  try { groupsOf({ ...cfg, groups: next }); }
  catch (e) { throw new InvalidGroups(e.message); }
  return next;
}

export function toggleGroupPlatformAndSave(body) {
  if (!isObject(body) || body.action !== 'toggle-platform' || typeof body.groupId !== 'string' || !body.groupId.trim()
    || typeof body.platform !== 'string' || !MATRIX_ALL_PLATFORMS.includes(body.platform) || typeof body.enabled !== 'boolean') {
    throw new InvalidGroups('平台启停参数无效');
  }
  const groupId = body.groupId.trim();
  const { platform, enabled } = body;
  const cfgPath = fs.realpathSync(CFG);
  const disk = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  const groups = Array.isArray(disk.groups) ? disk.groups : [];
  const idx = groups.findIndex(g => g && !g.removed && g.id === groupId);
  if (idx < 0) throw new InvalidGroups(`找不到矩阵分组：${groupId}`);
  const cur = groups[idx];
  const off = new Set(normalizeDisabledPlatforms(cur.disabledPlatforms));
  if (enabled) off.delete(platform);
  else off.add(platform);
  const nextGroup = { ...cur };
  if (off.size) nextGroup.disabledPlatforms = [...off];
  else delete nextGroup.disabledPlatforms;
  const nextGroups = groups.map((g, i) => (i === idx ? nextGroup : g));
  const updated = { ...disk, groups: nextGroups };

  // 若先前是通过旧开关把对应账号表条目设成 enabled:false，重新启用时一并恢复，保证单点「启用」生效
  const accKey = platform === 'douyin' ? 'douyinAccounts' : platform === 'xhs' ? 'xhsAccounts' : platform === 'bilibili' ? 'bilibiliAccounts' : null;
  const boundAccId = cur.accounts?.[platform];
  if (enabled && accKey && boundAccId && Array.isArray(disk[accKey])) {
    updated[accKey] = disk[accKey].map(a => (a && a.id === boundAccId && a.enabled === false ? { ...a, enabled: true } : a));
  }

  try { groupsOf(updated); }
  catch (e) { throw new InvalidGroups(e.message); }
  writeConfigAtomic(cfgPath, updated);
  config.groups = updated.groups;
  if (accKey && updated[accKey]) config[accKey] = updated[accKey];
  const view = groupConfigView(updated);
  return { ok: true, group: view.find(g => g.id === groupId), groups: view };
}

export function saveGroups(body) {
  const cfgPath = fs.realpathSync(CFG);
  const disk = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  const next = replaceGroups(disk, body);
  const updated = { ...disk, groups: next };
  writeConfigAtomic(cfgPath, updated);
  config.groups = next;
  return { groups: groupConfigView(updated) };
}

export function provisionGroupAndSave(body) {
  const cfgPath = fs.realpathSync(CFG);
  const disk = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  let updated;
  try {
    updated = planGroupProvision(disk, body);
    updated.douyinAccounts = bindMissingCcbagAccounts(disk, updated.douyinAccounts, cfgPath);
  } catch (e) { throw new InvalidGroups(e.message); }
  writeConfigAtomic(cfgPath, updated);
  config.douyinAccounts = updated.douyinAccounts;
  config.xhsAccounts = updated.xhsAccounts;
  config.bilibiliAccounts = updated.bilibiliAccounts;
  config.groups = updated.groups;
  return {
    groups: groupConfigView(updated),
    douyinAccounts: douyinAccountView(updated),
    xhsAccounts: xhsAccountView(updated),
    bilibiliAccounts: bilibiliAccountView(updated),
  };
}

// ---------- 测试（只读，用调用方给的字段，不写库） ----------
const dayStr = (t) => new Date(t + 8 * 3600e3).toISOString().slice(0, 10);
export async function testSite(fields = {}) {
  if (config.site?.provider === 'xiaoe') {
    try {
      const { fetchXiaoe } = await import('./xiaoe.mjs');
      const s = config.site;
      await fetchXiaoe({ shopName: s.shopName, admin: s.base.replace(/\/$/, '') + (s.adminPath || '/t/merchant/index') });
      return { ok: true };
    } catch (e) { return { ok: false, error: e.message }; }
  }
  const base = String(fields.base || '').replace(/\/$/, '');
  if (!base) return { ok: false, error: '先填站点地址' };
  const admin = base + (fields.adminPath || '/admin');
  const api = fields.dashboardApi || '/api/admin/dashboard';
  try {
    const run = fn => (drv.withDefaultBrowser ? drv.withDefaultBrowser(fn) : fn());
    const d = await run(() => drv.withTab(admin, (t) => drv.evaluate(t, `fetch(${JSON.stringify(api)},{credentials:'include'}).then(r=>r.ok?r.json():null).then(x=>x&&({reg:x.registrationTrend,rev:x.revenueTrend}))`), { wait: 8000 }));
    if (!d) return { ok: false, error: '知识站后台数据没读到（管理员登录过期？）' };
    const today = dayStr(Date.now()), cut = dayStr(Date.now() - 6 * 86400e3);
    const in7 = (d0) => { const k = String(d0 || '').slice(0, 10); return k >= cut && k <= today; };
    const reg = (d.reg || []).filter(r => in7(r.date)).reduce((n, r) => n + (r.count || 0), 0);
    const revenue = (d.rev || []).filter(r => in7(r.date)).reduce((n, r) => n + (r.revenue || 0), 0);
    return { ok: true, summary: { reg, revenue } };
  } catch (e) { return { ok: false, error: e.message }; }
}
