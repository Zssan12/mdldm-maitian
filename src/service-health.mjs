// z家自身服务健康：素材云盘同步、发布守护、流量采集、本机渲染排队锁、灵感收藏箱。只读本机接口、状态和数据库。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { db, getMeta, setMeta } from './db.mjs';
import { notifyDiscordAlert } from './discord.mjs';
import { resolveMediaHubUrl } from './media-hub-proxy.mjs';
import { accountTargets } from './account-targets.mjs';
import { bridgeConfigOf, fetchBridgeJson, readJsonFile } from './bridge-client.mjs';

const HOME = os.homedir();
const expandHome = (p) => (typeof p === 'string' && p.startsWith('~/') ? path.join(HOME, p.slice(2)) : p);
const run = (cmd, args) => new Promise((ok) => execFile(cmd, args, { timeout: 8000 }, (e, out) => ok(e ? null : String(out))));   // 来源：沿用 gateway.mjs 本机命令 8 秒超时
const probeValue = (probe, fallback) => probe === undefined ? fallback() : (typeof probe === 'function' ? probe() : probe);
const isoMs = (v) => Number.isFinite(+v) && +v > 0 ? new Date(+v).toISOString() : '';
const isoSec = (v) => Number.isFinite(+v) && +v > 0 ? new Date(+v * 1000).toISOString() : '';
const latestIso = (list) => list.filter(Boolean).sort((a, b) => Date.parse(b) - Date.parse(a))[0] || '';
const card = (id, name, state, lastSuccessAt, detail, error = '', href = '') => ({ id, name, state, lastSuccessAt, detail, error, href });
const rememberOk = (key, ok, now) => {
  if (!ok) return getMeta(key) || '';
  const iso = new Date(now).toISOString();
  setMeta(key, iso);
  return iso;
};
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
  const h = readJsonFile(path.join(lockDir, name));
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
  const holder = readJsonFile(path.join(lockDir, 'holder.json'));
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
  const raw = readJsonFile(f);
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
async function fetchHealthJson(url) {
  const r = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(INSPIRATION_TIMEOUT_MS) });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}
async function inspirationHealth(config, probe, now = Date.now()) {
  const c = config.inspiration || {};
  const api = String(c.api || '').replace(/\/$/, '');
  const href = config.gateway?.inspirationUrl || api;
  const fallbackApi = String(c.fallbackApi || config.gateway?.inspirationUrl || '').replace(/\/$/, '');
  const prevOk = () => getMeta('inspirationOkAt') || '';
  let st = {};
  try { st = JSON.parse(getMeta('inspirationCheck') || '{}'); } catch {}
  if (!(st.api === api && now - st.at < INSPIRATION_EVERY_MS)) {
    const fails = st.api === api ? st.fails || 0 : 0;
    try {
      await probeValue(probe, async () => {
        try { return await fetchHealthJson(api); }
        catch (err) {
          if (fallbackApi && fallbackApi !== api && /^https?:\/\//i.test(fallbackApi)) {
            return await fetchHealthJson(fallbackApi);
          }
          throw err;
        }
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

async function auExitHealth(cfg, probe, now = Date.now()) {
  const bin = cfg.tailscaleBin || '/opt/homebrew/bin/tailscale';
  const sock = cfg.tailscaleSocket || '/var/run/tailscaled.socket';
  const raw = await probeValue(probe, () => run(bin, [`--socket=${sock}`, 'status', '--json']));
  let d = null;
  try { d = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch {}
  if (!d || d.BackendState !== 'Running' || !d.ExitNodeStatus?.Online) {
    const last = rememberOk('auExitOkAt', false, now);
    return card('au-exit', '澳洲出口', 'bad', last, 'Tailscale Exit Node', d ? 'Exit Node 未连接或离线' : 'Tailscale 状态读不到', '#sec-machines');
  }
  const last = rememberOk('auExitOkAt', true, now);
  const ip = String((d.ExitNodeStatus.TailscaleIPs || [])[0] || '').split('/')[0] || '100.112.15.49';
  const health = Array.isArray(d.Health) ? d.Health : [];
  const ctrlWarn = health.some(h => /coordination server/i.test(String(h)));
  const detail = ctrlWarn ? `出口 ${ip} 在线 · 控制面连接受限` : `出口 ${ip} 在线`;
  return card('au-exit', '澳洲出口', ctrlWarn ? 'warn' : 'ok', last, detail, '', '#sec-machines');
}

async function egressGuardHealth(cfg, probe, now = Date.now()) {
  const pfFile = cfg.pfConf || '/etc/pf.conf';
  const res = await probeValue(probe, async () => {
    const [pfOut, routesOut] = await Promise.all([
      run('launchctl', ['print', 'system/local.tailscale-egress-guard']),
      run('launchctl', ['print', 'system/local.ts-au-routes']),
    ]);
    let pfConf = '', pfErr = '';
    try { pfConf = fs.readFileSync(pfFile, 'utf8'); }
    catch (err) { pfErr = err?.code || err?.message || '读取失败'; }
    return { pfOut, routesOut, pfConf, pfErr };
  });
  const pfErr = res?.pfErr ? String(res.pfErr) : '';
  const pfAnchored = !pfErr && /anchor\s+"local\.tailscale-egress-guard"/.test(res?.pfConf || '');
  const guardLoaded = !!res?.pfOut;
  const routesLoaded = !!res?.routesOut && /last exit code\s*=\s*0/.test(res.routesOut);
  const ok = pfAnchored && guardLoaded && routesLoaded;
  const last = rememberOk('egressGuardOkAt', ok, now);
  const errs = [];
  if (pfErr) errs.push(`无法读取 ${pfFile}（${pfErr}，需检查 0644 权限）`);
  else if (!pfAnchored) errs.push('PF 锚点未挂载');
  if (!guardLoaded) errs.push('PF 守卫未加载');
  if (!routesLoaded) errs.push('出口路由守护异常');
  return card('egress-guard', '防漏流守卫', ok ? 'ok' : 'bad', last, 'PF 锚点与路由守护', errs.join('；'), '#sec-machines');
}

// Muse 隧道：SSH 端口转发经 Tailscale DERP(syd) 到 Oracle 18620（远端 /health 本机约 0.20s，跨中继 14 次实测 0.96–9.27s），单次超时不报红
const MUSE_TUNNEL_TIMEOUT_MS = 12000;   // 来源：实测经 Tailscale DERP(syd) 隧道请求 18610/health 14 次耗时 0.96–9.27s，取 12 秒覆盖尾部抖动
const MUSE_TUNNEL_BAD_AFTER = 2;   // 来源：沿用本文件 inspirationHealth 连续失败 2 次才报红的防抖策略
async function museTunnelHealth(cfg, probe, now = Date.now()) {
  const url = String(cfg.museTunnelUrl || 'http://127.0.0.1:18610/health');
  let st = {};
  try { st = JSON.parse(getMeta('museTunnelCheck') || '{}'); } catch {}
  const prevFails = st.url === url ? st.fails || 0 : 0;
  try {
    const h = await probeValue(probe, async () => {
      const r = await fetch(url, { signal: AbortSignal.timeout(MUSE_TUNNEL_TIMEOUT_MS) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    });
    if (!h?.ok) throw new Error('远端 Muse 网关未就绪');
    const last = rememberOk('museTunnelOkAt', true, now);
    setMeta('museTunnelCheck', JSON.stringify({ url, at: now, fails: 0 }));
    const slots = h?.pool?.available_slots;
    const detail = `Oracle 2核12G 隧道在线${slots != null ? `（${slots} 槽位）` : ''}`;
    return card('muse-tunnel', 'Muse 隧道', 'ok', last, detail, '', '#sec-muse');
  } catch (e) {
    const err = e.message === '远端 Muse 网关未就绪' ? e.message : 'Muse 隧道连不上：' + e.message;
    const fails = prevFails + 1;
    setMeta('museTunnelCheck', JSON.stringify({ url, at: now, fails, error: err }));
    const last = rememberOk('museTunnelOkAt', false, now);
    const bad = fails >= MUSE_TUNNEL_BAD_AFTER;
    const detail = bad ? 'Oracle 2核12G 隧道' : `Oracle 2核12G 隧道，${hm(new Date(now).toISOString())} 探测异常，下次复查`;
    return card('muse-tunnel', 'Muse 隧道', bad ? 'bad' : 'warn', last, detail, bad ? err : '', '#sec-muse');
  }
}

async function bothouseHealth(config, probe, now = Date.now()) {
  const c = bridgeConfigOf(config);
  const res = await probeValue(probe, async () => {
    const [lc, api] = await Promise.all([
      run('launchctl', ['list', 'local.bothouse.main']),
      fetchBridgeJson(config, '/api/v1/roles', { baseUrl: c.management, timeoutMs: 2500 }),
    ]);
    return { lc, api };
  });
  const pid = +(res?.lc?.match(/"PID"\s*=\s*(\d+)/) || [])[1] || 0;
  const apiOk = !!res?.api?.ok;
  const ok = pid > 0 && apiOk;
  const last = rememberOk('bothouseOkAt', ok, now);
  const err = !pid ? '主桥进程没在跑' : !apiOk ? `主桥管理接口连不上：${res?.api?.error || '未知错误'}` : '';
  return card('bothouse', 'Bothouse 主桥', ok ? 'ok' : 'bad', last, pid ? `主桥运行中（pid ${pid}）` : 'launchd 未检测到主桥', err, c.bothouseUrl ? '/go/bothouse' : '#sec-roles');
}

const MICRO_NODE_CONNECT_TIMEOUT_S = 8;   // 来源：实测经澳洲出口至 149.118.64.254 单次 SYN 丢包重传后连接约 3.16s、叠加 SSH 握手约 4.8s，取 8 秒覆盖偶发重传
const MICRO_NODE_EXEC_TIMEOUT_MS = 12000;   // 来源：沿用 gateway.mjs linuxServerStat 12000ms SSH 总时限
const MICRO_NODE_BAD_AFTER = 2;   // 来源：沿用本文件 museTunnelHealth 连续失败 2 次才报红的防抖策略，过滤跨洲链路偶发丢包

const runDetailed = (cmd, args, timeout = MICRO_NODE_EXEC_TIMEOUT_MS) => new Promise((resolve) => {
  execFile(cmd, args, { timeout }, (err, stdout, stderr) => {
    resolve({
      ok: !err,
      stdout: String(stdout || ''),
      stderr: String(stderr || ''),
      code: err && typeof err.code === 'number' ? err.code : 0,
      killed: !!err?.killed,
      error: err ? (err.killed ? '探测超时' : (String(stderr || '').trim().split('\n').pop() || err.message)) : '',
    });
  });
});

async function microNodeHealth(cfg, probe, now = Date.now()) {
  const svc = cfg.service || 'sing-box';
  const raw = await probeValue(probe, () => {
    const args = ['-o', 'BatchMode=yes', '-o', `ConnectTimeout=${MICRO_NODE_CONNECT_TIMEOUT_S}`];
    if (cfg.port) args.push('-p', String(cfg.port));
    if (cfg.key) args.push('-i', expandHome(cfg.key));
    args.push(cfg.user ? `${cfg.user}@${cfg.host}` : cfg.host, `systemctl is-active ${svc}`);
    return runDetailed('ssh', args);
  });
  const baseDetail = `${cfg.label || 'sydney-micro'} · ${svc}`;
  const targetKey = `${cfg.host || ''}:${svc}`;
  let st = {};
  try { st = JSON.parse(getMeta('microNodeCheck') || '{}'); } catch {}
  const prevFails = st.target === targetKey ? st.fails || 0 : 0;

  const svcState = typeof raw === 'string'
    ? raw.trim()
    : (raw && typeof raw === 'object' ? String(raw.stdout || '').trim() : '');
  const transportErr = typeof raw === 'string'
    ? (svcState ? '' : '探测无输出')
    : (raw == null ? '节点连不上或探测超时' : (!svcState ? (raw.error || '节点连不上或探测超时') : ''));

  if (svcState === 'active') {
    setMeta('microNodeCheck', JSON.stringify({ target: targetKey, at: now, fails: 0 }));
    const last = rememberOk('microNodeOkAt', true, now);
    return card('micro-node', cfg.name || '1核1G 节点', 'ok', last, baseDetail, '', '#sec-machines');
  }
  if (!transportErr && svcState) {
    const errMsg = `${svc} 服务未运行（${svcState}）`;
    setMeta('microNodeCheck', JSON.stringify({ target: targetKey, at: now, fails: prevFails + 1, error: errMsg }));
    const last = rememberOk('microNodeOkAt', false, now);
    return card('micro-node', cfg.name || '1核1G 节点', 'bad', last, baseDetail, errMsg, '#sec-machines');
  }

  const fails = prevFails + 1;
  const errMsg = `节点探测失败：${transportErr}`;
  setMeta('microNodeCheck', JSON.stringify({ target: targetKey, at: now, fails, error: errMsg }));
  const last = rememberOk('microNodeOkAt', false, now);
  const bad = fails >= MICRO_NODE_BAD_AFTER;
  const detail = bad ? baseDetail : `${baseDetail}，${hm(new Date(now).toISOString())} 探测超时，下次复查`;
  return card('micro-node', cfg.name || '1核1G 节点', bad ? 'bad' : 'warn', last, detail, bad ? errMsg : '', '#sec-machines');
}

export async function serviceHealth(config, probes = {}, now = Date.now()) {
  const ex = config.gateway?.extraServices || {};
  const [assets, daemon, render, insp, auExit, egressGuard, museTunnel, bothouse, microNode] = await Promise.all([
    mediaSyncHealth(config, probes.media, now),
    daemonHealth(probes.launchctl, now),
    renderQueueHealth(probes.renderLock),
    config.inspiration?.api ? inspirationHealth(config, probes.inspiration, now) : null,
    ex.auExit ? auExitHealth(typeof ex.auExit === 'object' ? ex.auExit : {}, probes.auExit, now) : null,
    ex.egressGuard ? egressGuardHealth(typeof ex.egressGuard === 'object' ? ex.egressGuard : {}, probes.egressGuard, now) : null,
    ex.museTunnel && config.muse?.enabled !== false ? museTunnelHealth(typeof ex.museTunnel === 'object' ? ex.museTunnel : {}, probes.museTunnel, now) : null,
    ex.bothouse ? bothouseHealth(config, probes.bothouse, now) : null,
    ex.microNode?.host ? microNodeHealth(ex.microNode, probes.microNode, now) : null,
  ]);
  return [
    assets, daemon, metricsHealth(config, now), render,
    ...(config.muse?.enabled === false ? [] : [museHealth(config)]),
    ...(insp ? [insp] : []),
    ...[auExit, egressGuard, museTunnel, bothouse, microNode].filter(Boolean),
  ];
}

// 出事推 Discord：只在「好 → 坏」和「坏 → 好」时各推一次，状态没变不重发（借 Uptime Kuma 的做法）。「注意」（还没记录、正在跑）不推。
// 每项上一次的状态记在 meta 表 healthPush:<id>，守护进程重启后接着比。
export async function pushHealthChanges(rows, { now = Date.now(), notifyFn = notifyDiscordAlert } = {}) {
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
