// 自动复刻流水线在 z家 里的入口：对标页一条作品一键建复刻任务 → 后台跑 pipeline/autoremake（拆解→规划→Muse 生产→质检重抽→剪辑→备好发布素材）
// → 停在「确认发布」等人点 → 点了登记进发布队列 → 发出去后第 1/3/7 天数据回到任务上（环 7 回流）。
// 用户 11-29「我最终的核心目标是做成一个自动拆解自动复刻自动优化自动剪辑自动发布的全流程」；设计 agents-demo/notes/auto-remake-pipeline-1129/design.md v2。
// 每条任务就是一个 pipeline 项目目录：project.json + artifacts/（各环产物）+ assets/，状态以 artifacts/state.json 为准，这里只记任务和进程。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { db, getEpisode, getMeta, setMeta } from './db.mjs';
import { config } from './feishu.mjs';
import { review, LESSONS_PATH } from './review.mjs';
import { activeGroups, resolveGroup, matchDefaultGroup, normalizeChannelValue, normalizeChannelKey, normalizeGroupRuleList } from './groups.mjs';
import { getTargets } from './targets.mjs';
import { bridgeConfigOf, readBridgeManagement, fetchBridgeJson, readJsonFile } from './bridge-client.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// 来源：流水线的环顺序和名字，同 pipeline/autoremake/core.py STAGES
export const STAGES = [['source', '选源'], ['breakdown', '拆解'], ['plan', '规划'], ['produce', '生产'], ['qa', '质检'], ['edit', '剪辑'], ['publish', '发布'], ['feedback', '回流']];
const STAGE_NAME = Object.fromEntries(STAGES);
// 来源：流水线 CLI 退出码（pipeline/README.md）：0 跑完、1 某环失败、2 预检 blocked、3 某环等人
const EXIT = { 0: ['done', '跑完了'], 1: ['failed', '有一环失败了'], 2: ['failed', '开跑前预检没过'] };
// 来源：复盘看第 1/3/7 天（review.mjs due）
const FEEDBACK_DAYS = [1, 3, 7];
// 来源：沿用 benchmark.mjs / traffic-alerts.mjs 的 DAY_MS，一整天的毫秒数
const DAY_MS = 864e5;
// 来源：流水线发布这一环只出这两家的文案（pipeline/autoremake/publish.py SECTION）
const PUB_PLATFORMS = ['douyin', 'xhs'];
// 来源：单张参考图上传上限 10 MiB（低于 Discord 与 MuseBridge 24 MiB 总上限，足够高清截图）
export const MAX_REF_BYTES = 10 * 1024 * 1024;
// 来源：单次意见最多附 9 张参考图，兼顾多图对比与频道附件发送体验
export const MAX_REFS_PER_FEEDBACK = 9;
// 来源：沿用 gateway.mjs 角色查询缓存，每 30 秒刷新一次 bothouse 角色与模型状态
const ROLES_CACHE_TTL_MS = 30 * 1000;
// 来源：沿用 ROLES_CACHE_TTL_MS 缓存策略，每 60 秒同步一次 bothouse 频道映射
const CHANNELS_CACHE_TTL_MS = 60 * 1000;
// 来源：常规 Discord 文字频道名长度上限与字符集（Discord 频道名不含空格和句子标点，实测本服频道 1–12 字）
const MAX_REGULAR_CHANNEL_NAME_LEN = 16;
const REGULAR_CHANNEL_NAME_RE = /^[\p{L}\p{N}_-]+$/u;
// 来源：沿用 discord.mjs 发送超时 30 秒
const DISPATCH_TIMEOUT_MS = 30 * 1000;
// 来源：pipeline/autoremake/core.py DELIVERY_MODES（preview 初版方向预览 / final 终版精修）
export const DELIVERY_MODES = ['preview', 'final'];
// 来源：复刻高频改法标签（换人、换背景、节奏、配音、服装、字幕、动作、花字）
export const CHANGE_TAG_PRESETS = ['换人', '换背景', '节奏快切', '重配音', '换服装', '去原片字幕', '保留原动作', '加花字贴纸', '整片喂Flow'];
// 整片直接喂 Flow 复刻：负责人拿原片在 Flow 里整条做，不走「拆镜→Muse/Flow 逐镜生产」的流水线。
// 建单时勾「整片喂Flow」标签，或负责人分工/导演备注里写明「直接把视频喂给 Flow」「走 Flow 复刻」都算。
export const ROUTE_FLOW_WHOLE = 'flow_whole';
const FLOW_WHOLE_RE = /(?:直接|整片|整条|原片|视频)[^。\n]{0,8}(?:喂|丢|扔|给|交)[^。\n]{0,4}flow|走\s*flow\s*复刻/i;
export function wantsFlowWhole({ changeTags = [], texts = [] } = {}) {
  if ((changeTags || []).some(t => String(t).replace(/\s+/g, '').toLowerCase() === '整片喂flow')) return true;
  return (texts || []).some(t => FLOW_WHOLE_RE.test(String(t || '')));
}
const FLOW_WHOLE_DETAIL = '整片直接喂 Flow 复刻，由负责人在 Flow 里做，不跑分镜流水线；做完登记成片';
const isFlowWhole = (proj) => proj?.remake_options?.route === ROUTE_FLOW_WHOLE;
// 来源：流水线与团队成员职责分工常用角色预设
export const OWNER_ROLE_PRESETS = ['整条跟进', '拆解与分镜', '首帧与生视频', '剪辑合片', '质检把关', '文案与发布'];
// 来源：短链跳转与标题预抓取短超时 4.5 秒，避免阻塞页面粘贴交互
const PARSE_TIMEOUT_MS = 4500;
// 来源：沿用 benchmark.mjs 短链跳转上限，最多跟 5 跳
const MAX_SHORT_REDIRECTS = 5;
// 来源：团队最多 8 个成员协作分工的实用上限
const MAX_ASSIGNMENTS = 8;
// 来源：读取 board.jsonl 末尾约 128 KiB 即可拿到近期记录里的 Discord guildId
const GUILD_SCAN_BYTES = 128 * 1024;
// 来源：自动识别已发布标题时，至少 4 个有效字符才做精确标题匹配，防止短词误判
const MIN_AUTO_TITLE_MATCH_LEN = 4;
// 来源：手动完成标识支持空（清除回自动）、done（已完成）、published（已发布）、active（手动恢复待处理）
export const MANUAL_COMPLETION_STATUSES = new Set(['', 'done', 'published', 'active']);
// 来源：常用发布/展示笔记与链接最大长度限制，避免脏长文本撑爆卡片
const MAX_MANUAL_NOTE_LEN = 300;
const MAX_MANUAL_BY_LEN = 60;
const LAST_DEFAULTS_META_KEY = 'remake:lastDefaults';

// 来源：本机 bothouse 已注册角色清单（/api/v1/roles 实测）；配色遵照用户 11-29 21:17 偏好（暖橙/钴蓝/青绿，不用紫色）
export const BOT_PROFILES = {
  cjiang: { project: 'cjiang', display: 'C酱', short: 'C', color: '#f97316', color2: '#f43f5e', defaultModel: 'claude-opus-5-5' },
  gjiang: { project: 'gjiang', display: '大豆包', short: '豆', color: '#2563eb', color2: '#0ea5e9', defaultModel: 'gemini-4-neon-high' },
  gge: { project: 'gge', display: 'G哥', short: 'G', color: '#059669', color2: '#14b8a6', defaultModel: 'xiao/gpt-6.1-sol' },
  deep: { project: 'deep', display: '肥鱼', short: '鱼', color: '#d97706', color2: '#ea580c', defaultModel: 'deepseek-v4.1-flash' },
  devin: { project: 'devin', display: 'devin', short: 'D', color: '#0284c7', color2: '#0369a1', defaultModel: 'swe-2-1-medium' },
  cursor: { project: 'cursor', display: 'Cursor', short: 'Cu', color: '#475569', color2: '#334155', defaultModel: 'grok-4.7' },
};
const BOT_ORDER = ['cjiang', 'gjiang', 'gge', 'deep', 'devin', 'cursor'];
// 来源：本服 BotHouse 真实 Discord 频道 ID 映射（/api/v1/projects/*/sessions 与 /api/v1/setup/discord/channels 实测，2026-12-02 核对）
export const DEFAULT_REMAKE_SESSION = 'discord:1577623734288650250';
export const DEFAULT_REMAKE_CHANNEL = '#复刻';
export const CHANNEL_LABELS = {
  'discord:1577623734288650250': '#复刻',
  'discord:1571341010225729617': '#宣传',
  'discord:1575406014088347759': '#擦边',
  'discord:1576632548283514922': '#宠物',
  'discord:1573738471820886016': '#带货',
  'discord:1571417792706777109': '#ai剧',
  'discord:1569342964713394216': '#社媒',
  'discord:1574368451563356273': '#知识',
  'discord:1573941731982844045': '#羊毛',
  'discord:1576434277053239396': '#创业',
};
// 来源：本服实际业务与内容产线频道建议
const SUGGESTED_CHANNELS = ['#复刻', '#宣传', '#擦边', '#宠物', '#带货', '#ai剧', '#社媒', '#知识'];
const SAFE_REF_ID = /^[a-zA-Z0-9._-]+$/;

let bridgeChannelsCache = { at: 0, map: {} };

function workspacesFileOf(cfg = config) {
  if (cfg.autoremake?.workspacesFile) return cfg.autoremake.workspacesFile;
  return path.join(bridgeConfigOf(cfg).bridgeHome, 'data', 'team_workspaces.json');
}

// 工作区频道（如 工作区20）映射回发起它的父业务频道（如 #擦边）；非工作区频道原样返回
export function resolveParentSession(session = '', cfg = config) {
  const raw = String(session || '').trim();
  if (!raw) return '';
  const bareId = raw.replace(/^discord:/i, '').replace(/^#/, '');
  if (!/^\d{6,}$/.test(bareId)) return raw;
  const canonical = `discord:${bareId}`;
  const explicitFile = cfg.autoremake?.workspacesFile;
  if (!explicitFile && (process.env.MAITIAN_SKIP_BRIDGE_CHANNELS === '1' || process.env.MAITIAN_SKIP_BRIDGE_ROLES === '1')) {
    return canonical;
  }
  const wsFile = workspacesFileOf(cfg);
  try {
    const doc = JSON.parse(fs.readFileSync(wsFile, 'utf8'));
    const parents = doc?.parents && typeof doc.parents === 'object' ? doc.parents : {};
    for (const [parentSess, items] of Object.entries(parents)) {
      if (!Array.isArray(items)) continue;
      if (items.some(item => String(item?.id || '').trim() === bareId)) {
        return parentSess;
      }
    }
  } catch {}
  return canonical;
}

export async function refreshBridgeChannels(cfg = config, { fetchFn = fetch, force = false } = {}) {
  if (!force && Date.now() - bridgeChannelsCache.at < CHANNELS_CACHE_TTL_MS && Object.keys(bridgeChannelsCache.map).length) {
    return bridgeChannelsCache.map;
  }
  const info = readBridgeManagement(cfg);
  if (!info || process.env.MAITIAN_SKIP_BRIDGE_CHANNELS === '1' || process.env.MAITIAN_SKIP_BRIDGE_ROLES === '1') {
    return bridgeChannelsCache.map;
  }
  const projects = [...new Set([cfg.discord?.project, 'cjiang', 'gjiang'].filter(Boolean))];
  const next = { ...bridgeChannelsCache.map };
  let updated = false;
  for (const proj of projects) {
    // 来源：沿用 fetchBridgeRoles 的本机回环接口短超时（1500ms）
    const res = await fetchBridgeJson(cfg, `/api/v1/projects/${encodeURIComponent(proj)}/sessions`, {
      baseUrl: info.url, token: info.token, timeoutMs: 1500, fetchFn,
    });
    const sessions = res.ok ? res.data?.data?.sessions : null;
    if (!Array.isArray(sessions)) continue;
    for (const s of sessions) {
      const sk = String(s?.session_key || '').trim();
      const cn = String(s?.chat_name || '').trim();
      if (!/^discord:\d{6,}$/.test(sk) || !cn) continue;
      if (/^(工作区|\d{6,}$)/.test(cn) || cn.length > MAX_REGULAR_CHANNEL_NAME_LEN || !REGULAR_CHANNEL_NAME_RE.test(cn)) continue;
      next[sk] = normalizeChannelValue(cn);
      updated = true;
    }
  }
  if (updated) bridgeChannelsCache = { at: Date.now(), map: next };
  return bridgeChannelsCache.map;
}

export function channelLabelMap(cfg = config) {
  return { ...CHANNEL_LABELS, ...bridgeChannelsCache.map, ...(cfg.autoremake?.channelLabels || {}) };
}

export function formatSourceChannel(channel = '', session = '', cfg = config) {
  const labels = channelLabelMap(cfg);
  const rawCh = String(channel || '').trim();
  const rawSess = String(session || '').trim();
  if (rawCh) {
    const resolvedCh = resolveParentSession(rawCh, cfg);
    if (labels[rawCh]) return labels[rawCh];
    if (labels[resolvedCh]) return labels[resolvedCh];
    const bareCh = rawCh.replace(/^discord:/i, '').replace(/^#/, '');
    if (/^\d{6,}$/.test(bareCh) && labels[`discord:${bareCh}`]) return labels[`discord:${bareCh}`];
    return normalizeChannelValue(rawCh);
  }
  if (rawSess) {
    const resolvedSess = resolveParentSession(rawSess, cfg);
    if (labels[rawSess]) return labels[rawSess];
    if (labels[resolvedSess]) return labels[resolvedSess];
    const bareSess = resolvedSess.replace(/^discord:/i, '').replace(/^#/, '');
    if (/^\d{6,}$/.test(bareSess) && labels[`discord:${bareSess}`]) return labels[`discord:${bareSess}`];
    return resolvedSess.startsWith('discord:') ? '#' + resolvedSess.slice('discord:'.length) : normalizeChannelValue(resolvedSess);
  }
  return '';
}

export function knownChannelsList(cfg = config) {
  return knownChannelOptions(cfg).map(x => x.label);
}

export function resolveChannelSession(rawChannelOrSession = '', cfg = config) {
  const raw = String(rawChannelOrSession || '').trim();
  if (!raw) return { session: '', channel: '' };
  const labels = channelLabelMap(cfg);
  const resolvedSess = resolveParentSession(raw, cfg);
  if (/^discord:\d{6,}$/i.test(resolvedSess)) {
    const canon = `discord:${resolvedSess.replace(/^discord:/i, '')}`;
    return { session: canon, channel: labels[canon] || formatSourceChannel(raw, canon, cfg) };
  }
  const bare = raw.replace(/^#/, '');
  if (/^\d{6,}$/.test(bare)) {
    const canon = `discord:${bare}`;
    return { session: canon, channel: labels[canon] || formatSourceChannel(canon, canon, cfg) };
  }
  const norm = normalizeChannelKey(raw);
  for (const [sess, lbl] of Object.entries(labels)) {
    if (normalizeChannelKey(lbl) === norm) {
      return { session: sess, channel: normalizeChannelValue(lbl) };
    }
  }
  return { session: '', channel: formatSourceChannel(raw, '', cfg) };
}

export function defaultRemakeTarget(cfg = config) {
  const rawSess = String(
    cfg.autoremake?.defaultReportSession
    || cfg.autoremake?.defaultSession
    || cfg.autoremake?.reportSession
    || cfg.autoremake?.owner?.session
    || ''
  ).trim();
  const rawCh = String(
    cfg.autoremake?.defaultReportChannel
    || cfg.autoremake?.defaultChannel
    || cfg.autoremake?.reportChannel
    || cfg.autoremake?.owner?.channel
    || ''
  ).trim();
  if (rawSess || rawCh) {
    const res = resolveChannelSession(rawSess || rawCh, cfg);
    const session = res.session || rawSess;
    const channel = res.channel || rawCh || formatSourceChannel('', session, cfg);
    return { session, channel, explicit: true };
  }
  const cfgLabels = cfg.autoremake?.channelLabels && typeof cfg.autoremake.channelLabels === 'object'
    ? cfg.autoremake.channelLabels : null;
  if (cfgLabels) {
    const hit = Object.entries(cfgLabels).find(([, lbl]) => normalizeChannelKey(lbl) === normalizeChannelKey(DEFAULT_REMAKE_CHANNEL));
    if (hit) return { session: hit[0], channel: normalizeChannelValue(hit[1]), explicit: true };
  }
  const fallbackSess = String(cfg.discord?.session || '').trim();
  if (fallbackSess) {
    const res = resolveChannelSession(fallbackSess, cfg);
    return { session: res.session || fallbackSess, channel: res.channel || formatSourceChannel('', fallbackSess, cfg), explicit: false };
  }
  return { session: DEFAULT_REMAKE_SESSION, channel: DEFAULT_REMAKE_CHANNEL, explicit: false };
}

export function knownChannelOptions(cfg = config) {
  const seen = new Set();
  const out = [];
  let groups = [];
  try { groups = activeGroups(cfg); } catch {}
  const matchGroupByCh = (label, sess) => {
    const lk = normalizeChannelKey(label);
    const sk = normalizeChannelKey(sess);
    const hit = groups.find(g => (g.channels || []).some(c => {
      const ck = normalizeChannelKey(c);
      return ck && (ck === lk || (sk && ck === sk));
    }));
    return hit ? { id: hit.id, name: hit.name } : null;
  };
  const push = (session, label) => {
    const cleanLabel = formatSourceChannel(label, session, cfg);
    if (!cleanLabel) return;
    const k = normalizeChannelKey(cleanLabel);
    if (!k) return;
    const cleanSession = /^discord:\d{6,}$/i.test(String(session || '').trim()) ? `discord:${String(session).trim().replace(/^discord:/i, '')}` : '';
    const prevIdx = out.findIndex(x => normalizeChannelKey(x.label) === k);
    if (prevIdx >= 0) {
      if (!out[prevIdx].session && cleanSession) {
        out[prevIdx].session = cleanSession;
        out[prevIdx].hasRealSession = true;
      }
      return;
    }
    seen.add(k);
    out.push({
      session: cleanSession,
      label: cleanLabel,
      hasRealSession: !!cleanSession,
      matchedGroup: matchGroupByCh(cleanLabel, cleanSession),
    });
  };
  const def = defaultRemakeTarget(cfg);
  if (def.explicit && (def.session || def.channel)) push(def.session, def.channel);
  const map = channelLabelMap(cfg);
  for (const [sess, lbl] of Object.entries(map)) push(sess, lbl);
  if (cfg.discord?.session) push(cfg.discord.session, map[cfg.discord.session] || formatSourceChannel('', cfg.discord.session, cfg));
  for (const g of groups) {
    for (const ch of g.channels || []) {
      const resolved = resolveChannelSession(ch, cfg);
      push(resolved.session, resolved.channel || ch);
    }
  }
  if (!out.length) {
    for (const ch of SUGGESTED_CHANNELS) push('', ch);
  }
  const defKey = normalizeChannelKey(def.channel || '');
  return out.map(item => ({
    ...item,
    isDefault: Boolean(defKey && normalizeChannelKey(item.label) === defKey),
  }));
}

function resolveTaskSource(proj = {}, cfg = config) {
  const src = proj?.source && typeof proj.source === 'object' ? proj.source : {};
  const rawSession = String(src.session || src.source_session || src.channel_id || '').trim();
  const rawChannel = String(src.channel || src.source_channel || src.channel_name || '').trim();
  const sourceChannel = formatSourceChannel(rawChannel, rawSession, cfg);
  const topicList = normalizeGroupRuleList(src.topics ?? src.topic ?? proj?.topic, 'topic');
  const sourceTopic = String(src.topic || proj?.topic || '').trim() || topicList.join('、');
  return {
    sourceChannel,
    sourceSession: rawSession,
    sourceTopic,
    sourceTopics: topicList,
  };
}

let rolesCache = { at: 0, map: {} };

async function fetchBridgeRoles(cfg = config) {
  if (Date.now() - rolesCache.at < ROLES_CACHE_TTL_MS && Object.keys(rolesCache.map).length) return rolesCache.map;
  // 隔离单测里通常不配 gateway 且不想等真实管理端口：没配置文件时直接返回空
  const info = readBridgeManagement(cfg);
  if (!info || process.env.MAITIAN_SKIP_BRIDGE_ROLES === '1') return rolesCache.map;
  // 来源：沿用 gateway.mjs 本机回环接口短超时（这里缩到 1500ms 避免拖慢复刻页）
  const res = await fetchBridgeJson(cfg, '/api/v1/roles', { baseUrl: info.url, token: info.token, timeoutMs: 1500 });
  const list = res.ok ? res.data?.data?.roles : null;
  if (Array.isArray(list)) {
    const m = {};
    for (const x of list) {
      if (!x?.name) continue;
      m[x.name] = {
        project: x.name,
        display: x.display_name || BOT_PROFILES[x.name]?.display || x.name,
        model: x.conversation_model || x.model || BOT_PROFILES[x.name]?.defaultModel || '',
        online: !!x.online,
        busy: !!x.busy,
      };
    }
    rolesCache = { at: Date.now(), map: m };
  }
  return rolesCache.map;
}

function botProfile(project, liveRoles = {}, extra = {}) {
  const key = String(project || '').trim();
  const base = BOT_PROFILES[key] || {
    project: key || 'bot',
    display: extra.display || key || 'AI',
    short: (extra.display || key || 'AI').slice(0, 1).toUpperCase(),
    color: '#2563eb',
    color2: '#0ea5e9',
    defaultModel: '',
  };
  const live = liveRoles[key] || {};
  return {
    project: base.project,
    display: extra.display || live.display || base.display,
    short: base.short,
    color: base.color,
    color2: base.color2,
    model: extra.model || live.model || base.defaultModel || '',
    online: live.online ?? null,
    busy: live.busy ?? false,
  };
}

function botList(liveRoles = {}, cfg = config) {
  const keys = [...new Set([...BOT_ORDER, ...Object.keys(liveRoles), cfg.discord?.project].filter(Boolean))];
  return keys.map(k => botProfile(k, liveRoles));
}

function resolveOwner(row, proj, liveRoles = {}, cfg = config) {
  const raw = proj?.owner && typeof proj.owner === 'object' ? proj.owner : {};
  const d = cfg.discord || {};
  const labels = channelLabelMap(cfg);
  const defTarget = defaultRemakeTarget(cfg);
  const project = raw.project || cfg.autoremake?.owner?.project || d.project || 'cjiang';
  const session = raw.session || proj?.report?.session || cfg.autoremake?.owner?.session || defTarget.session || d.session || '';
  const channel = raw.channel || proj?.report?.channel || cfg.autoremake?.owner?.channel || labels[session] || formatSourceChannel('', session, cfg) || defTarget.channel || '';
  const prof = botProfile(project, liveRoles, { display: raw.display, model: raw.model });
  return {
    ...prof,
    session,
    channel,
    role: String(raw.role || '').trim(),
    note: raw.note || '',
  };
}

function normalizeAssignments(rawList, primaryOwner = null, liveRoles = {}) {
  const arr = Array.isArray(rawList) ? rawList : [];
  const out = [];
  for (const item of arr) {
    if (!item || typeof item !== 'object') continue;
    const project = String(item.project || item.bot || '').trim();
    const role = String(item.role || '').trim();
    const note = String(item.note || '').trim();
    if (!project && !role && !note) continue;
    const prof = project ? botProfile(project, liveRoles, item) : { project: '', display: String(item.display || '').trim() || '待定', short: '?', color: '#64748b', color2: '#475569', model: '' };
    out.push({
      project: prof.project,
      display: prof.display,
      short: prof.short,
      color: prof.color,
      color2: prof.color2,
      model: prof.model,
      role: role || '协作跟进',
      note,
    });
    if (out.length >= MAX_ASSIGNMENTS) break;
  }
  if (!out.length && primaryOwner?.project && (primaryOwner.role || primaryOwner.note)) {
    out.push({
      project: primaryOwner.project,
      display: primaryOwner.display,
      short: primaryOwner.short,
      color: primaryOwner.color,
      color2: primaryOwner.color2,
      model: primaryOwner.model,
      role: primaryOwner.role || '整条跟进',
      note: primaryOwner.note || '',
    });
  }
  return out;
}

function resolveStageActor(key, stEntry, proj, owner) {
  if (stEntry?.actor) return { actor: stEntry.actor, model: stEntry.model || '' };
  const lead = owner?.display || 'AI';
  switch (key) {
    case 'source':
      return proj?.source?.picked_by === 'zjia'
        ? { actor: 'z家 / watchvid', model: '自动抓取' }
        : { actor: `${lead} · 选源`, model: '人工指定原片' };
    case 'breakdown':
      return proj?.breakdown?.rea_review_answers
        ? { actor: `${lead} + Muse`, model: `${owner?.model || 'AI'} / muse-chat` }
        : { actor: 'Muse 拆解', model: 'muse-chat + MediaPipe' };
    case 'plan':
      return { actor: `${lead} · 规划`, model: '动作表 + 规则' };
    case 'produce':
      return { actor: 'Muse 生产', model: 'muse-image + muse-video' };
    case 'qa':
      return { actor: '自动质检', model: 'SFace + MediaPipe' };
    case 'edit':
      return { actor: 'FFmpeg 剪辑', model: 'compile_timeline' };
    case 'publish':
      return { actor: 'Muse 文案 + z家', model: 'muse-chat + FFmpeg' };
    case 'feedback':
      return { actor: 'z家 回流', model: 'syncFeedback' };
    default:
      return { actor: lead, model: owner?.model || '' };
  }
}

const opt = () => config.autoremake || {};
// 来源：流水线依赖 mediapipe/opencv/rea-video 的虚拟环境，同 pipeline/autoremake/core.py VENV_PY
const python = () => opt().python || '/Users/xinyangzhai/agents-demo/notes/remake-oss-research-1129/.venv/bin/python';
// 人物设定、质检门槛、Muse 参数照这个模板项目（第一期黑猫定稿），新任务只换原片
const template = () => path.resolve(ROOT, opt().template || 'pipeline/projects/blackcat-1129.json');
const tasksDir = () => path.resolve(opt().root || path.join(path.dirname(path.resolve(process.env.MAITIAN_DB || path.join(ROOT, 'data/hub.db'))), 'autoremake'));

db.exec(`CREATE TABLE IF NOT EXISTS autoremake_tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, url TEXT, title TEXT, platform TEXT, post_id TEXT, project TEXT UNIQUE,
  state TEXT, detail TEXT, created_at TEXT, updated_at TEXT);
CREATE TABLE IF NOT EXISTS autoremake_feedback (task_id INTEGER, age INTEGER, platform TEXT, views INTEGER, likes INTEGER, comments INTEGER, favorites INTEGER, shares INTEGER,
  episode_id TEXT, collected_at TEXT, PRIMARY KEY (task_id, age, platform));`);

// 老库迁移：早期版本把 url 设为 UNIQUE，导致同一原片的新版本被 INSERT OR IGNORE 静默丢掉；迁移为按 project 唯一、url 建普通索引
function migrateAutoremakeTasksSchema() {
  const indexes = db.prepare("PRAGMA index_list('autoremake_tasks')").all();
  let urlUnique = false;
  let projectUnique = false;
  for (const idx of indexes) {
    if (!idx.unique) continue;
    const cols = db.prepare(`PRAGMA index_info(${JSON.stringify(idx.name)})`).all().map(c => c.name);
    if (cols.length === 1 && cols[0] === 'url') urlUnique = true;
    if (cols.length === 1 && cols[0] === 'project') projectUnique = true;
  }
  if (!urlUnique && projectUnique) {
    db.exec('CREATE INDEX IF NOT EXISTS idx_autoremake_tasks_url ON autoremake_tasks(url)');
    return;
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`CREATE TABLE autoremake_tasks_v2 (id INTEGER PRIMARY KEY AUTOINCREMENT, url TEXT, title TEXT, platform TEXT, post_id TEXT, project TEXT UNIQUE,
      state TEXT, detail TEXT, created_at TEXT, updated_at TEXT)`);
    db.exec(`INSERT INTO autoremake_tasks_v2 (id, url, title, platform, post_id, project, state, detail, created_at, updated_at)
      SELECT id, url, title, platform, post_id, project, state, detail, created_at, updated_at FROM autoremake_tasks`);
    db.exec('DROP TABLE autoremake_tasks');
    db.exec('ALTER TABLE autoremake_tasks_v2 RENAME TO autoremake_tasks');
    db.exec('CREATE INDEX IF NOT EXISTS idx_autoremake_tasks_url ON autoremake_tasks(url)');
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch {}
    throw e;
  }
}
migrateAutoremakeTasksSchema();
const autoremakeTaskCols = new Set(db.prepare("PRAGMA table_info('autoremake_tasks')").all().map(c => c.name));
for (const [col, type] of [['manual_status', 'TEXT'], ['manual_at', 'TEXT'], ['manual_note', 'TEXT'], ['manual_by', 'TEXT']]) {
  if (!autoremakeTaskCols.has(col)) db.exec(`ALTER TABLE autoremake_tasks ADD COLUMN ${col} ${type}`);
}
if (process.env.MAITIAN_NO_RESET_RUNNING !== '1') {
  db.prepare(`UPDATE autoremake_tasks SET state='failed', detail='z家 重启打断了，点「继续跑」接着跑' WHERE state='running'`).run();
}

const nowIso = () => new Date().toISOString();
const readJ = (f, d = null) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const writeJ = (f, v) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f + '.tmp', JSON.stringify(v, null, 1)); fs.renameSync(f + '.tmp', f); };
const setRow = (id, f) => { const k = Object.keys(f); db.prepare(`UPDATE autoremake_tasks SET ${k.map(x => x + '=?').join(', ')}, updated_at=? WHERE id=?`).run(...k.map(x => f[x]), nowIso(), id); };
const getRow = (id) => db.prepare('SELECT * FROM autoremake_tasks WHERE id=?').get(Number(id));
const projOf = (row) => readJ(row.project) || {};
const artOf = (row) => path.join(projOf(row).workdir || path.dirname(row.project || ''), 'artifacts');

const jobs = new Map();
export const autoremakeRunning = () => jobs.size > 0;
const children = new Map();
// z家 停的时候把在跑的流水线一起停掉：不然重启后任务被标成「打断了」，点「继续跑」会和旧进程同时往 Muse 交镜头、写同一份 state.json
export function stopAll(signal = 'SIGTERM') { for (const c of children.values()) { try { c.kill(signal); } catch {} } }
process.on('exit', () => stopAll());   // hub.mjs 的 shutdown 最后走 process.exit

export function normalizeSourceGroupKey(url = '', proj = {}, fallbackId = '') {
  const explicitKey = String(proj?.source?.group_key || '').trim();
  if (explicitKey) return explicitKey;
  const rawUrl = String(proj?.source?.url || url || '').trim();
  if (/^https?:\/\//i.test(rawUrl)) {
    try {
      const u = new URL(rawUrl);
      u.hash = '';
      const cleanPath = u.pathname.length > 1 ? u.pathname.replace(/\/+$/, '') : u.pathname;
      return `url:${u.protocol.toLowerCase()}//${u.host.toLowerCase()}${cleanPath}${u.search}`;
    } catch {
      return `url:${rawUrl.replace(/\/+$/, '')}`;
    }
  }
  if (/^file:\/\//i.test(rawUrl)) {
    return `file:${path.resolve(rawUrl.slice('file://'.length))}`;
  }
  const rawVideo = String(proj?.source?.video || '').trim();
  if (rawVideo) return `file:${path.resolve(rawVideo)}`;
  return fallbackId ? `task:${fallbackId}` : '';
}

// 按 state.json 各环真实状态与退出码推导任务状态：只有全部 8 环 completed 才算 done（跑完了），
// 若退出码 0 但全部环仍为 pending（例如假桩或空跑退出），标成 pending（未开始）而不是误报「跑完了」
export function deriveTaskState(st = {}, exitCode = 0, { hasVideo = false, mode = 'pipeline', signal = null } = {}) {
  const entries = STAGES.map(([k, name]) => ({
    key: k,
    name,
    status: st?.[k]?.status || 'pending',
    note: st?.[k]?.note || '',
  }));
  const failedStage = entries.find(s => s.status === 'failed');
  const waitingStage = entries.find(s => s.status === 'awaiting_human');
  const runningStage = entries.find(s => s.status === 'running');
  // 被信号停掉（负责人 kill、z家 停服）时 Node 给的退出码是 null：这是主动停止，不是某一环失败
  if ((exitCode === null || exitCode === undefined) && signal) {
    const at = runningStage || waitingStage;
    return { state: 'stopped', detail: `流水线被手动停止（${signal}）${at ? `：停在${at.name}` : ''}` };
  }
  if (exitCode !== 0) {
    const [state, what] = EXIT[exitCode] || ['failed', `退出码 ${exitCode}`];
    const at = failedStage || waitingStage;
    return { state, detail: at ? `${what}：${at.name}——${at.note || at.status}` : what };
  }
  if (failedStage) {
    return { state: 'failed', detail: `有一环失败了：${failedStage.name}——${failedStage.note || failedStage.status}` };
  }
  if (runningStage) {
    return { state: 'running', detail: `流水线在跑：${runningStage.name}${runningStage.note ? `——${runningStage.note}` : ''}` };
  }
  if (waitingStage) {
    return { state: 'waiting', detail: `等你：${waitingStage.name}——${waitingStage.note || waitingStage.status}` };
  }
  const completedCount = entries.filter(s => s.status === 'completed').length;
  if (completedCount === STAGES.length) {
    return { state: 'done', detail: '跑完了' };
  }
  if (completedCount > 0) {
    return { state: 'waiting', detail: `已完成 ${completedCount}/${STAGES.length} 环，点「继续跑」接着跑` };
  }
  if (mode === 'manual' && hasVideo) {
    return { state: 'waiting', detail: '成片已登记（非流水线），可直接在复刻页预览' };
  }
  return { state: 'pending', detail: '还没开始跑（各环仍未开始），点「继续跑」启动' };
}

const SHORT_LINK_HOSTS = new Set(['v.douyin.com', 'b23.tv', 'xhslink.com', 'youtu.be']);
const GENERIC_TITLES = /^(抖音-记录美好生活|抖音|小红书|哔哩哔哩|bilibili|YouTube|安全验证|验证码|访问受限|登录|Just a moment)/i;

export function extractVideoInput(rawInput = '') {
  const raw = String(rawInput || '').trim();
  const urlMatch = raw.match(/https?:\/\/[^\s，,。）】》"'<>]+/i);
  const url = urlMatch ? urlMatch[0].replace(/[，,。！!？?）)】》"']+$/, '') : '';
  let host = '';
  try { host = url ? new URL(url).hostname.toLowerCase() : ''; } catch {}
  let platform = null;
  let postId = null;
  if (/(?:^|\.)douyin\.com$|iesdouyin\.com$/i.test(host)) {
    platform = 'douyin';
    const m = url.match(/\/(?:video|note)\/(\d+)/) || url.match(/[?&](?:modal_id|aweme_id)=(\d+)/);
    if (m) postId = m[1];
  } else if (/(?:^|\.)bilibili\.com$|^b23\.tv$/i.test(host)) {
    platform = 'bilibili';
    const m = url.match(/\/video\/(BV[0-9A-Za-z]+|av\d+)/i);
    if (m) postId = m[1];
  } else if (/(?:^|\.)xiaohongshu\.com$|^xhslink\.com$/i.test(host)) {
    platform = 'xhs';
    const m = url.match(/\/(?:explore|discovery\/item)\/([0-9a-f]+)/i);
    if (m) postId = m[1];
  } else if (/(?:^|\.)youtube\.com$|^youtu\.be$/i.test(host)) {
    platform = 'youtube';
    const m = url.match(/(?:\/shorts\/|\/watch\?[^#]*v=|youtu\.be\/)([0-9A-Za-z_-]{6,})/);
    if (m) postId = m[1];
  }
  let titleHint = '';
  const bracketHit = raw.match(/看看【([^】]+)】/) || raw.match(/【([^】]+)】/);
  if (bracketHit) {
    titleHint = bracketHit[1].replace(/的作品$/, '').trim();
  } else if (urlMatch && urlMatch.index > 0) {
    const prefix = raw.slice(0, urlMatch.index)
      .replace(/^\s*[\d.]+\s*/, '')
      .replace(/复制打开抖音[^，,。:\n]*[，,。:\s]*/g, '')
      .replace(/打开抖音搜索[^，,。:\n]*[，,。:\s]*/g, '')
      .replace(/复制此链接[^，,。:\n]*[，,。:\s]*/g, '')
      .trim();
    if (prefix.length >= 2 && prefix.length <= 80 && !/^https?:/i.test(prefix)) titleHint = prefix;
  }
  return { raw, url, host, platform, postId, titleHint };
}

function canonicalizeVideoUrl(rawUrl = '') {
  const s = String(rawUrl || '').trim();
  if (!/^https?:\/\//i.test(s)) return s;
  try {
    const u = new URL(s);
    const h = u.hostname.toLowerCase();
    if (h.endsWith('douyin.com')) {
      const m = u.pathname.match(/\/(?:video|note)\/(\d+)/) || s.match(/[?&](?:modal_id|aweme_id)=(\d+)/);
      if (m) return `https://www.douyin.com/video/${m[1]}`;
    }
    if (h.endsWith('bilibili.com')) {
      const m = u.pathname.match(/\/video\/(BV[0-9A-Za-z]+|av\d+)/i);
      if (m) return `https://www.bilibili.com/video/${m[1]}`;
    }
    if (h === 'youtu.be') {
      const id = u.pathname.replace(/^\/+/, '');
      if (id) return `https://www.youtube.com/watch?v=${id}`;
    }
    u.hash = '';
    const keepParams = new URLSearchParams();
    for (const k of ['v', 'modal_id']) {
      if (u.searchParams.has(k)) keepParams.set(k, u.searchParams.get(k));
    }
    const qs = keepParams.toString();
    return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '') || '/'}${qs ? '?' + qs : ''}`;
  } catch {
    return s;
  }
}

export function findDuplicateTasks({ url = '', canonicalUrl = '', platform = null, postId = null } = {}) {
  const rows = db.prepare('SELECT id, url, title, platform, post_id, project, state, detail, created_at FROM autoremake_tasks ORDER BY id DESC').all();
  const keys = new Set([url, canonicalUrl, normalizeSourceGroupKey(url), normalizeSourceGroupKey(canonicalUrl)].filter(Boolean));
  const out = [];
  for (const r of rows) {
    const pj = projOf(r);
    const rowCanon = canonicalizeVideoUrl(r.url || '');
    const rowGroupKey = normalizeSourceGroupKey(r.url, pj, r.id);
    const hitUrl = keys.has(r.url) || (rowCanon && keys.has(rowCanon)) || (rowGroupKey && keys.has(rowGroupKey));
    const hitPost = !!(postId && r.post_id && String(r.post_id) === String(postId) && (!platform || !r.platform || r.platform === platform));
    if (hitUrl || hitPost) {
      out.push({
        id: r.id,
        title: r.title || pj.source?.title || pj.name || `复刻任务 #${r.id}`,
        versionLabel: String(pj.version_label || pj.name || `#${r.id}`),
        url: r.url,
        state: r.state,
        detail: r.detail || '',
        created_at: r.created_at,
      });
    }
  }
  return out;
}

export async function inspectRemakeInput(rawInput = '', { cfg = config, fetchFn = fetch, resolveRedirect = true, fetchMeta = true } = {}) {
  const parsed = extractVideoInput(rawInput);
  if (!parsed.url) throw new Error('没找到视频链接：请粘贴抖音分享口令或视频链接');
  let resolvedUrl = parsed.url;
  let host = parsed.host;
  if (resolveRedirect && SHORT_LINK_HOSTS.has(host)) {
    let cur = resolvedUrl;
    for (let i = 0; i < MAX_SHORT_REDIRECTS && cur; i++) {
      try {
        const r = await fetchFn(cur, { redirect: 'manual', signal: AbortSignal.timeout(PARSE_TIMEOUT_MS), headers: { 'user-agent': 'Mozilla/5.0' } });
        const loc = r.headers?.get?.('location');
        if (!loc) break;
        cur = new URL(loc, cur).href;
        resolvedUrl = cur;
        try { host = new URL(cur).hostname.toLowerCase(); } catch {}
        if (!SHORT_LINK_HOSTS.has(host)) break;
      } catch {
        break;
      }
    }
  }
  const reparsed = extractVideoInput(resolvedUrl);
  // 若短链被拦截或失效重定向到平台首页（无路径/无作品 ID），保留原始短链不误改为首页 URL
  let effectiveResolved = resolvedUrl;
  try {
    const ru = new URL(resolvedUrl);
    if ((ru.pathname === '/' || !ru.pathname) && !reparsed.postId && resolvedUrl !== parsed.url) {
      effectiveResolved = parsed.url;
    }
  } catch {}
  const finalParsed = extractVideoInput(effectiveResolved);
  const platform = finalParsed.platform || parsed.platform;
  const postId = finalParsed.postId || parsed.postId;
  const canonicalUrl = canonicalizeVideoUrl(effectiveResolved);
  const duplicates = findDuplicateTasks({ url: parsed.url, canonicalUrl, platform, postId });

  let title = '';
  let author = '';
  let metaStatus = 'pending_fetch';
  // 先查本地对标作品与拆解库（秒级命中、零风险）
  try {
    const bp = (platform && postId && db.prepare('SELECT title, url FROM bench_posts WHERE platform=? AND post_id=?').get(platform, postId))
      || db.prepare('SELECT title, url FROM bench_posts WHERE url=? OR url=?').get(parsed.url, canonicalUrl);
    if (bp?.title) {
      title = String(bp.title).trim();
      metaStatus = 'resolved';
    }
    if (!title) {
      const bd = db.prepare('SELECT title, owner FROM bench_breakdowns WHERE url=? OR url=?').get(parsed.url, canonicalUrl);
      if (bd?.title) {
        title = String(bd.title).trim();
        author = String(bd.owner || '').trim();
        metaStatus = 'resolved';
      }
    }
  } catch {}

  if (!title && fetchMeta && !SHORT_LINK_HOSTS.has(host)) {
    try {
      const r = await fetchFn(canonicalUrl, { signal: AbortSignal.timeout(PARSE_TIMEOUT_MS), headers: { 'user-agent': 'Mozilla/5.0' } });
      if (r.ok) {
        const html = (await r.text()).slice(0, 65536); // 来源：只读网页头部 <head> 内的 title/meta，64 KiB 足够且免占内存
        const og = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i)?.[1]
          || html.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1] || '';
        const cleanTitle = og.replace(/\s*-\s*(抖音|小红书|哔哩哔哩|YouTube)\s*$/i, '').trim();
        if (cleanTitle && !GENERIC_TITLES.test(cleanTitle)) {
          title = cleanTitle;
          metaStatus = 'resolved';
        }
      }
    } catch {}
  }
  if (!title && parsed.titleHint) {
    title = parsed.titleHint;
    metaStatus = 'partial';
  }
  const matchedGroup = matchDefaultGroup(cfg, { title }, channelLabelMap(cfg));
  const metaNote = metaStatus === 'resolved'
    ? '已自动识别作品标题'
    : metaStatus === 'partial'
      ? '已从分享口令提取链接与标题线索，完整视频信息将在启动后由 watchvid 自动抓取'
      : '链接已提取（抖音反爬/需专用环境抓取）；当前标为「待抓取」，启动后由 watchvid 自动下片并识别标题与作者';

  return {
    url: parsed.url,
    resolvedUrl,
    canonicalUrl,
    platform,
    postId,
    title,
    titleHint: parsed.titleHint,
    author,
    metaStatus,
    metaNote,
    duplicates,
    matchedGroup: matchedGroup ? { id: matchedGroup.group.id, name: matchedGroup.group.name } : null,
  };
}

function defaultNotesRoot(cfg = config) {
  if (cfg.autoremake?.notesRoot) return path.resolve(cfg.autoremake.notesRoot);
  const sibling = path.resolve(ROOT, '..', 'agents-demo', 'notes');
  if (fs.existsSync(sibling)) return sibling;
  return path.join(os.homedir(), 'agents-demo', 'notes');
}

export function listCharacterPresets(cfg = config) {
  if (Array.isArray(cfg.autoremake?.characterPresets)) {
    return cfg.autoremake.characterPresets
      .filter(p => p && p.id && p.name)
      .map(p => {
        const face = p.face_ref && fs.existsSync(p.face_ref) ? p.face_ref : '';
        const turn = p.turnaround && fs.existsSync(p.turnaround) ? p.turnaround : '';
        return {
          id: String(p.id),
          name: String(p.name),
          sourceLabel: String(p.sourceLabel || '配置预设'),
          face_ref: face,
          turnaround: turn,
          face_anchor: String(p.face_anchor || ''),
          wardrobe: String(p.wardrobe || ''),
          hasFaceRef: !!face,
          hasTurnaround: !!turn,
          thumbUrl: (face || turn) ? `/api/autoremake/ip-thumb?id=${encodeURIComponent(p.id)}` : '',
        };
      });
  }
  if (process.env.MAITIAN_SKIP_DEFAULT_CHARACTERS === '1') return [];
  const notesDir = defaultNotesRoot(cfg);
  const candidates = [
    {
      id: 'blackcat-sailor',
      name: '黑猫水手服（模板默认）',
      sourceLabel: 'blackcat-1129 定稿',
      face_ref: path.join(notesDir, 'blackcat-remake-1129/char/人物_无表情脸部特写_锁脸.png'),
      turnaround: path.join(notesDir, 'blackcat-remake-1129/char/角色三视图_无表情_锁脸.png'),
      face_anchor: '精致窄脸小V轮廓、小V尖下巴、小巧挺直的细鼻梁、柔和清纯眼唇淡妆、深棕黑长发、三七分空气刘海',
      wardrobe: '黑色水手服上衣配白色领线、黑色百褶短裙、黑色过膝袜、黑色厚底鞋、黑色猫耳发箍、黑色项圈',
    },
    {
      id: 'greyeye-fair',
      name: '灰瞳白皮（三视图）',
      sourceLabel: 'greyeye-turnaround-1130',
      face_ref: path.join(notesDir, 'greyeye-turnaround-1130/脸部特写_灰瞳白皮_锁脸.png'),
      turnaround: path.join(notesDir, 'greyeye-turnaround-1130/三视图_灰瞳白皮_全身.png'),
      face_anchor: '灰瞳白皮、冷清精致五官、长发',
      wardrobe: '米色罗纹针织V领短袖上衣、黑色高腰包臀短裙、赤脚',
    },
    {
      id: 'xiaomao',
      name: '小毛（整图三视图）',
      sourceLabel: 'xiaomao-turnaround-1201',
      face_ref: path.join(notesDir, 'xiaomao-turnaround-1201/小毛三视图_整图.png'),
      turnaround: path.join(notesDir, 'xiaomao-turnaround-1201/小毛三视图_整图.png'),
      face_anchor: '圆润鹅蛋脸、浅棕灰圆眸配细眼线与卧蚕、微圆鼻头、自然浅暖白皮肤、黑色长发挽脑后低丸子头配薄碎空气刘海',
      wardrobe: '深墨绿色吊带背心（浅粉色细肩带、V领饰两层米白蕾丝花边与小粉蝴蝶结）、细银色碎钻项链、黑色直筒长裤、黑色平底单鞋',
    },
  ];
  // 扫描 pipeline/projects/*.json 里已登记的真实角色设定
  try {
    const pdir = path.join(ROOT, 'pipeline', 'projects');
    if (fs.existsSync(pdir)) {
      for (const f of fs.readdirSync(pdir).sort()) {
        if (!f.endsWith('.json')) continue;
        const doc = readJ(path.join(pdir, f));
        const ch = doc?.character;
        if (!ch || typeof ch !== 'object') continue;
        const face = ch.face_ref && fs.existsSync(ch.face_ref) ? ch.face_ref : '';
        const turn = ch.turnaround && fs.existsSync(ch.turnaround) ? ch.turnaround : '';
        if (!face && !turn) continue;
        const already = candidates.some(c => (face && c.face_ref === face) || (turn && c.turnaround === turn));
        if (already) continue;
        const baseId = path.basename(f, '.json').replace(/[^a-z0-9_-]+/gi, '-').toLowerCase();
        candidates.push({
          id: baseId,
          name: String(doc.title || doc.name || baseId),
          sourceLabel: f,
          face_ref: face,
          turnaround: turn,
          face_anchor: String(ch.face_anchor || ''),
          wardrobe: String(ch.wardrobe || ''),
        });
      }
    }
  } catch {}
  return candidates
    .map(c => {
      const face = c.face_ref && fs.existsSync(c.face_ref) ? c.face_ref : '';
      const turn = c.turnaround && fs.existsSync(c.turnaround) ? c.turnaround : '';
      if (!face && !turn) return null;
      return {
        id: c.id,
        name: c.name,
        sourceLabel: c.sourceLabel,
        face_ref: face,
        turnaround: turn,
        face_anchor: c.face_anchor || '',
        wardrobe: c.wardrobe || '',
        hasFaceRef: !!face,
        hasTurnaround: !!turn,
        thumbUrl: `/api/autoremake/ip-thumb?id=${encodeURIComponent(c.id)}`,
      };
    })
    .filter(Boolean);
}

export function characterPresetThumb(presetId, cfg = config) {
  const id = String(presetId || '').trim();
  if (!id) return null;
  const hit = listCharacterPresets(cfg).find(p => p.id === id);
  const file = hit ? (hit.face_ref || hit.turnaround) : '';
  if (!file || !fs.existsSync(file)) return null;
  const mime = MIME_BY_EXT[path.extname(file).toLowerCase()] || 'image/png';
  return { file, type: mime };
}

export function readRemakeDefaults(cfg = config) {
  const defTarget = defaultRemakeTarget(cfg);
  let parsed = {};
  try {
    const raw = getMeta(LAST_DEFAULTS_META_KEY);
    if (raw) {
      const p = JSON.parse(raw);
      if (p && typeof p === 'object') parsed = p;
    }
  } catch {}
  if (defTarget.explicit && defTarget.session && parsed.defaultAckSession !== defTarget.session) {
    const migrated = {
      ...parsed,
      reportChannel: defTarget.channel,
      reportSession: defTarget.session,
      defaultAckSession: defTarget.session,
    };
    try { setMeta(LAST_DEFAULTS_META_KEY, JSON.stringify(migrated)); } catch {}
    return migrated;
  }
  return parsed;
}

function saveRemakeDefaults(patch = {}, cfg = config) {
  const cur = readRemakeDefaults(cfg);
  const defTarget = defaultRemakeTarget(cfg);
  const next = { ...cur };
  for (const [k, v] of Object.entries(patch)) {
    if (v !== undefined && v !== null && String(v).trim() !== '') next[k] = v;
  }
  if (defTarget.explicit && defTarget.session) next.defaultAckSession = defTarget.session;
  try { setMeta(LAST_DEFAULTS_META_KEY, JSON.stringify(next)); } catch {}
  return next;
}

let cachedGuildId = '';
export function discordGuildIdOf(cfg = config) {
  if (cfg.autoremake?.discordGuildId) return String(cfg.autoremake.discordGuildId).trim();
  if (cachedGuildId) return cachedGuildId;
  try {
    const bf = bridgeConfigOf(cfg).boardFile;
    if (bf && fs.existsSync(bf)) {
      const size = fs.statSync(bf).size;
      if (!size) return '';
      const len = Math.min(size, GUILD_SCAN_BYTES);
      const fd = fs.openSync(bf, 'r');
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      fs.closeSync(fd);
      const m = buf.toString('utf8').match(/https:\/\/discord\.com\/channels\/(\d{6,})\/\d{6,}/);
      if (m) {
        cachedGuildId = m[1];
        return cachedGuildId;
      }
    }
  } catch {}
  return '';
}

export function buildDiscordChannelUrl(session = '', explicitUrl = '', cfg = config) {
  const ex = String(explicitUrl || '').trim();
  if (/^https?:\/\/(?:www\.|ptb\.|canary\.)?discord(?:app)?\.com\/channels\//i.test(ex)) return ex;
  const m = String(session || '').trim().match(/^discord:(\d{6,})$/i);
  if (!m) return '';
  const guildId = discordGuildIdOf(cfg);
  return guildId ? `https://discord.com/channels/${guildId}/${m[1]}` : '';
}

// 建任务：写一份 project.json（原片换成这条作品，其余照模板），按「显式指定 → 来源频道 → 题材关键词」自动填目标分组，默认马上开跑（传 noRun: true 仅建单不启子进程）
export function createTask({
  url = '', rawInput = '', title = '', platform = null, postId = null, why = '', stats = null, owner = '', lead = null,
  group = '', sourceChannel = '', source_channel = '', channel = '',
  sourceSession = '', source_session = '', session = '', topic = '', topics = null,
  reportChannel = '', reportSession = '',
  deliveryMode = '', delivery_mode = '',
  characterPreset = '', character = null,
  changeTags = null, note = '',
  ownerRole = '', ownerNote = '', assignments = null,
  notifyOwner = undefined, rememberDefaults = undefined,
  newVersion = false, versionLabel = '', versionNote = '',
}, deps = {}) {
  const cfg = deps.cfg || config;
  const parsedInput = extractVideoInput(url || rawInput);
  url = parsedInput.url;
  if (!/^https?:\/\//.test(url)) throw new Error('要一条作品链接');
  platform = platform || parsedInput.platform || null;
  postId = postId || parsedInput.postId || null;
  title = String(title || '').trim() || parsedInput.titleHint || '';

  const allowNewVersion = deps.newVersion === true || Boolean(newVersion);
  if (!allowNewVersion) {
    const old = db.prepare('SELECT * FROM autoremake_tasks WHERE url=? ORDER BY id DESC').get(url)
      || findDuplicateTasks({ url, canonicalUrl: canonicalizeVideoUrl(url), platform, postId })[0];
    if (old) {
      const fullOld = old.project ? old : getRow(old.id);
      const oldPj = projOf(fullOld);
      const oldSrc = resolveTaskSource(oldPj, cfg);
      return {
        ...fullOld,
        group: oldPj.publish?.group || null,
        groupSource: oldPj.publish?.group_source || '',
        groupMatched: oldPj.publish?.group_matched || '',
        sourceChannel: oldSrc.sourceChannel,
        sourceSession: oldSrc.sourceSession,
        existed: true,
      };
    }
  }
  const tpl = readJ(template());
  if (!tpl) throw new Error('读不到复刻模板项目：' + template());
  const rawInputSession = String(reportSession || sourceSession || source_session || session || (lead && typeof lead === 'object' ? lead.session : '') || '').trim();
  const rawInputChannel = String(reportChannel || sourceChannel || source_channel || channel || (lead && typeof lead === 'object' ? lead.channel : '') || '').trim();
  const chFromSess = resolveChannelSession(rawInputSession, cfg);
  const chFromName = resolveChannelSession(rawInputChannel, cfg);
  const resolvedSession = chFromSess.session || chFromName.session || resolveParentSession(rawInputSession, cfg);
  const resolvedChannel = formatSourceChannel(rawInputChannel || chFromSess.channel, resolvedSession, cfg);
  const cleanTopics = normalizeGroupRuleList(topics ?? topic, 'topic');
  const cleanTopic = String(topic || '').trim() || cleanTopics.join('、');

  const basePublish = { ...(tpl.publish || {}) };
  delete basePublish.group;
  delete basePublish.group_source;
  delete basePublish.group_matched;
  const cleanGroupSpec = String(group || '').trim();
  if (cleanGroupSpec) {
    const g = resolveGroup(cfg, cleanGroupSpec);
    basePublish.group = g.id;
    basePublish.group_source = 'explicit';
    basePublish.group_matched = g.name;
  } else {
    const hit = matchDefaultGroup(cfg, {
      channel: resolvedChannel,
      session: resolvedSession,
      topic: cleanTopic,
      topics: cleanTopics,
      title,
      why,
    }, channelLabelMap(cfg));
    if (hit) {
      basePublish.group = hit.group.id;
      basePublish.group_source = hit.matchedBy === 'channel' ? 'auto_channel' : 'auto_topic';
      basePublish.group_matched = hit.matchedValue;
    }
  }

  const cleanMode = String(deliveryMode || delivery_mode || '').trim();
  const resolvedMode = DELIVERY_MODES.includes(cleanMode) ? cleanMode : (tpl.delivery_mode || 'preview');
  const cleanTags = [...new Set((Array.isArray(changeTags) ? changeTags : []).map(x => String(x || '').trim()).filter(Boolean))];
  const cleanNote = String(note || versionNote || '').trim();

  const liveRoles = deps.liveRoles || rolesCache.map;
  const ownerKey = typeof owner === 'string' ? owner.trim() : '';
  const leadInput = lead || (ownerKey && (BOT_PROFILES[ownerKey] || liveRoles[ownerKey]) ? ownerKey : null);
  const ownerCfg = leadInput && typeof leadInput === 'object'
    ? { ...botProfile(leadInput.project || cfg.discord?.project || 'cjiang', liveRoles, leadInput), session: leadInput.session || '', channel: leadInput.channel || '' }
    : (typeof leadInput === 'string' && leadInput.trim())
      ? { ...botProfile(leadInput.trim(), liveRoles), session: '', channel: '' }
      : resolveOwner(null, {}, liveRoles, cfg);
  const cleanOwnerRole = String(ownerRole || (leadInput && typeof leadInput === 'object' ? leadInput.role : '') || '').trim();
  const cleanOwnerNote = String(ownerNote || (leadInput && typeof leadInput === 'object' ? leadInput.note : '') || '').trim();
  const defTarget = defaultRemakeTarget(cfg);
  const useRemakeDefault = !resolvedSession && !resolvedChannel && defTarget.explicit && Boolean(defTarget.session || defTarget.channel);
  const effectiveReportSession = resolvedSession || ownerCfg.session || (useRemakeDefault ? defTarget.session : '');
  const effectiveReportChannel = resolvedChannel || ownerCfg.channel || (useRemakeDefault ? defTarget.channel : '');
  const finalOwner = {
    project: ownerCfg.project,
    display: ownerCfg.display,
    model: ownerCfg.model,
    session: effectiveReportSession,
    channel: effectiveReportChannel,
    ...(cleanOwnerRole ? { role: cleanOwnerRole } : {}),
    ...(cleanOwnerNote ? { note: cleanOwnerNote } : {}),
  };
  const finalAssignments = normalizeAssignments(assignments, finalOwner, liveRoles);

  const presetId = String(characterPreset || '').trim();
  const presetHit = presetId ? listCharacterPresets(cfg).find(p => p.id === presetId) : null;
  let finalCharacter = keepCharacterOf(tpl, character, presetHit);

  const reportUrl = buildDiscordChannelUrl(effectiveReportSession, '', cfg);
  const shouldDispatch = (notifyOwner === true) || (notifyOwner !== false && Boolean(reportChannel || reportSession || useRemakeDefault || cleanTags.length || finalAssignments.length || cleanOwnerRole));
  const reportObj = {
    channel: effectiveReportChannel,
    session: effectiveReportSession,
    url: reportUrl,
    status: shouldDispatch ? 'pending' : 'none',
    last_at: '',
    error: '',
  };

  const flowWhole = wantsFlowWhole({ changeTags: cleanTags, texts: [cleanNote, cleanOwnerNote, ...finalAssignments.map(a => a.note)] });
  const noRun = deps.noRun === true || flowWhole;
  const initState = noRun ? 'pending' : 'running';
  const initDetail = flowWhole ? FLOW_WHOLE_DETAIL : noRun ? '已建任务，点「继续跑」启动' : '建好了，准备下原片';
  const r = db.prepare('INSERT INTO autoremake_tasks (url, title, platform, post_id, state, detail, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(url, title, platform, postId, initState, initDetail, nowIso(), nowIso());
  const id = Number(r.lastInsertRowid), name = `remake-${id}`, dir = path.join(tasksDir(), name);
  const keep = Object.fromEntries(Object.entries(tpl).filter(([k]) => !['name', 'workdir', 'source', 'breakdown', 'tone_override', '_tone_source', 'owner', 'character'].includes(k)));
  const composedWhy = String(why || '').trim()
    || [resolvedChannel ? `${resolvedChannel} 发起复刻` : 'z家 复刻页新建', cleanTags.length ? `改法：${cleanTags.join('、')}` : '', cleanNote].filter(Boolean).join(' · ');

  const sourceObj = {
    url, title, platform, post_id: postId, owner: leadInput ? '' : owner, stats,
    picked_by: (resolvedChannel || resolvedSession) ? 'channel' : 'zjia',
    why: composedWhy,
    ...(resolvedChannel ? { channel: resolvedChannel } : {}),
    ...(resolvedSession ? { session: resolvedSession } : {}),
    ...(rawInputSession && rawInputSession !== resolvedSession ? { workspace_session: rawInputSession } : {}),
    ...(cleanTopic ? { topic: cleanTopic } : {}),
    ...(cleanTopics.length ? { topics: cleanTopics } : {}),
  };
  const project = {
    ...keep,
    name,
    workdir: dir,
    delivery_mode: resolvedMode,
    ...(finalCharacter ? { character: finalCharacter } : {}),
    ...(String(versionLabel || '').trim() ? { version_label: String(versionLabel).trim() } : {}),
    ...(cleanNote ? { version_note: cleanNote } : {}),
    owner: finalOwner,
    ...(finalAssignments.length ? { assignments: finalAssignments } : {}),
    report: reportObj,
    remake_options: {
      delivery_mode: resolvedMode,
      change_tags: cleanTags,
      note: cleanNote,
      ...(flowWhole ? { route: ROUTE_FLOW_WHOLE } : {}),
      character_preset: presetHit ? presetHit.id : '',
      character_name: presetHit ? presetHit.name : '',
    },
    source: sourceObj,
    breakdown: {},
    publish: basePublish,
    _template: template(),
  };
  writeJ(path.join(dir, 'project.json'), project);
  setRow(id, { project: path.join(dir, 'project.json') });

  if (rememberDefaults !== false && (reportObj.session || reportObj.channel || leadInput)) {
    saveRemakeDefaults({
      reportChannel: reportObj.channel,
      reportSession: reportObj.session,
      owner: finalOwner.project,
      ownerRole: cleanOwnerRole || '整条跟进',
      deliveryMode: resolvedMode,
    }, cfg);
  }

  let started = null;
  if (!noRun) started = start(id, [], deps);
  let dispatchPromise = null;
  if (shouldDispatch && process.env.MAITIAN_SKIP_BRIDGE_DISPATCH !== '1') {
    dispatchPromise = dispatchTaskNotification(id, { kind: 'create', notifyOwner: notifyOwner !== false }, deps).catch(() => null);
  }
  const created = getRow(id);
  return {
    ...created,
    ...(started?.job ? { job: started.job } : {}),
    ...(dispatchPromise ? { dispatchJob: dispatchPromise } : {}),
    group: basePublish.group || null,
    groupSource: basePublish.group_source || '',
    groupMatched: basePublish.group_matched || '',
    sourceChannel: resolvedChannel,
    sourceSession: resolvedSession,
    reportChannel: reportObj.channel,
    reportSession: reportObj.session,
    report: reportObj,
    owner: finalOwner,
    assignments: finalAssignments,
    deliveryMode: resolvedMode,
    characterPreset: presetHit ? presetHit.id : '',
  };
}

function keepCharacterOf(tpl, customCharacter, presetHit) {
  if (presetHit) {
    return {
      preset_id: presetHit.id,
      preset_name: presetHit.name,
      face_ref: String(presetHit.face_ref || ''),
      turnaround: String(presetHit.turnaround || ''),
      face_anchor: String(presetHit.face_anchor || ''),
      wardrobe: String(presetHit.wardrobe || ''),
    };
  }
  if (customCharacter && typeof customCharacter === 'object') {
    return { ...(tpl.character || {}), ...customCharacter };
  }
  return tpl.character ? { ...tpl.character } : undefined;
}

const VALID_TASK_STATES = new Set(['pending', 'running', 'waiting', 'done', 'failed', 'stopped']);

function applyProjectMetaPatch(pj, opts = {}, cfg = config) {
  const next = {
    ...pj,
    source: { ...(pj.source || {}) },
    publish: { ...(pj.publish || {}) },
  };
  let changed = false;
  const rawInputSession = String(opts.sourceSession || opts.source_session || opts.session || (opts.lead && typeof opts.lead === 'object' ? opts.lead.session : '') || '').trim();
  const resolvedSession = rawInputSession ? resolveParentSession(rawInputSession, cfg) : '';
  const rawChannel = String(opts.sourceChannel || opts.source_channel || opts.channel || (opts.lead && typeof opts.lead === 'object' ? opts.lead.channel : '') || '').trim();
  const resolvedChannel = (rawChannel || resolvedSession) ? formatSourceChannel(rawChannel, resolvedSession, cfg) : '';
  const cleanTopics = normalizeGroupRuleList(opts.topics ?? opts.topic, 'topic');
  const cleanTopic = String(opts.topic || '').trim() || cleanTopics.join('、');

  if (resolvedChannel && (!next.source.channel || opts.forceChannel)) {
    next.source.channel = resolvedChannel;
    changed = true;
  }
  if (resolvedSession && (!next.source.session || opts.forceChannel)) {
    next.source.session = resolvedSession;
    if (rawInputSession && rawInputSession !== resolvedSession) next.source.workspace_session = rawInputSession;
    changed = true;
  }
  if (cleanTopic && !next.source.topic) {
    next.source.topic = cleanTopic;
    changed = true;
  }
  if (cleanTopics.length && !(next.source.topics || []).length) {
    next.source.topics = cleanTopics;
    changed = true;
  }
  if (opts.versionLabel && String(opts.versionLabel).trim() && next.version_label !== String(opts.versionLabel).trim()) {
    next.version_label = String(opts.versionLabel).trim();
    changed = true;
  }
  if (opts.versionNote && String(opts.versionNote).trim() && next.version_note !== String(opts.versionNote).trim()) {
    next.version_note = String(opts.versionNote).trim();
    changed = true;
  }
  if (opts.outputs && typeof opts.outputs === 'object') {
    const nextOutputs = { ...(next.outputs || {}) };
    for (const [k, v] of Object.entries(opts.outputs)) {
      if (v === undefined || v === null || v === '') continue;
      const val = k === 'cloud_hq' ? String(v).trim() : path.resolve(String(v));
      if (nextOutputs[k] !== val) {
        nextOutputs[k] = val;
        changed = true;
      }
    }
    if (Object.keys(nextOutputs).length) next.outputs = nextOutputs;
  }
  if (opts.lead && (!next.owner?.project || opts.forceLead)) {
    const leadObj = typeof opts.lead === 'object'
      ? { ...botProfile(opts.lead.project || cfg.discord?.project || 'cjiang', rolesCache.map, opts.lead), session: opts.lead.session || '', channel: opts.lead.channel || '' }
      : { ...botProfile(String(opts.lead).trim(), rolesCache.map), session: '', channel: '' };
    next.owner = {
      ...(next.owner || {}),
      project: leadObj.project,
      display: leadObj.display,
      model: leadObj.model,
      session: resolvedSession || leadObj.session || next.owner?.session || '',
      channel: resolvedChannel || leadObj.channel || next.owner?.channel || '',
    };
    changed = true;
  }

  const cleanGroupSpec = String(opts.group || '').trim();
  if (cleanGroupSpec) {
    const g = resolveGroup(cfg, cleanGroupSpec);
    if (next.publish.group !== g.id) {
      next.publish.group = g.id;
      next.publish.group_source = 'explicit';
      next.publish.group_matched = g.name;
      changed = true;
    }
  } else if (!next.publish.group && opts.autoGroup !== false) {
    const srcNow = resolveTaskSource(next, cfg);
    if (srcNow.sourceChannel || srcNow.sourceSession || srcNow.sourceTopic || srcNow.sourceTopics.length) {
      const hit = matchDefaultGroup(cfg, {
        channel: srcNow.sourceChannel,
        session: srcNow.sourceSession,
        topic: srcNow.sourceTopic,
        topics: srcNow.sourceTopics,
        title: String(opts.title || next.source?.title || next.name || ''),
        why: String(next.source?.why || ''),
      }, channelLabelMap(cfg));
      if (hit) {
        next.publish.group = hit.group.id;
        next.publish.group_source = hit.matchedBy === 'channel' ? 'auto_channel' : 'auto_topic';
        next.publish.group_matched = hit.matchedValue;
        changed = true;
      }
    }
  }
  return { next, changed };
}

// 登记或同步一个命令行/流水线复刻项目：按 project.json 路径区分（同一原片多版本不互相覆盖），不重跑
export function adoptTask(projectFile, opts = {}) {
  const file = path.resolve(projectFile);
  let pj = readJ(file);
  if (!pj?.workdir) throw new Error('不是流水线项目：' + file);
  const hasMetaOpts = !!(opts && typeof opts === 'object' && Object.keys(opts).some(k =>
    ['sourceChannel', 'source_channel', 'channel', 'sourceSession', 'source_session', 'session',
      'topic', 'topics', 'group', 'lead', 'versionLabel', 'versionNote', 'outputs', 'autoGroup'].includes(k)));
  if (hasMetaOpts) {
    const patched = applyProjectMetaPatch(pj, opts, config);
    if (patched.changed) {
      writeJ(file, patched.next);
      pj = patched.next;
    }
  }
  const brief = readJ(path.join(pj.workdir, 'artifacts', 'research_brief.json'), {}) || {};
  const rawUrl = String(pj.source?.url || brief.url || '').trim();
  const rawVideo = String(pj.source?.video || brief.video || '').trim();
  const url = rawUrl || (rawVideo ? 'file://' + path.resolve(rawVideo) : 'file://' + file);
  const st = readJ(path.join(pj.workdir, 'artifacts', 'state.json'), {}).stages || {};
  const tempRow = { project: file };
  const hasVideo = !!(resolveOutputFile(pj, 'final') || resolveOutputFile(pj, 'hq'));
  const derived = deriveTaskState(st, 0, { hasVideo, mode: pj.mode || 'pipeline' });
  const nextState = VALID_TASK_STATES.has(opts?.state) ? opts.state : derived.state;
  const nextDetail = String(opts?.detail || '').trim() || derived.detail;
  const computedTitle = String(opts?.title || pj.source?.title || brief.title || pj.title || pj.source?.why || pj.name || path.basename(file, '.json')).trim();
  const platform = pj.source?.platform || brief.platform || null;
  const postId = pj.source?.post_id || brief.post_id || null;

  let existing = db.prepare('SELECT * FROM autoremake_tasks WHERE project=?').get(file);
  let existed = false;
  let id;
  if (existing) {
    existed = true;
    id = existing.id;
    const finalTitle = opts?.title ? computedTitle : (existing.title || computedTitle);
    db.prepare('UPDATE autoremake_tasks SET url=?, title=?, platform=?, post_id=?, state=?, detail=?, updated_at=? WHERE id=?')
      .run(url, finalTitle, platform ?? existing.platform, postId ?? existing.post_id, nextState, nextDetail, nowIso(), id);
  } else {
    const r = db.prepare('INSERT INTO autoremake_tasks (url, title, platform, post_id, project, state, detail, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(url, computedTitle, platform, postId, file, nextState, nextDetail, nowIso(), nowIso());
    id = Number(r.lastInsertRowid);
  }
  const row = getRow(id);
  const srcInfo = resolveTaskSource(pj, config);
  return {
    ...row,
    existed,
    group: pj.publish?.group || null,
    groupSource: pj.publish?.group_source || '',
    groupMatched: pj.publish?.group_matched || '',
    sourceChannel: srcInfo.sourceChannel,
    sourceSession: srcInfo.sourceSession,
  };
}

function safeSlug(s = '') {
  const cleaned = String(s || '').trim().toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return cleaned || `manual-${Date.now()}`;
}

// 非流水线复刻登记入口：为未走 pipeline/autoremake 的复刻生成轻量 project.json 并登记进 z家「复刻」页，不重跑、不发布
export function registerRemake({
  name = '', url = '', sourceVideo = '', video = '', hqVideo = '', cloudHq = '',
  cover = '', compare = '', qaSheet = '',
  title = '', versionLabel = '', versionNote = '', why = '',
  platform = null, postId = null,
  sourceChannel = '', source_channel = '', channel = '',
  sourceSession = '', source_session = '', session = '',
  topic = '', topics = null, group = '', lead = null,
  workdir = '', projectFile = '', state = '', detail = '',
} = {}) {
  const finalPath = video ? path.resolve(String(video)) : '';
  const hqPath = hqVideo ? path.resolve(String(hqVideo)) : '';
  if (!finalPath && !hqPath) throw new Error('非流水线复刻登记至少需要一个成片文件（--video 或 --hq）');
  if (finalPath && !fs.existsSync(finalPath)) throw new Error('找不到成片文件：' + finalPath);
  if (hqPath && !fs.existsSync(hqPath)) throw new Error('找不到高清成片文件：' + hqPath);

  const coverPath = cover ? path.resolve(String(cover)) : '';
  const comparePath = compare ? path.resolve(String(compare)) : '';
  const qaSheetPath = qaSheet ? path.resolve(String(qaSheet)) : '';
  const srcVideoPath = sourceVideo ? path.resolve(String(sourceVideo)) : '';

  const slug = safeSlug(name || title || path.basename(finalPath || hqPath, path.extname(finalPath || hqPath)));
  const resolvedProjectFile = projectFile
    ? path.resolve(String(projectFile))
    : path.join(workdir ? path.resolve(String(workdir)) : path.join(tasksDir(), `manual-${slug}`), 'project.json');
  const existingPj = readJ(resolvedProjectFile, null) || {};
  const resolvedWorkdir = workdir
    ? path.resolve(String(workdir))
    : (existingPj.workdir ? path.resolve(existingPj.workdir) : path.dirname(resolvedProjectFile));

  fs.mkdirSync(path.join(resolvedWorkdir, 'artifacts'), { recursive: true });
  const basePj = {
    ...existingPj,
    name: String(name || existingPj.name || slug).trim(),
    workdir: resolvedWorkdir,
    mode: existingPj.mode || 'manual',
    ...(String(title || '').trim() ? { title: String(title).trim() } : {}),
    ...(String(versionLabel || '').trim() ? { version_label: String(versionLabel).trim() } : {}),
    ...(String(versionNote || '').trim() ? { version_note: String(versionNote).trim() } : {}),
    source: {
      ...(existingPj.source || {}),
      ...(String(url || '').trim() ? { url: String(url).trim() } : {}),
      ...(srcVideoPath ? { video: srcVideoPath } : {}),
      ...(String(title || '').trim() ? { title: String(title).trim() } : {}),
      ...(platform ? { platform } : {}),
      ...(postId ? { post_id: postId } : {}),
      ...(String(why || versionNote || '').trim() ? { why: String(why || versionNote).trim() } : {}),
      picked_by: existingPj.source?.picked_by || 'manual',
    },
    outputs: {
      ...(existingPj.outputs || {}),
      ...(finalPath ? { final: finalPath } : {}),
      ...(hqPath ? { hq: hqPath } : {}),
      ...(String(cloudHq || '').trim() ? { cloud_hq: String(cloudHq).trim() } : {}),
      ...(coverPath && fs.existsSync(coverPath) ? { cover: coverPath } : {}),
      ...(comparePath && fs.existsSync(comparePath) ? { compare: comparePath } : {}),
      ...(qaSheetPath && fs.existsSync(qaSheetPath) ? { qa_sheet: qaSheetPath } : {}),
    },
    publish: { ...(existingPj.publish || {}) },
  };
  writeJ(resolvedProjectFile, basePj);

  const stateFile = path.join(resolvedWorkdir, 'artifacts', 'state.json');
  if (!fs.existsSync(stateFile)) {
    const ts = nowIso();
    writeJ(stateFile, {
      project: basePj.name,
      stages: {
        source: { status: 'completed', note: '非流水线复刻已登记', updated: ts, actor: '手工 / 脚本复刻', model: '' },
        edit: { status: 'completed', note: '成片已就绪', updated: ts, actor: '手工 / 脚本剪辑', model: '' },
        publish: { status: 'awaiting_human', note: '成片已就绪，停在发布前等待审看', updated: ts, actor: 'z家 复刻展示', model: '' },
      },
    });
  }

  return adoptTask(resolvedProjectFile, {
    title,
    versionLabel,
    versionNote,
    sourceChannel,
    source_channel,
    channel,
    sourceSession,
    source_session,
    session,
    topic,
    topics,
    group,
    lead,
    state,
    detail: detail || (hqPath ? '非流水线成片与 1080p 高清版已登记，可直接播放（未发布）' : '非流水线成片已登记，可直接播放（未发布）'),
    autoGroup: true,
  });
}

// 后台跑流水线（从断点续跑）；extra 例如 ['--redo','qa']
export function start(id, extra = [], { spawnFn = spawn, execFileFn, dispatchFn, broadcastOnExit = true } = {}) {
  const row = getRow(id);
  if (!row) throw new Error('没有这条复刻任务');
  if (jobs.has(row.id)) return row;
  const proj = projOf(row), log = path.join(proj.workdir, 'run.log');
  if (isFlowWhole(proj)) {   // 整片喂 Flow 的单不起分镜流水线，成片由负责人做完后登记
    setRow(row.id, { state: 'pending', detail: FLOW_WHOLE_DETAIL });
    return getRow(row.id);
  }
  fs.mkdirSync(proj.workdir, { recursive: true });
  const out = fs.openSync(log, 'a');
  const modeArgs = (proj.delivery_mode && DELIVERY_MODES.includes(proj.delivery_mode) && !extra.includes('--mode'))
    ? ['--mode', proj.delivery_mode]
    : [];
  setRow(row.id, { state: 'running', detail: '流水线在跑' });
  const child = spawnFn(python(), ['-m', 'autoremake', 'run', row.project, ...modeArgs, ...extra], { cwd: path.join(ROOT, 'pipeline'), stdio: ['ignore', out, out], env: { ...process.env, PYTHONUNBUFFERED: '1' } });
  fs.closeSync(out);
  children.set(row.id, child);
  const done = new Promise((ok) => {
    child.on('error', (e) => { setRow(row.id, { state: 'failed', detail: '起不来：' + e.message }); ok(); });
    child.on('exit', async (code, signal) => {
      const st = readJ(path.join(artOf(row), 'state.json'), {}).stages || {};
      const derived = deriveTaskState(st, code, { signal });
      setRow(row.id, { state: derived.state, detail: derived.detail });
      const latestProj = projOf(row);
      if (broadcastOnExit && latestProj?.report?.session && process.env.MAITIAN_SKIP_BRIDGE_DISPATCH !== '1') {
        const hasRealCli = dispatchFn || execFileFn || (config.discord?.cli && fs.existsSync(config.discord.cli));
        if (hasRealCli) {
          await dispatchTaskNotification(row.id, { kind: 'progress', derived, notifyOwner: false }, { execFileFn, dispatchFn }).catch(() => null);
        }
      }
      ok();
    });
  }).finally(() => { jobs.delete(row.id); children.delete(row.id); });
  jobs.set(row.id, done);
  return { ...row, job: done };
}

function buildTaskNotificationMessage(row, proj, { kind = 'create', derived = null, cfg = config } = {}) {
  const modeLabel = proj.delivery_mode === 'final' ? '终版精修' : '初版预览';
  const owner = resolveOwner(row, proj, rolesCache.map, cfg);
  const assigns = normalizeAssignments(proj.assignments, owner, rolesCache.map);
  const opts = proj.remake_options || {};
  const tags = Array.isArray(opts.change_tags) ? opts.change_tags : [];
  const note = String(opts.note || proj.version_note || '').trim();
  const title = row.title || proj.source?.title || proj.name || `复刻任务 #${row.id}`;
  if (kind === 'progress' && derived) {
    const icon = derived.state === 'done' ? '✅' : derived.state === 'waiting' ? '⏳' : derived.state === 'failed' ? '❌' : derived.state === 'stopped' ? '⏹️' : '🔄';
    const lines = [
      `${icon} z家复刻进度 · #${row.id}「${title}」（${modeLabel}）`,
      `- 状态：${derived.detail}`,
      `- 负责人：${owner.display}${owner.role ? `（${owner.role}）` : ''}`,
    ];
    if (derived.state === 'waiting') lines.push('- 请在 z家 复刻页审看粗剪/成片或点击「确认发布」');
    return lines.join('\n');
  }
  const lines = [
    `🎬 新建 z家 复刻任务 · #${row.id}「${title}」`,
    `- 原片链接：${row.url}`,
    `- 复刻档位：${modeLabel}${proj.character?.preset_name ? ` · IP/三视图：${proj.character.preset_name}` : ''}`,
    `- 主负责人：${owner.display}${owner.role ? `（${owner.role}）` : ''}${owner.note ? ` — ${owner.note}` : ''}`,
  ];
  if (assigns.length > 1 || (assigns.length === 1 && assigns[0].project !== owner.project)) {
    lines.push(`- 协作分工：${assigns.map(a => `${a.display}（${a.role}${a.note ? '：' + a.note : ''}）`).join('；')}`);
  }
  if (tags.length) lines.push(`- 改法标签：${tags.join('、')}`);
  if (note) lines.push(`- 导演备注：${note}`);
  lines.push(`- 项目文件：${row.project}`);
  return lines.join('\n');
}

function buildOwnerWakePrompt(row, proj, { cfg = config } = {}) {
  const owner = resolveOwner(row, proj, rolesCache.map, cfg);
  const assigns = normalizeAssignments(proj.assignments, owner, rolesCache.map);
  const opts = proj.remake_options || {};
  const tags = Array.isArray(opts.change_tags) ? opts.change_tags : [];
  const note = String(opts.note || proj.version_note || '').trim();
  const modeLabel = proj.delivery_mode === 'final' ? '终版精修 (final)' : '初版方向预览 (preview)';
  const lines = [
    `【z家复刻任务派发 · #${row.id}】`,
    `用户在 z家 复刻页发起并分配给你负责这条复刻任务：`,
    `- 标题：${row.title || proj.source?.title || proj.name || `#${row.id}`}`,
    `- 原片链接：${row.url}`,
    `- 播报频道：${proj.report?.channel || owner.channel || ''}（${proj.report?.session || owner.session || ''}）`,
    `- 你的分工：${owner.role || '整条跟进'}${owner.note ? `（${owner.note}）` : ''}`,
    `- 复刻档位：${modeLabel}`,
  ];
  if (proj.character?.preset_name || proj.character?.turnaround || proj.character?.face_ref) {
    lines.push(`- 关联 IP / 三视图：${proj.character.preset_name || '已配置角色'}（face_ref=${proj.character.face_ref || '无'}，turnaround=${proj.character.turnaround || '无'}）`);
  }
  if (tags.length) lines.push(`- 改法标签：${tags.join('、')}`);
  if (note) lines.push(`- 备注要求：${note}`);
  if (assigns.length) lines.push(`- 团队分工：${assigns.map(a => `${a.display}：${a.role}${a.note ? `（${a.note}）` : ''}`).join('；')}`);
  lines.push(`- 项目配置：${row.project}`);
  lines.push('请按守则与分工跟进，并在播报频道同步进度。');
  return lines.join('\n');
}

export async function dispatchTaskNotification(id, { kind = 'create', derived = null, notifyOwner = true } = {}, deps = {}) {
  const cfg = deps.cfg || config;
  const row = getRow(id);
  if (!row) throw new Error('没有这条复刻任务');
  const proj = projOf(row);
  const d = cfg.discord || {};
  const defTarget = defaultRemakeTarget(cfg);
  const session = proj.report?.session || proj.owner?.session || proj.source?.session || defTarget.session || d.session || '';
  const channel = proj.report?.channel || formatSourceChannel('', session, cfg) || defTarget.channel || '';
  const defaultUrl = buildDiscordChannelUrl(session, proj.report?.url || '', cfg);
  if (deps.dispatchFn) {
    const out = await deps.dispatchFn({ row, proj, kind, derived, session, channel, notifyOwner }, { cfg });
    const nextReport = {
      ...(proj.report || {}),
      channel,
      session,
      url: buildDiscordChannelUrl(session, out?.url || out?.threadUrl || defaultUrl, cfg),
      status: out?.status || (out?.ok === false ? 'failed' : 'dispatched'),
      last_at: nowIso(),
      error: out?.error || '',
    };
    writeJ(row.project, { ...proj, report: nextReport });
    return nextReport;
  }
  const execFileFn = deps.execFileFn || execFile;
  if (!d.cli || !session) {
    const nextReport = {
      ...(proj.report || {}),
      channel,
      session,
      url: defaultUrl,
      status: 'failed',
      last_at: nowIso(),
      error: !d.cli ? '还没配置 bothouse 桥命令（config.discord.cli）' : '未指定播报频道会话 ID',
    };
    writeJ(row.project, { ...proj, report: nextReport });
    return nextReport;
  }
  const senderProject = d.project || proj.owner?.project || 'cjiang';
  const baseFlag = d.dataDir ? ['--data-dir', d.dataDir] : [];
  const msg = buildTaskNotificationMessage(row, proj, { kind, derived, cfg });
  const sendArgs = ['send', '-p', senderProject, '-s', session, ...baseFlag, '-m', msg];
  const rSend = await runCli(execFileFn, d.cli, sendArgs);
  const urlFromOut = (rSend.out.match(/https:\/\/discord\.com\/channels\/\d+\/\d+(?:\/\d+)?/) || [])[0] || '';
  let ownerWakeOk = true;
  let ownerError = '';
  if (notifyOwner && rSend.ok) {
    const ownerProj = proj.owner?.project || senderProject;
    const prompt = buildOwnerWakePrompt(row, proj, { cfg });
    const timerArgs = [
      'timer', 'add', '-p', ownerProj, '-s', session, ...baseFlag,
      '--delay', '2s', '--silent', '--inject-if-busy',
      '--desc', `z家复刻任务 #${row.id}（${proj.owner?.role || '负责人'}）`,
      '--prompt', prompt,
    ];
    const rTimer = await runCli(execFileFn, d.cli, timerArgs);
    if (!rTimer.ok) {
      ownerWakeOk = false;
      ownerError = rTimer.error || '唤醒负责人失败';
    }
  }
  const ok = rSend.ok && ownerWakeOk;
  const nextReport = {
    ...(proj.report || {}),
    channel,
    session,
    url: buildDiscordChannelUrl(session, urlFromOut || defaultUrl, cfg),
    status: ok ? 'dispatched' : 'failed',
    last_at: nowIso(),
    error: rSend.ok ? ownerError : (rSend.error || '发送频道播报失败'),
  };
  writeJ(row.project, { ...proj, report: nextReport });
  return nextReport;
}

export async function retryTask(id, { rerun = true, redispatch = true, notifyOwner = true } = {}, deps = {}) {
  const row = getRow(id);
  if (!row) throw new Error('没有这条复刻任务');
  let started = null;
  if (rerun && !jobs.has(row.id) && row.state !== 'running') {
    started = start(row.id, [], deps);
  }
  let report = projOf(row).report || null;
  if (redispatch && process.env.MAITIAN_SKIP_BRIDGE_DISPATCH !== '1') {
    report = await dispatchTaskNotification(row.id, { kind: 'retry', notifyOwner }, deps);
  }
  return { ok: true, id: row.id, started: !!started, report };
}

export function assignTask({ id, owner = '', ownerRole = '', ownerNote = '', assignments = null, reportChannel = '', reportSession = '' }, deps = {}) {
  const cfg = deps.cfg || config;
  const liveRoles = deps.liveRoles || rolesCache.map;
  const row = getRow(id);
  if (!row) throw new Error('没有这条复刻任务');
  const pj = projOf(row);
  const next = { ...pj, source: { ...(pj.source || {}) } };
  if (reportChannel || reportSession) {
    const chFromSess = resolveChannelSession(reportSession, cfg);
    const chFromName = resolveChannelSession(reportChannel, cfg);
    const resolvedSess = chFromSess.session || chFromName.session || pj.report?.session || pj.owner?.session || '';
    const resolvedCh = formatSourceChannel(reportChannel || chFromSess.channel, resolvedSess, cfg);
    next.report = {
      ...(pj.report || {}),
      channel: resolvedCh,
      session: resolvedSess,
      url: buildDiscordChannelUrl(resolvedSess, '', cfg),
    };
    if (resolvedCh) next.source.channel = resolvedCh;
    if (resolvedSess) next.source.session = resolvedSess;
  }
  const baseOwner = resolveOwner(row, next, liveRoles, cfg);
  const nextProjId = String(owner || baseOwner.project).trim();
  const prof = botProfile(nextProjId, liveRoles);
  next.owner = {
    ...(pj.owner || {}),
    project: prof.project,
    display: prof.display,
    model: prof.model,
    session: next.report?.session || baseOwner.session,
    channel: next.report?.channel || baseOwner.channel,
    role: ownerRole !== undefined ? String(ownerRole).trim() : (pj.owner?.role || ''),
    note: ownerNote !== undefined ? String(ownerNote).trim() : (pj.owner?.note || ''),
  };
  if (Array.isArray(assignments)) {
    next.assignments = normalizeAssignments(assignments, next.owner, liveRoles);
  }
  writeJ(row.project, next);
  return { owner: next.owner, assignments: next.assignments || [], report: next.report || null };
}

// 选发到哪个分组：只写进这条任务的 project.json（publish.group），不开跑；点「确认发布」续跑时发布这一环按这个分组出发布工程（文案沿用）
export function setGroup(id, group) {
  const row = getRow(id);
  if (!row) throw new Error('没有这条复刻任务');
  if (jobs.has(row.id)) throw new Error('流水线正在跑，等它停下再选');
  const art = artOf(row), plan = readJ(path.join(art, 'publish_plan.json')), confirm = readJ(path.join(art, 'publish_confirm.json'));
  if (readJ(path.join(art, 'publish_log.json'))?.episode_id || (plan?.final_sha && confirm?.final_sha === plan.final_sha && confirm?.group)) throw new Error('已经确认发布了，不能再换分组');
  const pj = projOf(row);
  const clean = String(group ?? '').trim();
  if (!clean) {
    const nextPub = { ...(pj.publish || {}) };
    delete nextPub.group;
    delete nextPub.group_source;
    delete nextPub.group_matched;
    writeJ(row.project, { ...pj, publish: nextPub });
    return null;
  }
  const g = resolveGroup(config, clean);
  const nextPub = { ...(pj.publish || {}), group: g.id, group_source: 'manual' };
  delete nextPub.group_matched;
  writeJ(row.project, { ...pj, publish: nextPub });
  return g;
}

// 确认发布：只认当前这版成片、这版文案和选好的分组（换了要重新确认），然后续跑——环 6 登记进 z家 发布队列
export function confirmPublish(id, by = 'z家', deps = {}) {
  const row = getRow(id);
  if (!row) throw new Error('没有这条复刻任务');
  const plan = readJ(path.join(artOf(row), 'publish_plan.json'));
  if (!plan?.final_sha) throw new Error('发布素材还没备好，等流水线跑到「发布」');
  const group = projOf(row).publish?.group;
  if (!group) throw new Error('先选发到哪个分组再确认');
  resolveGroup(config, group);   // 分组被删或停用了就报错，不往别的号发
  writeJ(path.join(artOf(row), 'publish_confirm.json'), { by, at: nowIso(), final_sha: plan.final_sha, made_at: plan.made_at, group });
  return start(row.id, [], deps);
}

// 手动标记/取消复刻任务的完成或已发布标识：写库持久化，不覆盖流水线 state.json
export function markTask(id, { status = '', note = '', by = '用户' } = {}) {
  const row = getRow(id);
  if (!row) throw new Error('没有这条复刻任务');
  const cleanStatus = String(status ?? '').trim();
  if (!MANUAL_COMPLETION_STATUSES.has(cleanStatus)) throw new Error('无效的完成标识状态：' + cleanStatus);
  const cleanNote = String(note ?? '').trim().slice(0, MAX_MANUAL_NOTE_LEN);
  const cleanBy = String(by ?? '用户').trim().slice(0, MAX_MANUAL_BY_LEN) || '用户';
  const ts = cleanStatus ? nowIso() : null;
  db.prepare('UPDATE autoremake_tasks SET manual_status=?, manual_at=?, manual_note=?, manual_by=?, updated_at=? WHERE id=?')
    .run(cleanStatus || null, ts, cleanStatus ? cleanNote : null, cleanStatus ? cleanBy : null, nowIso(), row.id);
  return view(getRow(row.id));
}

export function markTasksBatch(ids = [], { status = '', note = '', by = '用户' } = {}) {
  if (!Array.isArray(ids)) throw new Error('任务列表格式不对');
  const cleanIds = [...new Set(ids.map(x => Number(x)).filter(x => Number.isInteger(x) && x > 0))];
  if (!cleanIds.length) throw new Error('请先选择至少一条复刻任务');
  const cleanStatus = String(status ?? '').trim();
  if (!MANUAL_COMPLETION_STATUSES.has(cleanStatus)) throw new Error('无效的完成标识状态：' + cleanStatus);
  const cleanNote = String(note ?? '').trim().slice(0, MAX_MANUAL_NOTE_LEN);
  const cleanBy = String(by ?? '用户').trim().slice(0, MAX_MANUAL_BY_LEN) || '用户';
  const ts = cleanStatus ? nowIso() : null;
  const updTs = nowIso();
  const stmt = db.prepare('UPDATE autoremake_tasks SET manual_status=?, manual_at=?, manual_note=?, manual_by=?, updated_at=? WHERE id=?');
  const updatedIds = [];
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const tid of cleanIds) {
      const info = stmt.run(cleanStatus || null, ts, cleanStatus ? cleanNote : null, cleanStatus ? cleanBy : null, updTs, tid);
      if (info.changes > 0) updatedIds.push(tid);
    }
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch {}
    throw e;
  }
  return { ok: true, count: updatedIds.length, updatedIds, status: cleanStatus };
}

// 每个分组这条片会发到哪几个号：照 groups.mjs applyGroupToPlatforms 的规则，号在账号表里关了的平台不发
function groupTargetsDetailed() {
  const names = new Map(getTargets(config).map(t => [t.id, t.nickname && !t.name.includes(t.nickname) ? `${t.name}（${t.nickname}）` : t.name]));
  return activeGroups(config).map(g => ({
    id: g.id,
    name: g.name,
    topic: g.topic || '',
    note: g.note || '',
    channels: g.channels || [],
    topics: g.topics || [],
    targets: PUB_PLATFORMS.filter(b => g.accounts[b] && !(g.disabledPlatforms || []).includes(b)).map(b => g.accounts[b] === 'default' ? b : `${b}@${g.accounts[b]}`).filter(t => names.has(t)).map(t => names.get(t)),
  }));
}
function groupTargets() {
  return groupTargetsDetailed().map(({ id, name, targets }) => ({ id, name, targets }));
}

// 回流：发出去的任务按第 1/3/7 天写数据（库表 + feedback_report.json），复盘经验照常由 review.mjs 写进经验清单
export function syncFeedback({ now = Date.now() } = {}, deps = {}) {
  const n = [];
  const put = db.prepare('INSERT OR REPLACE INTO autoremake_feedback VALUES (?,?,?,?,?,?,?,?,?,?)');
  for (const row of db.prepare('SELECT * FROM autoremake_tasks').all()) {
    const art = artOf(row), log = readJ(path.join(art, 'publish_log.json'));
    const ep = log?.episode_id && getEpisode(log.episode_id);
    if (!ep) continue;
    const t0 = Date.parse(ep.schedule || ep.created_at);
    const rep = readJ(path.join(art, 'feedback_report.json'), {}) || {};
    rep.schema = 'autoremake.feedback_report.v1'; rep.episode_id = ep.id; rep.days = rep.days || {};
    for (const age of FEEDBACK_DAYS) {
      if (now < t0 + age * DAY_MS) break;
      const rows = review(ep, age).cur.rows;
      if (!rows.length) continue;
      for (const { p, m } of rows) put.run(row.id, age, p, m.views, m.likes, m.comments, m.favorites, m.shares, ep.id, nowIso());
      const sum = (k) => rows.reduce((s, r) => s + (r.m[k] || 0), 0);
      rep.days[String(age)] = { total: { views: sum('views'), likes: sum('likes'), comments: sum('comments'), favorites: sum('favorites'), shares: sum('shares') },
        platforms: Object.fromEntries(rows.map(r => [r.p, r.m])), collected_at: nowIso() };
      n.push(`${row.id}:${age}`);
    }
    const block = (fs.existsSync(LESSONS_PATH) ? fs.readFileSync(LESSONS_PATH, 'utf8') : '').split(/(?=<!-- ep:)/).find(x => x.startsWith(`<!-- ep:${ep.id} -->`));
    rep.lessons = block ? block.split('\n').filter(l => l.startsWith('- ')).map(l => l.slice(2)) : [];
    writeJ(path.join(art, 'feedback_report.json'), rep);
    // 第 7 天数据刚回来：续跑一次让回流这一环收尾，任务不再一直挂「等你」
    if (n.includes(`${row.id}:7`) && !jobs.has(row.id)) start(row.id, [], deps);
  }
  return n;
}

// ---------- 参考图上传、修改记录与转交负责 bot ----------
const refsDirOf = (row) => path.join(projOf(row).workdir || path.dirname(row.project || ''), 'assets', 'feedback_refs');
const revisionsPathOf = (row) => path.join(artOf(row), 'revisions.json');
const readRevisions = (row) => {
  const d = readJ(revisionsPathOf(row), null);
  return d && Array.isArray(d.entries) ? d : { schema: 'autoremake.revisions.v1', entries: [] };
};

export function detectImageType(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) {
    return { ext: 'png', mime: 'image/png' };
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { ext: 'jpg', mime: 'image/jpeg' };
  }
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return { ext: 'webp', mime: 'image/webp' };
  }
  return null;
}

const MIME_BY_EXT = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };

export function saveFeedbackRef(id, buf, originalName = '') {
  const row = getRow(id);
  if (!row) throw new Error('没有这条复刻任务');
  if (!Buffer.isBuffer(buf) || !buf.length) throw new Error('参考图内容为空');
  if (buf.length > MAX_REF_BYTES) throw new Error('单张参考图不能超过 10 MB');
  const kind = detectImageType(buf);
  if (!kind) throw new Error('参考图只支持 PNG、JPEG 或 WebP 格式');
  const dir = refsDirOf(row);
  fs.mkdirSync(dir, { recursive: true });
  const refId = `ref_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.${kind.ext}`;
  const filePath = path.join(dir, refId);
  fs.writeFileSync(filePath, buf);
  const cleanName = path.basename(String(originalName || '').trim() || refId).slice(0, 120);
  return {
    id: refId,
    name: cleanName,
    mime: kind.mime,
    size: buf.length,
    path: filePath,
    url: `/api/autoremake/file?id=${row.id}&f=ref&ref=${encodeURIComponent(refId)}&v=${Date.now()}`,
  };
}

function runCli(execFileFn, cli, args, timeout = DISPATCH_TIMEOUT_MS) {
  // 去掉父进程的 CC_* 环境变量，避免消息/定时被绑回父工作区（沿用 discord.mjs）
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('CC_')));
  return new Promise((resolve) => {
    execFileFn(cli, args, { env, timeout }, (err, stdout, stderr) => {
      if (err) resolve({ ok: false, out: String(stdout || '').trim(), error: String(stderr || err.message || err).trim().slice(0, 400) });
      else resolve({ ok: true, out: String(stdout || '').trim(), error: '' });
    });
  });
}

function buildBotFeedbackPrompt({ row, proj, rev, stageName, refs, revisionsFile }) {
  const hasComment = !!rev.comment;
  const hasRefs = refs.length > 0;
  const kindLabel = hasComment && hasRefs ? '文字建议 + 参考图' : hasRefs ? '仅参考图' : '仅文字建议';
  const lines = [
    `【z家复刻修改意见 · 任务 #${row.id} / ${rev.id}】`,
    '用户在 z家 复刻页提交了一条修改意见，转交给你（负责的 AI）自主决定怎么改——不要机械硬拼进 Muse，请结合项目现场自己判断要改拆解、改规划提示词、换工具/模型、只重做指定镜头、重剪还是改文案。',
    '',
    `- 任务：#${row.id} ${row.title || row.url}`,
    `- 原片链接：${row.url}`,
    `- 项目配置：${row.project}`,
    `- 工作目录：${proj.workdir || path.dirname(row.project || '')}`,
    `- 修订单号：${rev.id}（${kindLabel}）`,
    `- 目标环节：${stageName}（${rev.stage}）`,
    `- 涉及镜头：${rev.shots.length ? rev.shots.join('、') : '未指定，由你判断'}`,
    `- 提出人：${rev.by}`,
    `- 用户建议：${hasComment ? rev.comment : '（用户未写文字，仅附了参考图，请结合参考图与该环节现状判断调整方向）'}`,
  ];
  if (hasRefs) {
    lines.push(`- 参考图（共 ${refs.length} 张，本机完整路径可直接查看）：`);
    refs.forEach((r, idx) => lines.push(`  ${idx + 1}. ${r.name || r.id} -> ${r.path}`));
  }
  lines.push(`- 修改记录文件：${revisionsFile}`);
  lines.push('');
  lines.push(`处理完后请回写结果到 ${revisionsFile} 中 ${rev.id} 的 status/result（或向 z家 POST /api/autoremake 发送 { "action": "revision_done", "id": ${row.id}, "revId": "${rev.id}", "status": "done", "version": "新版说明", "summary": "改了什么" }）。`);
  return lines.join('\n');
}

export async function dispatchFeedbackToBot({ row, proj, rev, stageName, refs, revisionsFile }, { cfg = config, execFileFn = execFile } = {}) {
  const d = cfg.discord || {};
  const targetProject = rev.assignee?.project || d.project || '';
  const targetSession = rev.assignee?.session || d.session || '';
  if (!d.cli || !targetProject || !targetSession) {
    return {
      status: 'failed',
      method: 'bothouse-timer',
      targetProject,
      targetSession,
      timerId: '',
      imagesSent: false,
      at: nowIso(),
      error: '还没配置 bothouse 桥转交目标（config.discord.cli / project / session）',
    };
  }
  const baseFlag = d.dataDir ? ['--data-dir', d.dataDir] : [];
  let imagesSent = false;
  let imageError = '';
  if (refs.length) {
    const caption = `📎 z家复刻任务 #${row.id}（${row.title || '未命名'}）收到新参考图（${rev.id} · ${stageName}${rev.shots.length ? ' · ' + rev.shots.join('/') : ''}）→ 转交 ${rev.assignee.display}${rev.comment ? `\n建议：${rev.comment}` : ''}`;
    const imgArgs = ['send', '-p', targetProject, '-s', targetSession, ...baseFlag, ...refs.flatMap(r => ['--image', r.path]), '-m', caption];
    const rImg = await runCli(execFileFn, d.cli, imgArgs);
    imagesSent = rImg.ok;
    if (!rImg.ok) imageError = rImg.error;
  }
  const prompt = buildBotFeedbackPrompt({ row, proj, rev, stageName, refs, revisionsFile });
  const timerArgs = [
    'timer', 'add',
    '-p', targetProject,
    '-s', targetSession,
    ...baseFlag,
    '--delay', '2s',
    '--silent',
    '--inject-if-busy',
    '--desc', `z家复刻意见 #${row.id} ${rev.id}（${stageName}）`,
    '--prompt', prompt,
  ];
  const rTimer = await runCli(execFileFn, d.cli, timerArgs);
  const timerId = (rTimer.out.match(/\b([a-z0-9_-]{6,})\b/i) || [])[1] || rTimer.out.slice(0, 48);
  return {
    status: rTimer.ok ? 'dispatched' : 'failed',
    method: 'bothouse-timer',
    targetProject,
    targetSession,
    timerId: rTimer.ok ? timerId : '',
    imagesSent,
    imageError,
    at: nowIso(),
    error: rTimer.ok ? '' : (rTimer.error || '转交负责 bot 失败'),
  };
}

// 提交修改意见和/或参考图：支持只发文字建议、只发参考图、或图文一起发；落盘并写入时间线，再转交给负责 bot 自行决定怎么改
export async function submitFeedback({ id, stage = '', shots = [], comment = '', refs = [], assignee = '', by = '用户' }, deps = {}) {
  const cfg = deps.cfg || config;
  const row = getRow(id);
  if (!row) throw new Error('没有这条复刻任务');
  const cleanComment = String(comment || '').trim();
  const rawRefs = Array.isArray(refs) ? refs : [];
  if (rawRefs.length > MAX_REFS_PER_FEEDBACK) throw new Error(`一次最多附 ${MAX_REFS_PER_FEEDBACK} 张参考图`);
  const baseDir = path.resolve(refsDirOf(row));
  const validRefs = [];
  for (const item of rawRefs) {
    const rid = String(typeof item === 'string' ? item : item?.id || '').trim();
    if (!rid || !SAFE_REF_ID.test(rid)) throw new Error('参考图编号无效：' + rid);
    const full = path.resolve(baseDir, rid);
    if (!full.startsWith(baseDir + path.sep) || !fs.existsSync(full)) throw new Error('找不到已上传的参考图：' + rid);
    const name = String((typeof item === 'object' && item?.name) || rid).trim().slice(0, 120);
    const st = fs.statSync(full);
    validRefs.push({ id: rid, name, path: full, size: st.size });
  }
  if (!cleanComment && !validRefs.length) {
    throw new Error('请至少写一条建议或附一张参考图');
  }
  const proj = projOf(row);
  const stMap = readJ(path.join(artOf(row), 'state.json'), {}).stages || {};
  let targetStage = String(stage || '').trim();
  if (!targetStage) {
    const active = STAGES.find(([k]) => ['running', 'awaiting_human', 'failed'].includes(stMap[k]?.status));
    targetStage = active ? active[0] : 'publish';
  }
  if (!STAGE_NAME[targetStage]) throw new Error('无效的环节：' + targetStage);
  const cleanShots = [...new Set((Array.isArray(shots) ? shots : []).map(x => String(x || '').trim()).filter(Boolean))];
  const liveRoles = deps.liveRoles || rolesCache.map;
  const taskOwner = resolveOwner(row, proj, liveRoles, cfg);
  const targetProject = String(assignee || '').trim() || taskOwner.project;
  const targetProfile = botProfile(targetProject, liveRoles, targetProject === taskOwner.project ? { display: taskOwner.display, model: taskOwner.model } : {});
  const defTarget = defaultRemakeTarget(cfg);
  const assigneeInfo = {
    project: targetProfile.project,
    display: targetProfile.display,
    short: targetProfile.short,
    color: targetProfile.color,
    color2: targetProfile.color2,
    model: targetProfile.model,
    session: taskOwner.session || defTarget.session || cfg.discord?.session || '',
    channel: taskOwner.channel || defTarget.channel || channelLabelMap(cfg)[cfg.discord?.session || ''] || '',
  };

  const doc = readRevisions(row);
  const seq = doc.entries.length + 1;
  const revId = `rev-${String(seq).padStart(3, '0')}`;
  const entry = {
    id: revId,
    at: nowIso(),
    by: String(by || '用户').trim() || '用户',
    mode: 'bot_feedback',
    stage: targetStage,
    stageName: STAGE_NAME[targetStage],
    shots: cleanShots,
    comment: cleanComment,
    refs: validRefs,
    assignee: assigneeInfo,
    status: 'dispatching',
    dispatch: null,
    result: null,
  };
  doc.entries.push(entry);
  const revFile = revisionsPathOf(row);
  writeJ(revFile, doc);

  try {
    const decLine = JSON.stringify({
      time: entry.at,
      stage: entry.stage,
      decision: 'feedback_to_bot',
      why: entry.comment || `用户附了 ${validRefs.length} 张参考图，转交 ${assigneeInfo.display} 处理`,
      rev_id: revId,
      shots: cleanShots,
      assignee: assigneeInfo.project,
      refs: validRefs.map(r => r.path),
    });
    fs.mkdirSync(artOf(row), { recursive: true });
    fs.appendFileSync(path.join(artOf(row), 'decision_log.jsonl'), decLine + '\n');
  } catch {}

  const dispatchFn = deps.dispatchFn || dispatchFeedbackToBot;
  const dispatch = await dispatchFn({
    row,
    proj,
    rev: entry,
    stageName: entry.stageName,
    refs: validRefs,
    revisionsFile: revFile,
  }, { cfg, execFileFn: deps.execFileFn || execFile });

  const latest = readRevisions(row);
  const found = latest.entries.find(e => e.id === revId);
  if (found) {
    found.dispatch = dispatch;
    found.status = dispatch.status === 'dispatched' ? 'dispatched' : 'dispatch_failed';
    writeJ(revFile, latest);
  }
  return found || { ...entry, dispatch, status: dispatch.status === 'dispatched' ? 'dispatched' : 'dispatch_failed' };
}

export function updateRevisionResult({ id, revId, status = 'done', version = '', summary = '', actor = '', model = '' }) {
  const row = getRow(id);
  if (!row) throw new Error('没有这条复刻任务');
  const doc = readRevisions(row);
  const item = doc.entries.find(e => e.id === String(revId || '').trim());
  if (!item) throw new Error('找不到这条修改记录：' + revId);
  if (['dispatched', 'in_progress', 'done', 'failed'].includes(status)) item.status = status;
  item.result = {
    version: String(version || '').trim(),
    summary: String(summary || '').trim(),
    actor: String(actor || item.assignee?.display || '').trim(),
    model: String(model || item.assignee?.model || '').trim(),
    updatedAt: nowIso(),
  };
  writeJ(revisionsPathOf(row), doc);
  return item;
}

// ---------- 页面 ----------
const FILES = { qa_sheet: ['artifacts/qa_sheet.jpg', 'image/jpeg'], compare: ['artifacts/compare_sheet.jpg', 'image/jpeg'],
  final: ['assets/render/final.mp4', 'video/mp4'], hq: ['assets/render/final_1080.mp4', 'video/mp4'], cover: [null, 'image/png'] };   // hq 同 pipeline/autoremake/hq.py HQ_WIDTH   // 封面在发布工程目录里，路径照 publish_plan.cover
function resolveOutputFile(proj, f) {
  const wd = proj?.workdir || '';
  const art = wd ? path.join(wd, 'artifacts') : '';
  const pickExisting = (...candidates) => {
    for (const c of candidates) {
      if (c && fs.existsSync(c)) return c;
    }
    return null;
  };
  if (f === 'cover') {
    return pickExisting(proj?.outputs?.cover, art && readJ(path.join(art, 'publish_plan.json'))?.cover);
  }
  if (f === 'hq') {
    return pickExisting(
      proj?.outputs?.hq,
      art && readJ(path.join(art, 'hq_report.json'))?.hq,
      wd && path.join(wd, FILES.hq[0]),
    );
  }
  if (f === 'final') {
    return pickExisting(
      proj?.outputs?.final,
      art && readJ(path.join(art, 'render_report.json'))?.final,
      wd && path.join(wd, FILES.final[0]),
      proj?.outputs?.hq,
      art && readJ(path.join(art, 'hq_report.json'))?.hq,
      wd && path.join(wd, FILES.hq[0]),
    );
  }
  if (f === 'compare') {
    return pickExisting(proj?.outputs?.compare, wd && path.join(wd, FILES.compare[0]));
  }
  if (f === 'qa_sheet') {
    return pickExisting(proj?.outputs?.qa_sheet, wd && path.join(wd, FILES.qa_sheet[0]));
  }
  return null;
}
export function taskFile(id, f, refId = '') {
  const row = getRow(id);
  if (!row) return null;
  if (f === 'ref') {
    const rid = String(refId || '').trim();
    if (!rid || !SAFE_REF_ID.test(rid)) return null;
    const baseDir = path.resolve(refsDirOf(row));
    const full = path.resolve(baseDir, rid);
    if (!full.startsWith(baseDir + path.sep) || !fs.existsSync(full)) return null;
    const mime = MIME_BY_EXT[path.extname(full).toLowerCase()] || 'application/octet-stream';
    return { file: full, type: mime };
  }
  const spec = FILES[f];
  if (!spec) return null;
  const file = fileOf(row, f);
  return file && fs.existsSync(file) ? { file, type: spec[1] } : null;
}
const fileOf = (row, f) => resolveOutputFile(projOf(row), f);

function normalizeMatchTitle(raw = '') {
  return String(raw || '')
    .replace(/#[^\s#]+/g, '')
    .replace(/@[^\s@]+/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, '')
    .toLowerCase();
}

function readActiveAccountVideos() {
  try {
    return db.prepare('SELECT platform, id, title, url, published_at, views FROM account_videos WHERE active=1').all();
  } catch {
    return [];
  }
}

function resolveGroupPlatformIds(groupId) {
  if (!groupId) return null;
  try {
    const grp = activeGroups(config).find(g => g.id === groupId);
    if (!grp) return null;
    const disabled = new Set(grp.disabledPlatforms || []);
    const ids = new Set();
    for (const [plat, acct] of Object.entries(grp.accounts || {})) {
      if (!acct || disabled.has(plat)) continue;
      ids.add(acct === 'default' ? plat : `${plat}@${acct}`);
    }
    return ids.size ? ids : null;
  } catch {
    return null;
  }
}

function resolveTaskCompletion({ row, proj, pub, log, fb, accountVideos = [], titleCounts = null }) {
  let autoPublished = null;
  // 1) 已登记进 z家 发布队列且任意平台真实变为 published
  if (log?.episode_id) {
    try {
      const epTasks = db.prepare('SELECT platform, state, url, published_at, published_title FROM tasks WHERE episode_id=?').all(log.episode_id);
      const hit = epTasks.find(t => t.state === 'published');
      if (hit) {
        autoPublished = {
          source: 'auto_episode',
          platform: hit.platform,
          title: hit.published_title || '',
          url: hit.url || '',
          publishedAt: hit.published_at || '',
          views: null,
        };
      }
    } catch {}
  }
  // 2) publish_log.json entries 或 project.publish 显式记录已发布
  if (!autoPublished) {
    const entryHit = Array.isArray(log?.entries)
      ? log.entries.find(e => e && (e.state === 'published' || e.status === 'published' || /^https?:\/\//i.test(e.url || '')))
      : null;
    if (entryHit || proj?.publish?.published === true || proj?.publish?.published_at) {
      autoPublished = {
        source: 'auto_publish_log',
        platform: entryHit?.platform || '',
        title: entryHit?.title || '',
        url: entryHit?.url || proj?.publish?.published_url || '',
        publishedAt: entryHit?.published_at || proj?.publish?.published_at || '',
        views: null,
      };
    }
  }
  // 3) 对照 account_videos（严格精确 URL 或唯一规范化标题匹配，避免多版本/短标题误判）
  if (!autoPublished && accountVideos.length) {
    const knownUrls = new Set([
      proj?.publish?.published_url,
      proj?.outputs?.published_url,
      ...(Array.isArray(log?.entries) ? log.entries.map(e => e?.url) : []),
    ].filter(u => /^https?:\/\//i.test(String(u || ''))).map(u => String(u).trim()));
    if (knownUrls.size) {
      const hit = accountVideos.find(v => knownUrls.has(String(v.url || '').trim()));
      if (hit) {
        autoPublished = {
          source: 'auto_account_video',
          platform: hit.platform,
          title: hit.title,
          url: hit.url,
          publishedAt: hit.published_at || '',
          views: hit.views ?? null,
        };
      }
    }
  }
  if (!autoPublished && accountVideos.length) {
    const groupPlatIds = resolveGroupPlatformIds(proj?.publish?.group || '');
    const createdMs = Date.parse(row.created_at || '');
    const copyCandidates = Object.entries(pub?.copy || {})
      .map(([plat, c]) => ({ plat, norm: normalizeMatchTitle(c?.title || '') }))
      .filter(x => x.norm.length >= MIN_AUTO_TITLE_MATCH_LEN);
    const rawTitleNorm = normalizeMatchTitle(proj?.publish?.title || proj?.title || row.title || '');
    const uniqueTitleOk = rawTitleNorm.length >= MIN_AUTO_TITLE_MATCH_LEN && (!titleCounts || (titleCounts.get(rawTitleNorm) || 0) <= 1);
    for (const v of accountVideos) {
      if (groupPlatIds && !groupPlatIds.has(v.platform)) continue;
      const pubMs = Date.parse(v.published_at || '');
      if (Number.isFinite(createdMs) && Number.isFinite(pubMs) && pubMs < createdMs - DAY_MS) continue;
      const vNorm = normalizeMatchTitle(v.title || '');
      if (vNorm.length < MIN_AUTO_TITLE_MATCH_LEN) continue;
      const vBasePlat = String(v.platform || '').split('@')[0];
      const hitCopy = copyCandidates.some(c => (!c.plat || c.plat === vBasePlat) && c.norm === vNorm);
      const hitUniqueTitle = uniqueTitleOk && vNorm === rawTitleNorm;
      if (hitCopy || hitUniqueTitle) {
        autoPublished = {
          source: 'auto_account_video',
          platform: v.platform,
          title: v.title,
          url: v.url,
          publishedAt: v.published_at || '',
          views: v.views ?? null,
        };
        break;
      }
    }
  }
  const autoDone = row.state === 'done' || Boolean(fb?.days && Object.keys(fb.days).length > 0);
  const manualStatus = MANUAL_COMPLETION_STATUSES.has(row.manual_status || '') ? (row.manual_status || '') : '';
  const autoStatus = autoPublished ? 'published' : (autoDone ? 'done' : '');
  let status = 'active';
  let source = 'none';
  if (manualStatus === 'published' || manualStatus === 'done') {
    status = manualStatus;
    source = 'manual';
  } else if (manualStatus === 'active') {
    status = 'active';
    source = 'manual';
  } else if (autoPublished) {
    status = 'published';
    source = autoPublished.source;
  } else if (autoDone) {
    status = 'done';
    source = 'auto_pipeline';
  }
  return {
    status,
    source,
    manualStatus,
    autoStatus,
    markedAt: manualStatus ? (row.manual_at || '') : (autoPublished?.publishedAt || ''),
    note: row.manual_note || '',
    by: row.manual_by || '',
    matchedVideo: autoPublished ? {
      platform: autoPublished.platform || '',
      title: autoPublished.title || '',
      url: autoPublished.url || '',
      views: autoPublished.views ?? null,
    } : null,
    isCompleted: status === 'done' || status === 'published',
  };
}

export function stageErrorSummary(entry) {
  if (!entry || typeof entry !== 'object') return '';
  const raw = String(entry.error || '').trim();
  if (raw) return raw.replace(/(\/Users\/|\/home\/|~\/)\S+/g, '…').slice(0, 240);
  const trace = String(entry.trace || '').trim();
  if (!trace) return '';
  const lines = trace.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const last = lines.at(-1) || '';
  return last.replace(/(\/Users\/|\/home\/|~\/)\S+/g, '…').slice(0, 240);
}

export function resolveFailureBanner({ row, stages, currentStage, hasVideo, runningNow, cloudHq, shots = [] }) {
  const failedStage = stages.find(s => s.status === 'failed');
  if (row.state === 'failed' || failedStage) {
    const stg = failedStage || currentStage;
    const reason = stg?.error || stg?.note || row.detail || '该环节执行失败';
    return { kind: 'failed', stageKey: stg?.key || 'produce', stageName: stg?.name || '流水线', reason };
  }
  const qaStage = stages.find(s => s.key === 'qa');
  const badShots = Array.isArray(shots) ? shots.filter(s => s.verdict !== 'pass') : [];
  if (hasVideo) return null;
  if (runningNow) {
    if (qaStage && (qaStage.status === 'awaiting_human' || qaStage.status === 'failed' || badShots.length)) {
      const qaDetail = qaStage.note || qaStage.error || (badShots.length ? `${badShots.length} 镜缺少可用候选（${badShots.slice(0, 4).map(s => s.id).join('、')}${badShots.length > 4 ? ' 等' : ''}）` : '');
      if (qaDetail) {
        return {
          kind: 'warning_running',
          stageKey: qaStage.key,
          stageName: qaStage.name,
          reason: `${qaDetail}（当前「${currentStage?.name || '流水线'}」正在重跑）`,
        };
      }
    }
    return null;
  }
  if (qaStage && (qaStage.status === 'awaiting_human' || /候选都没有|没法剪|无成片/.test(qaStage.note || '') || badShots.length)) {
    const qaDetail = qaStage.note || qaStage.error || (badShots.length ? `${badShots.length} 镜未通过质检，尚未生成成片` : '');
    return {
      kind: 'no_video',
      stageKey: qaStage.key,
      stageName: qaStage.name,
      reason: qaDetail || row.detail || '质检镜头缺少可用候选，尚未生成成片',
    };
  }
  if (row.state === 'stopped') {
    return { kind: 'stopped', stageKey: currentStage?.key || 'produce', stageName: currentStage?.name || '流水线', reason: row.detail || '任务已停止，尚未产出成片' };
  }
  if (row.state === 'pending') {
    return { kind: 'pending', stageKey: currentStage?.key || 'source', stageName: currentStage?.name || '排队', reason: row.detail || '任务尚未启动，暂无可用成片' };
  }
  const cloudHint = cloudHq ? `本机视频文件不在原路径（云盘备份：${String(cloudHq).replace(/^gdrive:/, '')}），暂无法在网页播放` : '';
  return {
    kind: 'no_video',
    stageKey: currentStage?.key || 'produce',
    stageName: currentStage?.name || '出片',
    reason: cloudHint || `尚未生成可用成片（状态标注「${row.detail || '待处理'}」，但磁盘无视频文件），请先出片或重试`,
  };
}

function view(row, liveRoles = rolesCache.map, ctxCache = null) {
  const proj = projOf(row), art = artOf(row), st = readJ(path.join(art, 'state.json'), {}).stages || {};
  const qa = readJ(path.join(art, 'qa_report.json')), plan = readJ(path.join(art, 'production_plan.json'));
  const pub = readJ(path.join(art, 'publish_plan.json')), log = readJ(path.join(art, 'publish_log.json')), fb = readJ(path.join(art, 'feedback_report.json'));
  const confirm = readJ(path.join(art, 'publish_confirm.json')), hq = readJ(path.join(art, 'hq_report.json'));
  const owner = resolveOwner(row, proj, liveRoles, config);
  const stages = STAGES.map(([k, name]) => {
    const entry = st[k] || {};
    const who = resolveStageActor(k, entry, proj, owner);
    return { key: k, name, status: entry.status || 'pending', note: entry.note || '', error: stageErrorSummary(entry), updated: entry.updated || null, actor: who.actor, model: who.model };
  });
  const currentStage = stages.find(s => ['running', 'awaiting_human', 'failed'].includes(s.status))
    || [...stages].reverse().find(s => s.status === 'completed')
    || stages[0];
  const shots = qa ? Object.entries(qa.shots).map(([sid, r]) => {
    const s = r.scores?.[r.adopted] || {}, sh = plan?.shots?.[sid] || {};
    return { id: sid, start: sh.start, end: sh.end, route: sh.route, verdict: r.verdict, adopted: r.adopted, rerolls: (r.rerolls || []).length,
      face: s.face_cos, comp: s.composition, expr: s.expr_diff ? Math.max(...Object.values(s.expr_diff)) : null, reasons: s.reasons || [] };
  }) : [];
  const revisions = readRevisions(row).entries.map(e => ({
    ...e,
    stageName: e.stageName || STAGE_NAME[e.stage] || e.stage,
    refs: (e.refs || []).map(r => ({
      id: r.id,
      name: r.name || r.id,
      size: r.size || 0,
      url: `/api/autoremake/file?id=${row.id}&f=ref&ref=${encodeURIComponent(r.id)}&v=${encodeURIComponent(e.at || '1')}`,
    })),
  })).reverse();
  // 有这个文件就给修改时间当版本号：页面地址带上它，文件没变浏览器就用缓存，变了换地址重取
  const resolvedFiles = Object.fromEntries(Object.keys(FILES).map(f => [f, fileOf(row, f)]));
  const files = Object.fromEntries(Object.keys(FILES).map(f => {
    const x = resolvedFiles[f];
    return [f, !!x && fs.existsSync(x) && Math.floor(fs.statSync(x).mtimeMs)];
  }));
  const hasDistinctHq = !!(resolvedFiles.final && resolvedFiles.hq && path.resolve(resolvedFiles.final) !== path.resolve(resolvedFiles.hq));
  const srcInfo = resolveTaskSource(proj, config);
  const activeGroupId = proj.publish?.group || null;
  const grpDetail = activeGroupId ? groupTargetsDetailed().find(g => g.id === activeGroupId) : null;
  const cloudHq = (hq?.cloud && hq?.hq ? hq.cloud[hq.hq] : null) || proj.outputs?.cloud_hq || null;
  const hqInfo = hq?.final_sha && pub?.final_sha === hq.final_sha
    ? { size: hq.size, cloud: hq.cloud ? hq.cloud[hq.hq] : null }
    : (files.hq || cloudHq ? { size: proj.outputs?.hq_size || '1080p', cloud: cloudHq } : null);
  const runningNow = jobs.has(row.id) || row.state === 'running';
  const projectName = String(proj.name || path.basename(row.project || '', '.json') || `remake-${row.id}`);
  const versionLabel = String(proj.version_label || proj.version || projectName).trim();
  const versionNote = String(proj.version_note || '').trim();
  const reportRaw = proj.report && typeof proj.report === 'object' ? proj.report : {};
  const reportSession = reportRaw.session || srcInfo.sourceSession || owner.session || '';
  const reportChannel = reportRaw.channel || srcInfo.sourceChannel || formatSourceChannel('', reportSession, config) || '';
  const reportUrl = buildDiscordChannelUrl(reportSession, reportRaw.url || '', config);
  const report = {
    channel: reportChannel,
    session: reportSession,
    url: reportUrl,
    status: reportRaw.status || (reportChannel ? 'ready' : 'none'),
    last_at: reportRaw.last_at || '',
    error: reportRaw.error || '',
  };
  const assignments = normalizeAssignments(proj.assignments, owner, liveRoles);
  const deliveryMode = DELIVERY_MODES.includes(proj.delivery_mode) ? proj.delivery_mode : 'preview';
  const optsRaw = proj.remake_options && typeof proj.remake_options === 'object' ? proj.remake_options : {};
  const remakeOptions = {
    deliveryMode,
    changeTags: Array.isArray(optsRaw.change_tags) ? optsRaw.change_tags : [],
    note: String(optsRaw.note || versionNote || '').trim(),
    characterPreset: String(optsRaw.character_preset || proj.character?.preset_id || '').trim(),
    characterName: String(optsRaw.character_name || proj.character?.preset_name || '').trim(),
  };
  const characterInfo = proj.character && typeof proj.character === 'object' ? {
    presetId: String(proj.character.preset_id || remakeOptions.characterPreset || '').trim(),
    name: String(proj.character.preset_name || remakeOptions.characterName || (proj.character.face_ref || proj.character.turnaround ? '已配角色三视图' : '')).trim(),
    wardrobe: String(proj.character.wardrobe || '').trim(),
    hasFaceRef: !!proj.character.face_ref,
    hasTurnaround: !!proj.character.turnaround,
  } : null;
  const accountVideos = ctxCache?.accountVideos ?? readActiveAccountVideos();
  const completion = resolveTaskCompletion({ row, proj, pub, log, fb, accountVideos, titleCounts: ctxCache?.titleCounts || null });
  const hasVideo = !!(files.final || files.hq);
  const failureBanner = resolveFailureBanner({ row, stages, currentStage, hasVideo, runningNow, cloudHq, shots });
  return { ...row, running: runningNow,
    completion,
    failureBanner,
    projectName,
    versionLabel,
    versionNote,
    mode: proj.mode || 'pipeline',
    deliveryMode,
    remakeOptions,
    characterInfo,
    report,
    assignments,
    sourceGroupKey: normalizeSourceGroupKey(row.url, proj, row.id),
    isLocalSource: !/^https?:\/\//i.test(row.url || ''),
    owner,
    sourceChannel: srcInfo.sourceChannel,
    sourceSession: srcInfo.sourceSession,
    sourceTopic: srcInfo.sourceTopic,
    groupSource: proj.publish?.group_source || '',
    groupMatched: proj.publish?.group_matched || '',
    groupTargets: grpDetail ? grpDetail.targets : [],
    currentStage: currentStage ? { key: currentStage.key, name: currentStage.name, status: currentStage.status } : null,
    stages,
    revisions,
    shots, qaSummary: qa?.summary || null, tone: plan?.tone || null,
    publish: pub?.final_sha ? { copy: pub.copy, platforms: pub.platforms, group: pub.group || null, status: pub.status, episode: log?.episode_id || null,
      confirmed: confirm?.final_sha === pub.final_sha && confirm?.group && confirm.group === proj.publish?.group ? confirm : null } : null,
    group: activeGroupId,
    hq: hqInfo,
    hasDistinctHq,
    feedback: fb?.days && Object.keys(fb.days).length ? { days: fb.days, lessons: fb.lessons || [] } : null,
    files };
}
export function tasksView(liveRoles = rolesCache.map) {
  const details = groupTargetsDetailed();
  const rows = db.prepare('SELECT * FROM autoremake_tasks ORDER BY id DESC').all();
  const accountVideos = readActiveAccountVideos();
  const titleCounts = new Map();
  for (const r of rows) {
    const pj = projOf(r);
    const norm = normalizeMatchTitle(pj?.publish?.title || pj?.title || r.title || '');
    if (norm) titleCounts.set(norm, (titleCounts.get(norm) || 0) + 1);
  }
  const ctxCache = { accountVideos, titleCounts };
  return {
    tasks: rows.map(r => view(r, liveRoles, ctxCache)),
    stages: STAGES,
    groups: details.map(({ id, name, targets }) => ({ id, name, targets })),
    groupDetails: details,
    knownChannels: knownChannelsList(config),
    channelOptions: knownChannelOptions(config),
    defaultChannel: defaultRemakeTarget(config),
    bots: botList(liveRoles, config),
    characterPresets: listCharacterPresets(config).map(({ id, name, sourceLabel, wardrobe, face_anchor, hasFaceRef, hasTurnaround, thumbUrl }) => ({
      id, name, sourceLabel, wardrobe, faceAnchor: face_anchor, hasFaceRef, hasTurnaround, thumbUrl,
    })),
    changeTagPresets: CHANGE_TAG_PRESETS,
    ownerRolePresets: OWNER_ROLE_PRESETS,
    deliveryModes: DELIVERY_MODES,
    lastDefaults: readRemakeDefaults(config),
  };
}
export async function tasksViewAsync() {
  const [liveRoles] = await Promise.all([fetchBridgeRoles(config), refreshBridgeChannels(config)]);
  return tasksView(liveRoles);
}
