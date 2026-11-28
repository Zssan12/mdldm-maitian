// z家自身服务健康：素材云盘同步、发布守护、流量采集、本机渲染排队锁。只读本机接口、状态和数据库。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { db, getMeta } from './db.mjs';
import { resolveMediaHubUrl } from './media-hub-proxy.mjs';

const HOME = os.homedir();
const run = (cmd, args) => new Promise((ok) => execFile(cmd, args, { timeout: 8000 }, (e, out) => ok(e ? null : String(out))));   // 来源：沿用 gateway.mjs 本机命令 8 秒超时
const readJSON = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const probeValue = (probe, fallback) => probe === undefined ? fallback() : (typeof probe === 'function' ? probe() : probe);
const isoMs = (v) => Number.isFinite(+v) && +v > 0 ? new Date(+v).toISOString() : '';
const isoSec = (v) => Number.isFinite(+v) && +v > 0 ? new Date(+v * 1000).toISOString() : '';
const latestIso = (list) => list.filter(Boolean).sort((a, b) => Date.parse(b) - Date.parse(a))[0] || '';
const card = (id, name, state, lastSuccessAt, detail, error = '', href = '') => ({ id, name, state, lastSuccessAt, detail, error, href });

async function mediaSyncHealth(config, probe) {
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
    return card('assets-sync', '素材同步', last ? 'ok' : 'warn', last, mins ? `每 ${mins} 分钟自动检查云盘` : '自动同步未打开', last ? '' : '还没有成功同步记录', '/assets');
  } catch (e) {
    return card('assets-sync', '素材同步', 'bad', '', '素材服务健康接口', '素材服务连不上：' + e.message, '/assets');
  }
}

async function daemonHealth(probe) {
  const out = await probeValue(probe, () => run('launchctl', ['list', 'com.maitian.daemon']));
  const pid = +(out?.match(/"PID"\s*=\s*(\d+)/) || [])[1] || 0;
  const last = isoMs(getMeta('daemonOkAt'));
  const err = getMeta('daemonError') || '';
  if (!pid) return card('publish-daemon', '发布守护', 'bad', last, 'launchd 里没有运行中的守护进程', err || '守护进程没在跑', '/p#/system');
  if (err) return card('publish-daemon', '发布守护', 'bad', last, `守护进程运行中（pid ${pid}）`, err, '/p#/system');
  return card('publish-daemon', '发布守护', last ? 'ok' : 'warn', last, `守护进程运行中（pid ${pid}）`, last ? '' : '这一版还没收到守护循环心跳', '/p#/system');
}

function metricsHealth() {
  try {
    const metaOk = isoMs(getMeta('metricsSuccessAt'));
    const metaErr = getMeta('metricsError') || '';
    const metricRow = db.prepare('SELECT MAX(collected_at) AS at FROM metrics').get() || {};
    const accounts = db.prepare('SELECT platform AS id, synced_at AS syncedAt, error FROM account_traffic_state').all();
    const accountErr = accounts.filter(a => a.error).map(a => `${a.id}：${a.error}`)[0] || '';
    const last = latestIso([metaOk, metricRow.at, ...accounts.map(a => a.syncedAt)]);
    const err = metaErr || accountErr;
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
  let state = known ? 'ok' : 'warn';
  let error = known ? '' : '状态输出不认识';
  if (lastRun?.ok === false) {
    state = 'bad';
    error = `上次渲染失败：${lastRun.error || '未知错误'}`;
  } else if (!lastRun?.at) {
    state = 'warn';
    error = error || '还没有渲染完成记录';
  }
  return card('render-queue', '渲染排队', state, lastRun?.at || '', detail, error, '/home');
}

export async function serviceHealth(config, probes = {}) {
  const [assets, daemon, render] = await Promise.all([
    mediaSyncHealth(config, probes.media),
    daemonHealth(probes.launchctl),
    renderQueueHealth(probes.renderLock),
  ]);
  return [assets, daemon, metricsHealth(), render];
}
