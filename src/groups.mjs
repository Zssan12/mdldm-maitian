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
const MAX_GROUP_RULES = 20; // 单个矩阵分组最多配置的默认承接频道或题材条数（来源：矩阵组短标签实用上限，沿用 MAX_TOPIC_LEN 风格）
const MAX_RULE_ITEM_LEN = 64; // 单条频道或题材标签长度上限（来源：discord:<id> 与中文题材短词实用上限）
const MIN_TOPIC_SUBSTR_LEN = 2; // 标题/说明中兜底匹配分组内容定位词的最短字数（来源：避免单字误命中）
const MULTI_PLATFORMS = new Set(['douyin', 'xhs', 'bilibili']);
export const MATRIX_CORE_PLATFORMS = ['douyin', 'xhs', 'bilibili'];
export const MATRIX_ALL_PLATFORMS = ['douyin', 'xhs', 'bilibili', 'channels', 'youtube', 'x', 'instagram', 'threads', 'wechat', 'zsz'];

export function normalizeDisabledPlatforms(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error('分组停用平台列表格式无效');
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !MATRIX_ALL_PLATFORMS.includes(item)) {
      throw new Error(`分组不支持平台：${item}`);
    }
    if (seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

export function normalizeChannelValue(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  if (/^[a-z][a-z0-9_-]*:/i.test(s)) return s;
  return s.startsWith('#') ? '#' + s.replace(/^#+/, '').trim() : '#' + s;
}

export function normalizeChannelKey(raw) {
  return String(raw ?? '').trim().replace(/^#+/, '').trim().toLowerCase();
}

export function normalizeGroupRuleList(raw, kind = 'topic') {
  const label = kind === 'channel' ? '默认承接频道' : '默认承接题材';
  if (raw === undefined || raw === null || raw === '') return [];
  let parts;
  if (Array.isArray(raw)) {
    parts = [];
    for (const item of raw) {
      if (typeof item !== 'string') throw new Error(`分组${label}格式无效`);
      parts.push(...item.split(kind === 'channel' ? /[,，、;；\n\s]+/ : /[,，、;；\n]+/));
    }
  } else if (typeof raw === 'string') {
    parts = raw.split(kind === 'channel' ? /[,，、;；\n\s]+/ : /[,，、;；\n]+/);
  } else {
    throw new Error(`分组${label}格式无效`);
  }
  const seen = new Set();
  const out = [];
  for (const part of parts) {
    const clean = kind === 'channel' ? normalizeChannelValue(part) : String(part || '').trim();
    if (!clean || clean === '#') continue;
    if (clean.length > MAX_RULE_ITEM_LEN) throw new Error(`分组${label}单条不能超过 ${MAX_RULE_ITEM_LEN} 个字符：${clean}`);
    const key = kind === 'channel' ? normalizeChannelKey(clean) : clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  if (out.length > MAX_GROUP_RULES) throw new Error(`分组${label}最多配置 ${MAX_GROUP_RULES} 项`);
  return out;
}

function expandChannelKeys(values, channelLabels = {}) {
  const keys = new Set();
  const labelToSessions = new Map();
  for (const [sess, lbl] of Object.entries(channelLabels || {})) {
    const k = normalizeChannelKey(lbl);
    if (!k) continue;
    const arr = labelToSessions.get(k) || [];
    arr.push(sess);
    labelToSessions.set(k, arr);
  }
  const list = Array.isArray(values) ? values : [values];
  for (const v of list) {
    const s = String(v ?? '').trim();
    if (!s) continue;
    const k = normalizeChannelKey(s);
    if (k) keys.add(k);
    if (channelLabels[s]) {
      const lk = normalizeChannelKey(channelLabels[s]);
      if (lk) keys.add(lk);
    }
    const bareId = s.replace(/^discord:/i, '').replace(/^#/, '');
    if (/^\d{6,}$/.test(bareId)) {
      const fullSess = `discord:${bareId}`;
      keys.add(fullSess.toLowerCase());
      keys.add(bareId);
      if (channelLabels[fullSess]) {
        const lk = normalizeChannelKey(channelLabels[fullSess]);
        if (lk) keys.add(lk);
      }
    }
    const mappedSessions = labelToSessions.get(k) || [];
    for (const sess of mappedSessions) {
      keys.add(normalizeChannelKey(sess));
      const sid = sess.replace(/^discord:/i, '');
      if (sid) keys.add(sid.toLowerCase());
    }
  }
  return keys;
}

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
    const channels = normalizeGroupRuleList(g.channels, 'channel');
    const topics = normalizeGroupRuleList(g.topics, 'topic');
    const disabledPlatforms = normalizeDisabledPlatforms(g.disabledPlatforms);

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
      channels,
      topics,
      disabledPlatforms,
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

// 按「精确来源频道优先 → 题材关键词兜底 → 未命中返回 null」匹配默认发布分组
export function matchDefaultGroup(cfg = {}, { channel = '', session = '', topic = '', topics = [], title = '', why = '' } = {}, channelLabels = {}) {
  const list = activeGroups(cfg);
  if (!list.length) return null;

  // 合并 config.autoremake.channelLabels 与调用方传入的映射，避免只传两参时漏掉配置里的真实频道 ID
  const effectiveLabels = { ...(cfg?.autoremake?.channelLabels || {}), ...(channelLabels || {}) };

  // 1) 来源频道精确匹配（支持 #频道名、频道名、discord:ID 互通）
  const srcChannelKeys = expandChannelKeys([channel, session], effectiveLabels);
  if (srcChannelKeys.size) {
    for (const g of list) {
      for (const rawCh of g.channels || []) {
        const gKeys = expandChannelKeys([rawCh], effectiveLabels);
        for (const k of gKeys) {
          if (srcChannelKeys.has(k)) {
            return { group: g, matchedBy: 'channel', matchedValue: rawCh };
          }
        }
      }
    }
  }

  // 2) 题材关键词兜底：先匹配显式传入的题材标签，再从标题/说明里匹配；显式配置的 topics 优先于分组 content topic
  const srcTopics = normalizeGroupRuleList(Array.isArray(topics) && topics.length ? topics : topic, 'topic');
  const collectCandidates = (explicitOnly) => {
    const out = [];
    for (const g of list) {
      const terms = explicitOnly ? (g.topics || []) : (g.topic ? [g.topic] : []);
      for (const kw of terms) {
        const clean = String(kw || '').trim();
        if (!clean) continue;
        out.push({ group: g, kw: clean, low: clean.toLowerCase() });
      }
    }
    return out.sort((a, b) => b.low.length - a.low.length);
  };

  if (srcTopics.length) {
    const srcLow = srcTopics.map(x => x.toLowerCase());
    for (const explicitOnly of [true, false]) {
      const cands = collectCandidates(explicitOnly);
      // 精确匹配优先
      for (const c of cands) {
        if (srcLow.includes(c.low)) return { group: c.group, matchedBy: 'topic', matchedValue: c.kw };
      }
      // 包含匹配次之
      for (const c of cands) {
        if (c.low.length < MIN_TOPIC_SUBSTR_LEN) continue;
        if (srcLow.some(st => st.includes(c.low) || c.low.includes(st))) {
          return { group: c.group, matchedBy: 'topic', matchedValue: c.kw };
        }
      }
    }
  }

  const haystack = [topic, title, why].filter(Boolean).join(' ').toLowerCase();
  if (haystack.trim()) {
    for (const explicitOnly of [true, false]) {
      const cands = collectCandidates(explicitOnly);
      for (const c of cands) {
        if (c.low.length < MIN_TOPIC_SUBSTR_LEN) continue;
        if (haystack.includes(c.low)) {
          return { group: c.group, matchedBy: 'topic', matchedValue: c.kw };
        }
      }
    }
  }

  return null;
}

export function groupTargetIds(cfg = {}, groupOrSpec) {
  const g = typeof groupOrSpec === 'string' ? resolveGroup(cfg, groupOrSpec) : groupOrSpec;
  const activeSet = new Set(getTargets(cfg).map(t => t.id));
  const disabledPlats = new Set(g.disabledPlatforms || []);
  return (g.targetIds || []).filter(tid => activeSet.has(tid) && !disabledPlats.has(basePlatform(tid)));
}

export function applyGroupToPlatforms(cfg = {}, platforms = {}, groupSpec) {
  if (!groupSpec) return platforms;
  const group = resolveGroup(cfg, groupSpec);
  const out = { ...platforms };
  const open = new Set(getTargets(cfg).map(t => t.id));
  const disabledPlats = new Set(group.disabledPlatforms || []);
  for (const base of MATRIX_CORE_PLATFORMS) {
    const accId = group.accounts?.[base];
    const tid = accId ? (accId === 'default' ? base : `${base}@${accId}`) : '';
    if (out[tid] && !out[tid].skip && (disabledPlats.has(base) || !open.has(tid))) {
      out[tid] = { ...out[tid], skip: true };
    }
    if (!out[base] || out[base].skip) continue;
    // 这组没绑这个平台的号（例如「小商品带货」只有抖音），或这组暂不启用该平台：不落到默认号（借光）上
    if (!accId || disabledPlats.has(base)) { out[base] = { ...out[base], skip: true }; continue; }
    if (!open.has(tid)) { out[base] = { ...out[base], skip: true }; continue; }   // 这组没开这个平台（号在账号表里关了）：这条片不发到那里
    if (tid !== base && !out[tid]) {
      out[tid] = { ...out[base] };
      delete out[base];
    }
  }
  for (const plat of disabledPlats) {
    if (MATRIX_CORE_PLATFORMS.includes(plat)) continue;
    if (out[plat] && !out[plat].skip) out[plat] = { ...out[plat], skip: true };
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
    const disabledPlats = new Set(g.disabledPlatforms || []);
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
      const slotDisabled = disabledPlats.has(plat) || Boolean(h.disabled ?? !t);
      slots.push({
        platform: plat,
        platformName: PLATFORM_NAMES[plat] || plat,
        accountId: accId,
        targetId: tid,
        name: h.name || t?.name || (accId === 'default' ? PLATFORM_NAMES[plat] || plat : `${PLATFORM_NAMES[plat] || plat} · ${accId}`),
        nickname: h.nickname || t?.nickname || '',
        verifiedNickname: h.verifiedNickname || '',
        uid: t?.uid || '',
        loginState: slotDisabled ? '' : (h.state || ''),
        loginReason: slotDisabled ? '' : (h.reason || ''),
        loginDay: slotDisabled ? '' : (h.day || ''),
        disabled: slotDisabled,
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
      channels: g.channels,
      topics: g.topics,
      disabledPlatforms: g.disabledPlatforms || [],
      enabled: g.enabled,
      accounts: g.accounts,
      targetIds: slots.filter(s => !s.disabled).map(s => s.targetId),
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

export function planGroupProvision(cfg = {}, { id, name, topic = '', note = '', enabled = true, channels = [], topics = [], disabledPlatforms = null, enabledPlatforms = null } = {}) {
  const cleanId = String(id || '').trim();
  const cleanName = String(name || '').trim();
  if (!ID_RE.test(cleanId)) throw new Error('分组标识无效（只允许小写字母、数字、连字符和下划线）');
  if (!cleanName || cleanName.length > MAX_NAME_LEN) throw new Error('分组名称应为 1–40 个字符');
  const cleanChannels = normalizeGroupRuleList(channels, 'channel');
  const cleanTopics = normalizeGroupRuleList(topics, 'topic');
  let cleanDisabled = [];
  if (disabledPlatforms !== null && disabledPlatforms !== undefined) {
    cleanDisabled = normalizeDisabledPlatforms(disabledPlatforms);
  } else if (Array.isArray(enabledPlatforms)) {
    const enabledSet = new Set(enabledPlatforms);
    cleanDisabled = MATRIX_CORE_PLATFORMS.filter(p => !enabledSet.has(p));
  }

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
    ...(cleanDisabled.length ? { disabledPlatforms: cleanDisabled } : {}),
    ...(cleanChannels.length ? { channels: cleanChannels } : {}),
    ...(cleanTopics.length ? { topics: cleanTopics } : {}),
  };
  if (oldIdx >= 0) next.groups[oldIdx] = groupRow;
  else next.groups.push(groupRow);

  // 全量校验（端口/目录/账号/分组防冲突）
  groupsOf(next);
  return next;
}
