// z家总览的三张卡：「要你动手」「花了多少钱」「片子做到哪了」，以及平台号登录快过期时推 Discord。
// 只读：CCBagB 各号资料夹里的登录凭证到期时间、桥的任务板、Colab 命令行余额、Flow 命令行积分余额、生图生视频接口用量、
// Colab 团队队列、z家 自己的发布记录。拿不到的数显示「未接入」，不编。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { episodes, getTasks, getMeta, setMeta } from './db.mjs';
import { ROOT as CCBAG_ROOT, accountsTable } from './ccbag.mjs';
import { notifyDiscordAlert } from './discord.mjs';
import { readJsonFile, colabAccountLabel } from './bridge-client.mjs';

const HOME = os.homedir();
const run = (cmd, args, opts = {}) => new Promise((ok) => execFile(cmd, args, { timeout: 20000, ...opts }, (e, out) => ok(e ? null : String(out))));   // 来源：实测 colab usage 3.6 秒、sqlite3 读一个资料夹不到 0.1 秒，留余量
const DAY = 864e5;   // 来源：沿用 traffic-alerts.mjs DAY_MS，一整天的毫秒数
const hm = (ms) => { const d = new Date(ms); return `${d.getMonth() + 1}-${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };

// ---- 登录凭证到期：Chrome 的 Cookies 库里存着每个登录凭证的到期时间（expires_utc，1601 年起的微秒）----
// 每个平台认哪个凭证：抖音 sessionid、B站 SESSDATA、小红书创作者后台的会话、Google（Flow、YouTube）SID
const SESSION = {
  douyin: { label: '抖音', cookies: [['douyin.com', 'sessionid']] },
  bilibili: { label: 'B站', cookies: [['bilibili.com', 'SESSDATA']] },
  xhs: { label: '小红书', cookies: [
    ['xiaohongshu.com', 'access-token-creator.xiaohongshu.com'],
    ['xiaohongshu.com', 'galaxy_creator_session_id'],
    ['xiaohongshu.com', 'web_session'],
    ['rednote.com', 'access-token-creator.rednote.com'],
    ['rednote.com', 'galaxy_creator_session_id'],
    ['rednote.com', 'web_session'],
  ] },
  google: { label: 'Google（Flow / YouTube）', cookies: [['google.com', 'SID']] },
};
// 提前几天提醒：实测抖音 sessionid 一次登录管约 60 天（CCBagB 里 11-26 登录、01-25 到期），取一周，给用户留出周末不在的余量（C酱 定，交回「我加的」里写明）
export const EXPIRY_WARN_DAYS = 7;
const chromeMs = (us) => Number(us) / 1000 - 11644473600000;   // 来源：Chrome expires_utc 从 1601-01-01 起算，和 1970 差 11644473600 秒

// CCBagB 一号一资料夹：当前号在 automation-profile，其他号停在 accounts/<号名>（同 douyin-account.py）
export function ccbagProfiles(root = CCBAG_ROOT) {
  const t = accountsTable();
  return Object.keys(t.accounts || {}).map(name => ({ name, dir: name === t.active ? path.join(root, 'automation-profile') : path.join(root, 'accounts', name) }));
}

async function cookieExpiries(dir) {
  const f = path.join(dir, 'Default', 'Cookies');
  if (!fs.existsSync(f)) return [];
  const names = [...new Set(Object.values(SESSION).flatMap(s => s.cookies.map(c => c[1])))].map(n => `'${n}'`).join(',');
  // immutable=1：浏览器开着时库被锁，只读快照照样能读，不碰浏览器
  const out = await run('/usr/bin/sqlite3', ['-readonly', '-separator', '\t', `file:${f}?mode=ro&immutable=1`, `SELECT host_key, name, expires_utc FROM cookies WHERE name IN (${names})`]);
  return (out || '').trim().split('\n').filter(Boolean).map(l => { const [host, name, exp] = l.split('\t'); return { host, name, exp: +exp ? chromeMs(exp) : null }; });
}

// 每个 CCBagB 号 × 每个平台：找得到登录凭证的才列（没凭证 = 没登录过，由登录体检报未登录）
// 分组里关掉的平台号（账号表里 enabled:false 的那条，用户 11-29 21:20「我要能选择开启一些平台」）：登录到期也不提醒。
// 到期表按 CCBagB 号名记（bilibili@号2），所以用账号表里的 CCBagB 号名或名字去对
export function closedLoginKeys(cfg = {}) {
  const out = new Set();
  for (const p of Array.isArray(cfg.disabled) ? cfg.disabled : []) out.add(p);
  for (const p of Array.isArray(cfg.disabledPlatforms) ? cfg.disabledPlatforms : []) out.add(p);
  const accByPlat = {
    douyin: Array.isArray(cfg.douyinAccounts) ? cfg.douyinAccounts : [],
    xhs: Array.isArray(cfg.xhsAccounts) ? cfg.xhsAccounts : [],
    bilibili: Array.isArray(cfg.bilibiliAccounts) ? cfg.bilibiliAccounts : [],
  };
  for (const [p, list] of Object.entries(accByPlat)) {
    for (const a of list) if (a && (a.enabled === false || a.removed) && (a.ccbagAccount || a.name)) out.add(`${p}@${a.ccbagAccount || a.name}`);
  }
  for (const g of Array.isArray(cfg.groups) ? cfg.groups : []) {
    if (!g || g.removed || g.enabled === false) continue;
    for (const p of Array.isArray(g.disabledPlatforms) ? g.disabledPlatforms : []) {
      const accId = g.accounts?.[p];
      if (!accId) continue;
      const list = accByPlat[p] || [];
      const acc = list.find(a => a && a.id === accId);
      if (acc && (acc.ccbagAccount || acc.name)) out.add(`${p}@${acc.ccbagAccount || acc.name}`);
      out.add(`${p}@${accId}`);
      if (g.name) out.add(`${p}@${g.name}`);
    }
  }
  return out;
}
export async function loginExpiries({ profiles = ccbagProfiles(), now = Date.now(), readCookies = cookieExpiries, skip = new Set() } = {}) {
  const rows = [];
  for (const p of profiles) {
    const cs = await readCookies(p.dir);
    for (const [pid, s] of Object.entries(SESSION)) {
      let hit = null;
      for (const [host, name] of s.cookies) { hit = cs.find(c => c.name === name && c.host.replace(/^\./, '').endsWith(host)); if (hit) break; }
      if (!hit || skip.has(pid) || skip.has(`${pid}@${p.name}`)) continue;
      const daysLeft = hit.exp == null ? null : (hit.exp - now) / DAY;
      const state = daysLeft == null ? 'ok' : daysLeft <= 0 ? 'expired' : daysLeft <= EXPIRY_WARN_DAYS ? 'soon' : 'ok';
      rows.push({ id: `${pid}@${p.name}`, platform: pid, account: p.name, name: `${s.label} · ${p.name}`, expiresAt: hit.exp ? new Date(hit.exp).toISOString() : '', daysLeft: daysLeft == null ? null : Math.floor(daysLeft), state });
    }
  }
  return rows;
}

// 快过期推 Discord：「好 → 快过期/已过期」和「→ 续上了」各推一次，状态没变不重发（同 service-health.mjs pushHealthChanges）
export async function pushLoginExpiry(rows, { now = Date.now(), notifyFn = notifyDiscordAlert } = {}) {
  const sent = [];
  for (const r of rows) {
    const key = `loginExpiryPush:${r.id}`;
    let prev = null; try { prev = JSON.parse(getMeta(key) || 'null'); } catch {}
    const bad = r.state !== 'ok';
    if (bad && !prev?.bad) {
      const when = r.expiresAt ? hm(Date.parse(r.expiresAt)) : '';
      const text = r.state === 'expired'
        ? `🔴 平台号登录已过期：${r.name}\n${when} 到期，去 CCBagB 重新登录一次（z家 总览「要你动手」里有入口）`
        : `🟠 平台号登录快过期：${r.name}\n还剩 ${Math.max(0, r.daysLeft)} 天（${when} 到期），趁有空在 CCBagB 重新登录一次（z家 总览「要你动手」里有入口）`;
      setMeta(key, JSON.stringify({ bad: true, since: new Date(now).toISOString() }));
      sent.push(text); await notifyFn(text);
    } else if (!bad && prev?.bad) {
      const text = `🟢 平台号登录续上了：${r.name}\n新的到期时间 ${r.expiresAt ? hm(Date.parse(r.expiresAt)) : '未知'}`;
      setMeta(key, JSON.stringify({ bad: false, since: new Date(now).toISOString() }));
      sent.push(text); await notifyFn(text);
    } else if (!prev) setMeta(key, JSON.stringify({ bad, since: new Date(now).toISOString() }));
  }
  return sent;
}

// ---- 等你拍板：桥的任务板里「去向是用户」的提问暂停（ws-up --ask 转给用户后 wait_kind=user，桥的团队板标「等你」）----
export function waitingForUser(boardFile) {
  let lines = []; try { lines = fs.readFileSync(boardFile, 'utf8').split('\n'); } catch { return null; }
  const out = [];
  for (const l of lines) {
    if (!l.startsWith('{')) continue;
    let d; try { d = JSON.parse(l); } catch { continue; }
    if (d.backlog || d.wait_kind !== 'user') continue;
    out.push({ id: d.id, name: d.short || String(d.what || '').slice(0, 20), question: d.ask?.title || '', kind: d.ask?.kind || '', since: d.ask?.at || d.paused_at || '', href: d.post || '' });
  }
  return out;
}

export async function todoData({ platforms = [], museQuota = null, boardFile, skip } = {}) {
  const expiry = await loginExpiries({ skip }).catch(() => []);
  const logins = platforms.filter(p => !p.disabled && (p.state === 'out' || p.state === 'unknown'))
    .map(p => ({ id: p.id, name: p.name, state: p.state, reason: p.reason || '', href: '/p#/system' }));
  const expiring = expiry.filter(r => r.state !== 'ok' && r.platform !== 'google').map(r => ({ ...r, href: '/p#/system' }));
  // Flow 登在 CCBagB 的 Google 账号里：哪个号都找不到 Google 登录凭证，或全过期，就是要登录
  const g = expiry.filter(r => r.platform === 'google');
  const flow = !g.length ? { state: 'out', reason: 'CCBagB 里找不到 Google 登录' }
    : g.every(r => r.state === 'expired') ? { state: 'out', reason: 'Google 登录已过期' }
    : !g.some(r => r.state === 'ok') ? { state: 'soon', reason: `Google 登录还剩 ${Math.max(...g.map(r => r.daysLeft))} 天` } : null;
  const muse = (museQuota || []).filter(a => a.loginState === 'not_logged_in' || a.loginState === 'pending_login').map(a => ({ id: a.label, slot: a.slot, name: a.label, reason: a.loginLabel || '待登录', href: '/p#/system#muse-accounts' }));
  return {
    logins, expiring, muse,
    flow: flow && { ...flow, href: 'https://labs.google/fx/tools/flow' },
    waiting: waitingForUser(boardFile),
    warnDays: EXPIRY_WARN_DAYS,
  };
}

// ---- 花了多少钱 ----
// Colab、Flow 只报账号余额：本月已用 = 相邻两次读数每次下降的量累加（整个账号的，谁用的都算）；回升（充值、返还、失败退回）单独记，不清掉已用。
// 两次读数之间先回升再用掉会互相抵消，是估算
const monthKey = (now) => { const d = new Date(now); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; };
const round2 = (n) => Math.round(n * 100) / 100;   // 来源：沿用原来的两位小数，colab usage 就报两位
const spendKey = (id, now) => `spendBase:${id}:${monthKey(now)}`;
const readBase = (id, now) => { try { return JSON.parse(getMeta(spendKey(id, now)) || 'null'); } catch { return null; } };
export function monthUsed(id, balance, now = Date.now()) {
  // 旧记录只有 balance/at：当时的 balance 就是本月起点
  const b = readBase(id, now) || { balance, at: new Date(now).toISOString() };
  const diff = balance - (b.last ?? b.balance), used = round2((b.used || 0) + Math.max(0, -diff)), added = round2((b.added || 0) + Math.max(0, diff));
  setMeta(spendKey(id, now), JSON.stringify({ ...b, last: balance, used, added }));
  return { used, added, since: b.at };
}
async function colabBalances(homes, now, shared) {
  return Promise.all(homes.map(async (h) => {
    const tag = path.basename(h), label = colabAccountLabel(h, HOME);
    const out = await run('colab', ['usage'], { env: { ...process.env, HOME: h } });
    const m = out && out.match(/Current balance:\s*([\d.]+)/);
    if (!m) return { label, error: '读不到余额（colab 命令行没登录或连不上）' };
    const balance = +m[1];
    return { label, balance, shared: shared.includes(`colab:${label}`), ...monthUsed(`colab:${tag}`, balance, now) };
  }));
}
// 生图生视频接口（NewAPI 中转）：令牌本月用量和额度。凭据只在本进程里读，不进页面
const MEDIA_ENV = path.join(HOME, '.config', 'bothouse', 'media-generation.env');
async function mediaApiUsage(now) {
  let base = '', key = '';
  try {
    for (const l of fs.readFileSync(MEDIA_ENV, 'utf8').split('\n')) { const [k, ...v] = l.split('='); if (k.trim() === 'BASE_URL') base = v.join('=').trim(); if (k.trim() === 'API_KEY') key = v.join('=').trim(); }
  } catch { return { error: '没配生图生视频接口' }; }
  if (!base || !key) return { error: '没配生图生视频接口' };
  const root = base.replace(/\/+$/, '').replace(/\/v1$/, ''), h = { authorization: 'Bearer ' + key };
  const d = new Date(now), last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  try {
    const [u, t] = await Promise.all([
      fetch(`${root}/v1/dashboard/billing/usage?start_date=${monthKey(now)}-01&end_date=${monthKey(now)}-${String(last).padStart(2, '0')}`, { headers: h, signal: AbortSignal.timeout(10000) }).then(r => r.json()),   // 来源：实测 1 秒内返回，留余量
      fetch(`${root}/api/usage/token/`, { headers: h, signal: AbortSignal.timeout(10000) }).then(r => r.json()),   // 来源：同上
    ]);
    const tok = t?.data || {};
    // NewAPI 照 OpenAI 旧账单接口，total_usage 单位是美分（实测本月 3739.9 = 令牌累计用量 18699500 ÷ 每美元 500000 × 100）
    return { usedUsd: Number.isFinite(+u?.total_usage) ? +u.total_usage / 100 : null, unlimited: !!tok.unlimited_quota };
  } catch (e) { return { error: '接口没连上：' + e.message }; }
}
const FLOW_URL = 'https://labs.google/fx/tools/flow';
const GFLOW_TIMEOUT_MS = 25000;   // 来源：实测 gflow credits list --json 约 9.4 秒返回（经代理走页面读取），留余量
const runRaw = (cmd, args, opts = {}) => new Promise((ok) => execFile(cmd, args, { timeout: GFLOW_TIMEOUT_MS, ...opts }, (e, out, err) => ok({ ok: !e, stdout: String(out || ''), stderr: String(err || '') })));
// Google Flow：本机 gflow-cli 只读查各已存账号积分（--lease-wait 0：正生视频占着配置时不阻塞等待）
export function parseFlowCredits(raw, now = Date.now(), shared = []) {
  let d = null;
  try { d = JSON.parse(String(raw || '').trim()); } catch {}
  if (!d || typeof d !== 'object') return { href: FLOW_URL, error: '读不到积分（gflow 命令行没返回）' };
  if (d.status === 'fail' || d.error) {
    const cls = d.error?.class || '';
    const msg = cls === 'ProfileLockedError' ? 'Flow 正在生视频，稍后再读' : (d.error?.title || 'Flow 积分读取失败');
    return { href: FLOW_URL, error: msg };
  }
  const list = Array.isArray(d.profiles) ? d.profiles : [];
  if (!list.length) return { href: FLOW_URL, error: 'gflow 里还没有已登录账号' };
  const accounts = list.map((p) => {
    const label = p.profile || p.email || '主号';
    if (!p.authenticated || typeof p.credits !== 'number' || !Number.isFinite(p.credits)) {
      return { label, email: p.email || '', error: p.error || 'Flow 登录态已失效' };
    }
    const balance = p.credits;
    return { label, email: p.email || '', balance, shared: shared.includes(`flow:${label}`), ...monthUsed(`flow:${p.profile || p.email || 'default'}`, balance, now) };
  });
  return { href: FLOW_URL, accounts };
}
export async function flowCredits(now = Date.now(), execGflow = () => runRaw('gflow', ['--lease-wait', '0', 'credits', 'list', '--json']), shared = []) {
  const r = await execGflow();
  if (!r || (!r.stdout && !r.ok)) return { href: FLOW_URL, error: '读不到积分（gflow 命令行连不上或超时）' };
  return parseFlowCredits(r.stdout, now, shared);
}
let SPEND = { at: 0, v: null };
const SPEND_TTL = 60 * 60e3;   // 来源：用户 11-29「colab之类的没必要10min一读吧」，改成一小时一读；有人打开总览时才读，另外换月由守护进程读一次当本月起点
export async function spendData(homes, now = Date.now(), opts = {}) {
  if (SPEND.v && now - SPEND.at < SPEND_TTL && monthKey(SPEND.at) === monthKey(now) && !opts.readFlow) return SPEND.v;
  const shared = opts.shared || [];
  const [colab, api, flow] = await Promise.all([colabBalances(homes, now, shared), mediaApiUsage(now), flowCredits(now, opts.readFlow, shared)]);
  const v = { at: new Date(now).toISOString(), colab, api, flow };
  if (!opts.readFlow) SPEND = { at: now, v };
  return v;
}

// 换月记起点：1 号当天守护进程读一次，不等有人打开总览；没读全（如 Flow 正占着）就当天再读，读取本身仍受一小时一读管着。
// 只在 1 号读，哪个号一直读不到也不会整月每小时去开 gflow
export async function monthStartTick(homes, { shared = [], now = Date.now(), read = spendData } = {}) {
  const started = JSON.parse(getMeta('spendMonthStart') || 'null');
  if (started === monthKey(now) || new Date(now).getDate() !== 1) return false;
  const v = await read(homes, now, { shared });
  if (v.colab.every(c => !c.error) && Array.isArray(v.flow?.accounts) && v.flow.accounts.every(a => !a.error)) setMeta('spendMonthStart', JSON.stringify(monthKey(now)));
  return true;
}

// ---- 片子做到哪了 ----
const QUEUE_STATE = path.join(HOME, '.cc-connect-maomao', 'data', 'colab-team-queue', 'state.json');   // colab-team-queue 技能写的共享状态
export function progressData({ queueFile = QUEUE_STATE } = {}) {
  const q = readJsonFile(queueFile);
  const tasks = q ? Object.values(q.tasks || {}) : null;
  const colabQueue = tasks && tasks.filter(t => t && !['done', 'failed', 'cancelled', 'canceled'].includes(t.status))
    .map(t => ({ id: t.task_id, title: t.title, status: t.status, owner: t.owner || '', since: t.started_at || t.created_at || '' }));
  // 待发：z家 发布记录里还有平台没发出去的期
  const pending = [];
  try {
    for (const ep of episodes()) {
      const ts = getTasks(ep.id);
      const left = ts.filter(t => !['published', 'skipped'].includes(t.state));
      if (!ts.length || left.length) pending.push({ id: ep.id, name: String(ep.name || ep.id).split(/[｜|]/)[0].trim(), schedule: ep.schedule || '', left: left.length, total: ts.length });
    }
  } catch {}
  return { colabQueue, pending };
}
