// 矩阵账号分组模型：把不同内容定位的「抖音 + 小红书 + B站（及其他平台）」绑定为一组
import {
  PLATFORM_NAMES,
  accountsOf,
  basePlatform,
  douyinAccountsOf,
  getTargets,
  xhsAccountsOf,
} from './targets.mjs';

const ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const MAX_NAME_LEN = 40; // 沿用 targets.mjs 名称长度上限
const MAX_TOPIC_LEN = 100; // 内容定位标签长度上限（来源：矩阵组定位短标签实用上限）
const MAX_NOTE_LEN = 200; // 沿用 douyin-accounts.mjs 备注长度上限
const MULTI_PLATFORMS = new Set(['douyin', 'xhs', 'bilibili']);
export const MATRIX_CORE_PLATFORMS = ['douyin', 'xhs', 'bilibili'];
export const MATRIX_ALL_PLATFORMS = ['douyin', 'xhs', 'bilibili', 'channels', 'youtube', 'x', 'instagram', 'threads', 'wechat', 'zsz'];

export function normalizeGroupAccountRef(platform, rawRef) {
  if (!MATRIX_ALL_PLATFORMS.includes(platform)) throw new Error(`分组不支持平台：${platform}`);
  if (rawRef === undefined || rawRef === null) return null;
  const s = String(rawRef).trim();
  if (!s) return null;
  if (!MULTI_PLATFORMS.has(platform)) {
    if (s !== platform && s !== 'default') throw new Error(`平台 ${PLATFORM_NAMES[platform] || platform} 目前仅支持默认账号`);
    return { accountId: 'default', targetId: platform };
  }
  if (s === platform || s === 'default') return { accountId: 'default', targetId: platform };
  if (s.startsWith(`${platform}@`)) {
    const accId = s.slice(platform.length + 1);
    if (!ID_RE.test(accId)) throw new Error(`分组账号标识无效：${s}`);
    return { accountId: accId, targetId: accId === 'default' ? platform : s };
  }
  if (!ID_RE.test(s)) throw new Error(`分组账号标识无效：${s}`);
  return { accountId: s, targetId: `${platform}@${s}` };
}

function configuredAccountIds(cfg, platform) {
  if (platform === 'bilibili') {
    return new Set(accountsOf(cfg).filter(a => !a.removed).map(a => a.id));
  }
  if (platform === 'douyin') {
    const list = douyinAccountsOf(cfg).filter(a => !a.removed);
    return list.length ? new Set(list.map(a => a.id)) : new Set(['default']);
  }
  if (platform === 'xhs') {
    const list = xhsAccountsOf(cfg).filter(a => !a.removed);
    return list.length ? new Set(list.map(a => a.id)) : new Set(['default']);
  }
  return new Set(['default']);
}

export function groupsOf(cfg = {}) {
  const raw = cfg.groups;
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error('矩阵分组配置无效');
  if (!raw.length) return [];

  const availableIds = {
    douyin: configuredAccountIds(cfg, 'douyin'),
    xhs: configuredAccountIds(cfg, 'xhs'),
    bilibili: configuredAccountIds(cfg, 'bilibili'),
  };
  const groupIds = new Set();
  const claimedCoreTargets = new Map(); // targetId -> group.id

  return raw.map(g => {
    if (!g || typeof g !== 'object' || Array.isArray(g)) throw new Error('分组条目格式无效');
    if (typeof g.id !== 'string' || !ID_RE.test(g.id) || groupIds.has(g.id)) {
      throw new Error('分组标识无效或重复（只允许小写字母、数字、连字符和下划线）');
    }
    groupIds.add(g.id);
    if (typeof g.name !== 'string' || !g.name.trim() || g.name.trim().length > MAX_NAME_LEN) {
      throw new Error('分组名称应为 1–40 个字符');
    }
    if ((g.enabled !== undefined && typeof g.enabled !== 'boolean') || (g.removed !== undefined && typeof g.removed !== 'boolean')) {
      throw new Error('分组启用状态无效');
    }
    const topic = g.topic == null ? '' : String(g.topic).trim();
    if (topic.length > MAX_TOPIC_LEN) throw new Error('分组内容定位过长');
    const note = g.note == null ? '' : String(g.note).trim();
    if (note.length > MAX_NOTE_LEN) throw new Error('分组备注过长');

    const rawAccounts = g.accounts && typeof g.accounts === 'object' && !Array.isArray(g.accounts) ? g.accounts : {};
    const accounts = {};
    const targetIds = [];
    const enabled = g.enabled !== false && !g.removed;

    for (const [platform, refVal] of Object.entries(rawAccounts)) {
      const norm = normalizeGroupAccountRef(platform, refVal);
      if (!norm) continue;
      if (MULTI_PLATFORMS.has(platform) && !availableIds[platform].has(norm.accountId)) {
        throw new Error(`分组「${g.name.trim()}」引用的 ${PLATFORM_NAMES[platform]} 账号不存在：${norm.accountId}`);
      }
      if (enabled && !g.removed && MULTI_PLATFORMS.has(platform)) {
        const owner = claimedCoreTargets.get(norm.targetId);
        if (owner && owner !== g.id) {
          throw new Error(`账号 ${norm.targetId} 已被分组「${owner}」绑定，不能重复绑定到「${g.id}」`);
        }
        claimedCoreTargets.set(norm.targetId, g.id);
      }
      accounts[platform] = norm.accountId;
      targetIds.push(norm.targetId);
    }

    return {
      id: g.id,
      name: g.name.trim(),
      topic,
      note,
      enabled,
      removed: !!g.removed,
      accounts,
      targetIds,
    };
  });
}

export function activeGroups(cfg = {}) {
  return groupsOf(cfg).filter(g => g.enabled && !g.removed);
}

export function resolveGroup(cfg = {}, spec) {
  const list = activeGroups(cfg);
  if (!list.length) throw new Error('还没有配置启用的矩阵分组');
  const s = String(spec || '').trim();
  const hit = list.find(g => g.id === s || g.name === s);
  if (!hit) throw new Error(`找不到矩阵分组：${s}（现有：${list.map(g => `${g.id}(${g.name})`).join('、')}）`);
  return hit;
}

export function groupTargetIds(cfg = {}, groupOrSpec) {
  const g = typeof groupOrSpec === 'string' ? resolveGroup(cfg, groupOrSpec) : groupOrSpec;
  const activeSet = new Set(getTargets(cfg).map(t => t.id));
  return (g.targetIds || []).filter(tid => activeSet.has(tid));
}

export function applyGroupToPlatforms(cfg = {}, platforms = {}, groupSpec) {
  if (!groupSpec) return platforms;
  const group = resolveGroup(cfg, groupSpec);
  const out = { ...platforms };
  const open = new Set(getTargets(cfg).map(t => t.id));
  for (const base of MATRIX_CORE_PLATFORMS) {
    const accId = group.accounts?.[base];
    if (!out[base] || out[base].skip) continue;
    // 这组没绑这个平台的号（例如「小商品带货」只有抖音）：这条片不发这个平台，不落到默认号（借光）上
    if (!accId) { out[base] = { ...out[base], skip: true }; continue; }
    const tid = accId === 'default' ? base : `${base}@${accId}`;
    if (!open.has(tid)) { out[base] = { ...out[base], skip: true }; continue; }   // 这组没开这个平台（号在账号表里关了）：这条片不发到那里
    if (tid !== base && !out[tid]) {
      out[tid] = { ...out[base] };
      delete out[base];
    }
  }
  return out;
}

export function buildGroupViews(cfg = {}, { platformHealth = [], followers = [], accountStatuses = [], accountVideos = [] } = {}) {
  const allTargets = getTargets(cfg);
  const targetById = new Map(allTargets.map(t => [t.id, t]));
  const healthById = new Map(platformHealth.map(p => [p.id, p]));
  const statusById = new Map(accountStatuses.map(s => [s.id, s]));

  // 取每个平台最新一条粉丝记录
  const latestFollower = new Map();
  for (const r of followers) {
    const cur = latestFollower.get(r.platform);
    if (!cur || r.day >= cur.day) latestFollower.set(r.platform, r);
  }

  // 按账号汇总作品数与总播放
  const videoStats = new Map();
  for (const v of accountVideos) {
    const cur = videoStats.get(v.platform) || { count: 0, views: 0 };
    cur.count += 1;
    cur.views += v.views || 0;
    videoStats.set(v.platform, cur);
  }

  const assignedTargetIds = new Set();
  const list = groupsOf(cfg).filter(g => !g.removed).map(g => {
    const orderedPlatforms = [...MATRIX_CORE_PLATFORMS, ...Object.keys(g.accounts || {}).filter(p => !MATRIX_CORE_PLATFORMS.includes(p))];
    const slots = [];
    for (const plat of orderedPlatforms) {
      const accId = g.accounts?.[plat];
      if (!accId) continue;
      const tid = accId === 'default' ? plat : `${plat}@${accId}`;
      assignedTargetIds.add(tid);
      const t = targetById.get(tid);
      const h = healthById.get(tid) || {};
      const st = statusById.get(tid);
      const f = latestFollower.get(tid);
      const vs = videoStats.get(tid);
      slots.push({
        platform: plat,
        platformName: PLATFORM_NAMES[plat] || plat,
        accountId: accId,
        targetId: tid,
        name: h.name || t?.name || (accId === 'default' ? PLATFORM_NAMES[plat] || plat : `${PLATFORM_NAMES[plat] || plat} · ${accId}`),
        nickname: h.nickname || t?.nickname || '',
        verifiedNickname: h.verifiedNickname || '',
        uid: t?.uid || '',
        loginState: h.state || '',
        loginReason: h.reason || '',
        loginDay: h.day || '',
        disabled: h.disabled ?? !t,
        followers: f?.total ?? null,
        followersDay: f?.day || '',
        videosCount: st?.syncedAt ? st.count : (vs?.count || 0),
        viewsTotal: vs?.views ?? null,
        trafficSyncedAt: st?.syncedAt || null,
        trafficError: st?.error || '',
      });
    }
    return {
      id: g.id,
      name: g.name,
      topic: g.topic,
      note: g.note,
      enabled: g.enabled,
      accounts: g.accounts,
      targetIds: slots.map(s => s.targetId),
      slots,
    };
  });

  const ungrouped = allTargets.filter(t => !assignedTargetIds.has(t.id)).map(t => ({
    id: t.id,
    platform: t.platform || basePlatform(t.id),
    name: t.name,
  }));

  return { groups: list, ungrouped };
}

export function planGroupProvision(cfg = {}, { id, name, topic = '', note = '', enabled = true } = {}) {
  const cleanId = String(id || '').trim();
  const cleanName = String(name || '').trim();
  if (!ID_RE.test(cleanId)) throw new Error('分组标识无效（只允许小写字母、数字、连字符和下划线）');
  if (!cleanName || cleanName.length > MAX_NAME_LEN) throw new Error('分组名称应为 1–40 个字符');

  const next = structuredClone(cfg);
  next.douyinAccounts = Array.isArray(next.douyinAccounts) ? next.douyinAccounts : [];
  next.xhsAccounts = Array.isArray(next.xhsAccounts) ? next.xhsAccounts : [];
  next.bilibiliAccounts = Array.isArray(next.bilibiliAccounts) ? next.bilibiliAccounts : [];
  next.groups = Array.isArray(next.groups) ? next.groups : [];

  if (next.groups.some(g => g && !g.removed && g.id === cleanId)) {
    throw new Error(`矩阵分组 ${cleanId} 已存在`);
  }

  const ensureAccount = (arr, row) => {
    const existing = arr.find(a => a && a.id === cleanId);
    if (existing) {
      delete existing.removed;
      existing.enabled = true;
      if (!existing.name) existing.name = cleanName;
      return;
    }
    arr.push(row);
  };

  ensureAccount(next.douyinAccounts, { id: cleanId, name: cleanName, nickname: '', uid: '', note: topic || note || `${cleanName}抖音号`, ccbagAccount: '', enabled: true });
  ensureAccount(next.xhsAccounts, { id: cleanId, name: cleanName, nickname: '', note: topic || note || `${cleanName}小红书`, enabled: true });
  ensureAccount(next.bilibiliAccounts, { id: cleanId, name: cleanName, uid: '', enabled: true });

  const oldIdx = next.groups.findIndex(g => g && g.id === cleanId);
  const groupRow = {
    id: cleanId,
    name: cleanName,
    topic: String(topic || '').trim(),
    note: String(note || '').trim(),
    enabled: enabled !== false,
    accounts: { douyin: cleanId, xhs: cleanId, bilibili: cleanId },
  };
  if (oldIdx >= 0) next.groups[oldIdx] = groupRow;
  else next.groups.push(groupRow);

  // 全量校验（端口/目录/账号/分组防冲突）
  groupsOf(next);
  return next;
}
