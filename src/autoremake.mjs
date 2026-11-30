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
import { db, getEpisode } from './db.mjs';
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
// 来源：本服 BotHouse 真实 Discord 频道 ID 映射（/api/v1/projects/*/sessions 实测，2026-11-30 核对）
export const CHANNEL_LABELS = {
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
const SUGGESTED_CHANNELS = ['#宣传', '#擦边', '#宠物', '#带货', '#ai剧', '#社媒', '#知识'];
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
  const seen = new Set();
  const out = [];
  const push = (val) => {
    const clean = formatSourceChannel(val, '', cfg);
    if (!clean) return;
    const k = normalizeChannelKey(clean);
    if (!k || seen.has(k)) return;
    seen.add(k);
    out.push(clean);
  };
  for (const ch of Object.values(channelLabelMap(cfg))) push(ch);
  for (const ch of SUGGESTED_CHANNELS) push(ch);
  try {
    for (const g of activeGroups(cfg)) {
      for (const ch of g.channels || []) push(ch);
    }
  } catch {}
  return out;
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
  const project = raw.project || cfg.autoremake?.owner?.project || d.project || 'cjiang';
  const session = raw.session || cfg.autoremake?.owner?.session || d.session || '';
  const channel = raw.channel || cfg.autoremake?.owner?.channel || labels[session] || formatSourceChannel('', session, cfg);
  const prof = botProfile(project, liveRoles, { display: raw.display, model: raw.model });
  return {
    ...prof,
    session,
    channel,
    note: raw.note || '',
  };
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
export function deriveTaskState(st = {}, exitCode = 0, { hasVideo = false, mode = 'pipeline' } = {}) {
  const entries = STAGES.map(([k, name]) => ({
    key: k,
    name,
    status: st?.[k]?.status || 'pending',
    note: st?.[k]?.note || '',
  }));
  const failedStage = entries.find(s => s.status === 'failed');
  const waitingStage = entries.find(s => s.status === 'awaiting_human');
  const runningStage = entries.find(s => s.status === 'running');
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

// 建任务：写一份 project.json（原片换成这条作品，其余照模板），按「显式指定 → 来源频道 → 题材关键词」自动填目标分组，默认马上开跑（传 noRun: true 仅建单不启子进程）
export function createTask({
  url, title = '', platform = null, postId = null, why = '', stats = null, owner = '', lead = null,
  group = '', sourceChannel = '', source_channel = '', channel = '',
  sourceSession = '', source_session = '', session = '', topic = '', topics = null,
  newVersion = false, versionLabel = '', versionNote = '',
}, deps = {}) {
  url = String(url || '').trim();
  if (!/^https?:\/\//.test(url)) throw new Error('要一条作品链接');
  const allowNewVersion = deps.newVersion === true || Boolean(newVersion);
  if (!allowNewVersion) {
    const old = db.prepare('SELECT * FROM autoremake_tasks WHERE url=? ORDER BY id DESC').get(url);
    if (old) {
      const oldPj = projOf(old);
      const oldSrc = resolveTaskSource(oldPj, config);
      return {
        ...old,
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
  const rawInputSession = String(sourceSession || source_session || session || (lead && typeof lead === 'object' ? lead.session : '') || '').trim();
  const resolvedSession = resolveParentSession(rawInputSession, config);
  const rawChannel = String(sourceChannel || source_channel || channel || (lead && typeof lead === 'object' ? lead.channel : '') || '').trim();
  const resolvedChannel = formatSourceChannel(rawChannel, resolvedSession, config);
  const cleanTopics = normalizeGroupRuleList(topics ?? topic, 'topic');
  const cleanTopic = String(topic || '').trim() || cleanTopics.join('、');

  const basePublish = { ...(tpl.publish || {}) };
  delete basePublish.group;
  delete basePublish.group_source;
  delete basePublish.group_matched;
  const cleanGroupSpec = String(group || '').trim();
  if (cleanGroupSpec) {
    const g = resolveGroup(config, cleanGroupSpec);
    basePublish.group = g.id;
    basePublish.group_source = 'explicit';
    basePublish.group_matched = g.name;
  } else {
    const hit = matchDefaultGroup(config, {
      channel: resolvedChannel,
      session: resolvedSession,
      topic: cleanTopic,
      topics: cleanTopics,
      title,
      why,
    }, channelLabelMap(config));
    if (hit) {
      basePublish.group = hit.group.id;
      basePublish.group_source = hit.matchedBy === 'channel' ? 'auto_channel' : 'auto_topic';
      basePublish.group_matched = hit.matchedValue;
    }
  }

  const noRun = deps.noRun === true;
  const initState = noRun ? 'pending' : 'running';
  const initDetail = noRun ? '已建任务，点「继续跑」启动' : '建好了，准备下原片';
  const r = db.prepare('INSERT INTO autoremake_tasks (url, title, platform, post_id, state, detail, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(url, title, platform, postId, initState, initDetail, nowIso(), nowIso());
  const id = Number(r.lastInsertRowid), name = `remake-${id}`, dir = path.join(tasksDir(), name);
  const keep = Object.fromEntries(Object.entries(tpl).filter(([k]) => !['name', 'workdir', 'source', 'breakdown', 'tone_override', '_tone_source', 'owner'].includes(k)));
  const ownerCfg = lead && typeof lead === 'object'
    ? { ...botProfile(lead.project || config.discord?.project || 'cjiang', rolesCache.map, lead), session: lead.session || '', channel: lead.channel || '' }
    : (typeof lead === 'string' && lead.trim())
      ? { ...botProfile(lead.trim(), rolesCache.map), session: '', channel: '' }
      : resolveOwner(null, {}, rolesCache.map, config);
  const sourceObj = {
    url, title, platform, post_id: postId, owner, stats,
    picked_by: (resolvedChannel || resolvedSession) ? 'channel' : 'zjia',
    why: why || (resolvedChannel ? `${resolvedChannel} 发起复刻` : 'z家 对标页点了「自动复刻」'),
    ...(resolvedChannel ? { channel: resolvedChannel } : {}),
    ...(resolvedSession ? { session: resolvedSession } : {}),
    ...(rawInputSession && rawInputSession !== resolvedSession ? { workspace_session: rawInputSession } : {}),
    ...(cleanTopic ? { topic: cleanTopic } : {}),
    ...(cleanTopics.length ? { topics: cleanTopics } : {}),
  };
  const project = { ...keep, name, workdir: dir,
    ...(String(versionLabel || '').trim() ? { version_label: String(versionLabel).trim() } : {}),
    ...(String(versionNote || '').trim() ? { version_note: String(versionNote).trim() } : {}),
    owner: {
      project: ownerCfg.project,
      display: ownerCfg.display,
      model: ownerCfg.model,
      session: resolvedSession || ownerCfg.session,
      channel: resolvedChannel || ownerCfg.channel,
    },
    source: sourceObj,
    breakdown: {}, publish: basePublish, _template: template() };
  writeJ(path.join(dir, 'project.json'), project);
  setRow(id, { project: path.join(dir, 'project.json') });
  let started = null;
  if (!noRun) started = start(id, [], deps);
  const created = getRow(id);
  return {
    ...created,
    ...(started?.job ? { job: started.job } : {}),
    group: basePublish.group || null,
    groupSource: basePublish.group_source || '',
    groupMatched: basePublish.group_matched || '',
    sourceChannel: resolvedChannel,
    sourceSession: resolvedSession,
  };
}

const VALID_TASK_STATES = new Set(['pending', 'running', 'waiting', 'done', 'failed']);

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
export function start(id, extra = [], { spawnFn = spawn } = {}) {
  const row = getRow(id);
  if (!row) throw new Error('没有这条复刻任务');
  if (jobs.has(row.id)) return row;
  const proj = projOf(row), log = path.join(proj.workdir, 'run.log');
  fs.mkdirSync(proj.workdir, { recursive: true });
  const out = fs.openSync(log, 'a');
  setRow(row.id, { state: 'running', detail: '流水线在跑' });
  const child = spawnFn(python(), ['-m', 'autoremake', 'run', row.project, ...extra], { cwd: path.join(ROOT, 'pipeline'), stdio: ['ignore', out, out], env: { ...process.env, PYTHONUNBUFFERED: '1' } });
  fs.closeSync(out);
  children.set(row.id, child);
  const done = new Promise((ok) => {
    child.on('error', (e) => { setRow(row.id, { state: 'failed', detail: '起不来：' + e.message }); ok(); });
    child.on('exit', (code) => {
      const st = readJ(path.join(artOf(row), 'state.json'), {}).stages || {};
      const derived = deriveTaskState(st, code);
      setRow(row.id, { state: derived.state, detail: derived.detail });
      ok();
    });
  }).finally(() => { jobs.delete(row.id); children.delete(row.id); });
  jobs.set(row.id, done);
  return { ...row, job: done };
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
  const assigneeInfo = {
    project: targetProfile.project,
    display: targetProfile.display,
    short: targetProfile.short,
    color: targetProfile.color,
    color2: targetProfile.color2,
    model: targetProfile.model,
    session: taskOwner.session || cfg.discord?.session || '',
    channel: taskOwner.channel || channelLabelMap(cfg)[cfg.discord?.session || ''] || '',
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
function view(row, liveRoles = rolesCache.map) {
  const proj = projOf(row), art = artOf(row), st = readJ(path.join(art, 'state.json'), {}).stages || {};
  const qa = readJ(path.join(art, 'qa_report.json')), plan = readJ(path.join(art, 'production_plan.json'));
  const pub = readJ(path.join(art, 'publish_plan.json')), log = readJ(path.join(art, 'publish_log.json')), fb = readJ(path.join(art, 'feedback_report.json'));
  const confirm = readJ(path.join(art, 'publish_confirm.json')), hq = readJ(path.join(art, 'hq_report.json'));
  const owner = resolveOwner(row, proj, liveRoles, config);
  const stages = STAGES.map(([k, name]) => {
    const entry = st[k] || {};
    const who = resolveStageActor(k, entry, proj, owner);
    return { key: k, name, status: entry.status || 'pending', note: entry.note || '', updated: entry.updated || null, actor: who.actor, model: who.model };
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
  return { ...row, running: runningNow,
    projectName,
    versionLabel,
    versionNote,
    mode: proj.mode || 'pipeline',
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
  return {
    tasks: db.prepare('SELECT * FROM autoremake_tasks ORDER BY id DESC').all().map(r => view(r, liveRoles)),
    stages: STAGES,
    groups: details.map(({ id, name, targets }) => ({ id, name, targets })),
    groupDetails: details,
    knownChannels: knownChannelsList(config),
    bots: botList(liveRoles, config),
  };
}
export async function tasksViewAsync() {
  const [liveRoles] = await Promise.all([fetchBridgeRoles(config), refreshBridgeChannels(config)]);
  return tasksView(liveRoles);
}
