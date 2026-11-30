// z家自身服务健康：素材云盘同步、发布守护、流量采集、本机渲染排队锁、灵感收藏箱。只读本机接口、状态和数据库。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { db, getMeta, setMeta } from './db.mjs';
import { notifyDiscord } from './discord.mjs';
import { resolveMediaHubUrl } from './media-hub-proxy.mjs';
import { accountTargets } from './account-targets.mjs';

const HOME = os.homedir();
const run = (cmd, args) => new Promise((ok) => execFile(cmd, args, { timeout: 8000 }, (e, out) => ok(e ? null : String(out))));   // 来源：沿用 gateway.mjs 本机命令 8 秒超时
const readJSON = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const probeValue = (probe, fallback) => probe === undefined ? fallback() : (typeof probe === 'function' ? probe() : probe);
const isoMs = (v) => Number.isFinite(+v) && +v > 0 ? new Date(+v).toISOString() : '';
const isoSec = (v) => Number.isFinite(+v) && +v > 0 ? new Date(+v * 1000).toISOString() : '';
const latestIso = (list) => list.filter(Boolean).sort((a, b) => Date.parse(b) - Date.parse(a))[0] || '';
const card = (id, name, state, lastSuccessAt, detail, error = '', href = '') => ({ id, name, state, lastSuccessAt, detail, error, href });
const hm = (iso) => { const d = new Date(iso); return Number.isNaN(+d) ? '' : `${d.getMonth() + 1}-${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
// 「该跑没跑」：上次成功离现在超过「周期 + 一个周期的宽限」就算没跑（来源：沿用 Healthchecks 的 period + grace 判定，宽限取一个周期）
const overdue = (lastIso, periodMs, now) => !!lastIso && now - Date.parse(lastIso) > 2 * periodMs;

async function mediaSyncHealth(config, probe, now = Date.now()) {
  try {
    const h = await probeValue(probe, async () => {
      const r = await fetch(`${resolveMediaHubUrl(config)}/api/health`, { signal: AbortSignal.timeout(1500) });   // 来源：沿用 media-hub-supervisor.mjs 本地回环 1500ms
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    });
    const cs = h?.cloud_sync;
    if (!cs) return card('assets-sync', '素材同步', 'bad', '', '素材服务在线', '健康接口里没有云盘同步状态', '/assets');
    const last = isoSec(cs.last_ok_at);
    if (cs.last_error) return card('assets-sync', '素材同步', 'bad', last, '自动云盘同步', String(cs.last_error), '/assets');
    if (cs.running) return card('assets-sync', '素材同步', 'warn', last, '正在同步云盘', '', '/assets');
    const mins = cs.interval_sec > 0 ? Math.round(cs.interval_sec / 60) : 0;
    if (mins && overdue(last, cs.interval_sec * 1000, now)) return card('assets-sync', '素材同步', 'bad', last, `每 ${mins} 分钟自动检查云盘`, `该跑没跑：上次成功是 ${hm(last)}`, '/assets');
    return card('assets-sync', '素材同步', last ? 'ok' : 'warn', last, mins ? `每 ${mins} 分钟自动检查云盘` : '自动同步未打开', last ? '' : '还没有成功同步记录', '/assets');
  } catch (e) {
    return card('assets-sync', '素材同步', 'bad', '', '素材服务健康接口', '素材服务连不上：' + e.message, '/assets');
  }
}

const DAEMON_PERIOD_MS = 30 * 60e3;   // 来源：沿用守护循环里最长的常规周期（扫分发计划 30 分钟一次），循环本身每轮歇 5 分钟
async function daemonHealth(probe, now = Date.now()) {
  const out = await probeValue(probe, () => run('launchctl', ['list', 'com.maitian.daemon']));
  const pid = +(out?.match(/"PID"\s*=\s*(\d+)/) || [])[1] || 0;
  const last = isoMs(getMeta('daemonOkAt'));
  const err = getMeta('daemonError') || '';
  if (!pid) return card('publish-daemon', '发布守护', 'bad', last, 'launchd 里没有运行中的守护进程', err || '守护进程没在跑', '/p#/system');
  if (err) return card('publish-daemon', '发布守护', 'bad', last, `守护进程运行中（pid ${pid}）`, err, '/p#/system');
  if (overdue(last, DAEMON_PERIOD_MS, now)) return card('publish-daemon', '发布守护', 'bad', last, `守护进程运行中（pid ${pid}）`, `该跑没跑：守护循环上次跑完是 ${hm(last)}`, '/p#/system');
  return card('publish-daemon', '发布守护', last ? 'ok' : 'warn', last, `守护进程运行中（pid ${pid}）`, last ? '' : '这一版还没收到守护循环心跳', '/p#/system');
}

const METRICS_DUE_HOUR = 12;   // 来源：守护进程每天上午 10 点后采一次流量；调研原话「采集该每天上午跑，到中午还没跑就报」
function metricsHealth(config = {}, now = Date.now()) {
  try {
    const metaOk = isoMs(getMeta('metricsSuccessAt'));
    const metaErr = getMeta('metricsError') || '';
    const metricRow = db.prepare('SELECT MAX(collected_at) AS at FROM metrics').get() || {};
    let activeIds = null;
    try { activeIds = new Set(accountTargets(config || {}).map(t => t.id)); } catch {}
    const allAccounts = db.prepare('SELECT platform AS id, synced_at AS syncedAt, error FROM account_traffic_state').all();
    const accounts = activeIds ? allAccounts.filter(a => activeIds.has(a.id)) : allAccounts;
    const accountErr = accounts.filter(a => a.error).map(a => `${a.id}：${a.error}`)[0] || '';
    const last = latestIso([metaOk, metricRow.at, ...accounts.map(a => a.syncedAt)]);
    const day0 = new Date(now); day0.setHours(0, 0, 0, 0);
    const missed = new Date(now).getHours() >= METRICS_DUE_HOUR && !(metaOk && Date.parse(metaOk) >= +day0);
    // 若失败原因只是停用前留下的「部分账号采集失败」，且当前启用账号均无报错，则不再把停用账号当红灯报
    const stalePartialErr = /^账号作品采集失败：部分账号采集失败/.test(metaErr) && allAccounts.some(a => a.error) && !accountErr;
    const effectiveMetaErr = stalePartialErr ? '' : metaErr;
    const err = effectiveMetaErr || accountErr || (missed ? `该跑没跑：今天上午没采到流量${metaOk ? `，上次成功是 ${hm(metaOk)}` : ''}` : '');
    return card('traffic-metrics', '流量采集', err ? 'bad' : last ? 'ok' : 'warn', last, accounts.length ? `${accounts.length} 个账号有采集状态` : '按发布工程采集', err || (last ? '' : '还没有成功采集记录'), '/p#/traffic');
  } catch (e) {
    return card('traffic-metrics', '流量采集', 'bad', '', '读取流量采集状态', e.message, '/p#/traffic');
  }
}

function renderLockFile(lockDir, name) {
  const h = readJSON(path.join(lockDir, name));
  if (!h?.at) return h;
  const at = new Date(h.at);
  return { ...h, at: Number.isNaN(+at) ? '' : at.toISOString() };
}

async function renderQueueHealth(probe) {
  const bin = process.env.RENDER_LOCK_BIN || (fs.existsSync(path.join(HOME, '.local', 'bin', 'render-lock')) ? path.join(HOME, '.local', 'bin', 'render-lock') : 'render-lock');
  const lockDir = process.env.RENDER_LOCK_DIR || path.join(HOME, '.render-lock');
  const lastRun = renderLockFile(lockDir, 'last-run.json');
  const out = await probeValue(probe, () => run(bin, ['--status']));
  if (!out) return card('render-queue', '渲染排队', 'bad', lastRun?.at || '', '本机重渲染单锁', 'render-lock 状态读不到', '/home');
  const holder = readJSON(path.join(lockDir, 'holder.json'));
  const busy = /^占用中/m.test(out);
  const known = busy || /^空闲/m.test(out);
  const detail = busy ? `占用中${holder?.since ? `，${holder.since} 起` : ''}` : /^空闲/m.test(out) ? '空闲，没有重渲染在跑' : out.trim().split('\n')[0];
  // 排队锁能读、能占就是好的；某一条片子自己失败或被人停掉，由那条活负责，不算服务坏（用户 11-30「为什么老报这种错」）
  const last = lastRun?.ok === false ? `；上一条没跑完：${lastRun.error || '未知错误'}` : '';
  return card('render-queue', '渲染排队', known ? 'ok' : 'warn', lastRun?.ok ? lastRun.at : '', detail + last, known ? '' : '状态输出不认识', '/home');
}

// Muse：读 MuseBridge 任务记录。单次失败重抽常见，最近完成的任务连着失败才算坏
const MUSE_FAIL_STREAK = 3;   // 来源：实测 11-29 MuseBridge 最近 200 条，连败≥2 有 9 段、≥3 有 4 段、≥4 有 1 段，取 3 只报成串失败
function museHealth(config) {
  const f = config.muse?.bridgeTasksPath || path.join(HOME, 'Applications', 'MuseBridge', 'tasks.json');
  if (!fs.existsSync(f)) return card('muse', 'Muse', 'warn', '', 'MuseBridge 任务记录', '没找到 Muse 任务记录', '/home');
  const raw = readJSON(f);
  if (!raw) return card('muse', 'Muse', 'bad', '', 'MuseBridge 任务记录', '读 Muse 任务记录失败', '/home');
  const done = Object.values(raw).filter(t => t?.status === 'completed' || t?.status === 'failed').sort((a, b) => Number(b.created_at || 0) - Number(a.created_at || 0));
  const lastOk = done.find(t => t.status === 'completed');
  const last = lastOk ? isoSec(lastOk.created_at) : '';
  let streak = 0; while (streak < done.length && done[streak].status === 'failed') streak++;
  if (streak >= MUSE_FAIL_STREAK) {
    const msg = String(done[0].error?.message || done[0].error?.code || '未知错误').replace(/https?:\/\/\S+|sandbox:\/\/\S+/g, '…').slice(0, 200);
    return card('muse', 'Muse', 'bad', last, '出图出视频', `最近 ${streak} 条连着失败：${msg}`, '/home');
  }
  return card('muse', 'Muse', last ? 'ok' : 'warn', last, '出图出视频', last ? '' : '还没有成功记录', '/home');
}

// 灵感收藏箱（11-29 起在 Win 笔记本上跑 Karakeep）：打它自带的健康接口，连不上就算坏。
// 配了 config.inspiration.api 才查；mention 填真人的 Discord id，坏了和恢复时推送带上 @（用户 11-29「要是win出问题了@我就行」）
// 一小时查一次，连着两次不通才算坏：用户 11-30「检测的太频繁了 我一般很少存东西」；笔记本睡一会儿就醒（实测 11-30 两次各约 5 分钟）不值得叫人
const INSPIRATION_EVERY_MS = 60 * 60e3;   // 来源：同上，用户要求降频
const INSPIRATION_BAD_AFTER = 2;   // 来源：同上，隔一小时复查仍不通才报
const INSPIRATION_TIMEOUT_MS = 8000;   // 来源：沿用本文件本机命令 8 秒超时；收藏箱走 Tailscale 到笔记本，比回环慢
async function inspirationHealth(config, probe, now = Date.now()) {
  const c = config.inspiration || {};
  const api = String(c.api || '').replace(/\/$/, '');
  const href = config.gateway?.inspirationUrl || api;
  const prevOk = () => getMeta('inspirationOkAt') || '';
  let st = {};
  try { st = JSON.parse(getMeta('inspirationCheck') || '{}'); } catch {}
  if (!(st.api === api && now - st.at < INSPIRATION_EVERY_MS)) {
    const fails = st.api === api ? st.fails || 0 : 0;
    try {
      await probeValue(probe, async () => {
        const r = await fetch(`${api}/api/health`, { signal: AbortSignal.timeout(INSPIRATION_TIMEOUT_MS) });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      });
      setMeta('inspirationOkAt', new Date(now).toISOString());
      st = { api, at: now, fails: 0 };
    } catch (e) {
      st = { api, at: now, fails: fails + 1, error: e.message };
    }
    setMeta('inspirationCheck', JSON.stringify(st));
  }
  const bad = st.fails >= INSPIRATION_BAD_AFTER;
  const where = c.where || 'Karakeep';
  const detail = st.fails && !bad ? `${where}，${hm(new Date(st.at).toISOString())} 查时没连上，一小时后复查` : where;
  return { ...card('inspiration', '灵感收藏箱', bad ? 'bad' : st.fails ? 'warn' : 'ok', prevOk(), detail, bad ? '收藏箱连不上：' + st.error : '', href), mention: c.mention || '' };
}

export async function serviceHealth(config, probes = {}, now = Date.now()) {
  const [assets, daemon, render, insp] = await Promise.all([
    mediaSyncHealth(config, probes.media, now),
    daemonHealth(probes.launchctl, now),
    renderQueueHealth(probes.renderLock),
    config.inspiration?.api ? inspirationHealth(config, probes.inspiration, now) : null,
  ]);
  return [assets, daemon, metricsHealth(config, now), render, ...(config.muse?.enabled === false ? [] : [museHealth(config)]), ...(insp ? [insp] : [])];
}

// 出事推 Discord：只在「好 → 坏」和「坏 → 好」时各推一次，状态没变不重发（借 Uptime Kuma 的做法）。「注意」（还没记录、正在跑）不推。
// 每项上一次的状态记在 meta 表 healthPush:<id>，守护进程重启后接着比。
export async function pushHealthChanges(rows, { now = Date.now(), notifyFn = notifyDiscord } = {}) {
  const sent = [];
  for (const r of rows) {
    const key = `healthPush:${r.id}`;
    let prev = null; try { prev = JSON.parse(getMeta(key) || 'null'); } catch {}
    const bad = r.state === 'bad';
    if (bad && !prev?.bad) {
      const since = new Date(now).toISOString();
      const text = `${r.mention ? `<@${r.mention}> ` : ''}🔴 z家服务坏了：${r.name}\n几点起：${hm(since)}\n错误：${r.error || '未知'}${r.lastSuccessAt ? `\n上次成功：${hm(r.lastSuccessAt)}` : ''}`;
      setMeta(key, JSON.stringify({ bad: true, since }));
      sent.push(text); await notifyFn(text);
    } else if (!bad && prev?.bad) {
      const mins = Math.max(1, Math.round((now - Date.parse(prev.since)) / 60e3));
      const text = `${r.mention ? `<@${r.mention}> ` : ''}🟢 z家服务恢复了：${r.name}\n从 ${hm(prev.since)} 坏到现在，约 ${mins} 分钟`;
      setMeta(key, JSON.stringify({ bad: false, since: new Date(now).toISOString() }));
      sent.push(text); await notifyFn(text);
    } else if (!prev) setMeta(key, JSON.stringify({ bad, since: new Date(now).toISOString() }));
  }
  return sent;
}
