// z家总览：机器状态（本机、Win 笔记本、Colab 卡、哪吒里的服务器）+ 各角色额度与忙闲 + bothouse、灵感收藏箱入口
// 只读：查桥的管理接口、哪吒的公开推送、Win 笔记本 SSH、Colab 看门狗状态文件，不改任何东西
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { readMuseJobs, collectMuseAccountsStatus, museQuotaView } from './muse-status.mjs';
import { serviceHealth } from './service-health.mjs';
import { todoData, spendData, progressData, closedLoginKeys } from './gateway-cards.mjs';
import { resolveRoleQuotas, readCachedRoleQuota } from './role-quota.mjs';

const HOME = os.homedir();
const run = (cmd, args) => new Promise((ok) => execFile(cmd, args, { timeout: 8000 }, (e, out) => ok(e ? null : String(out))));   // 来源：本机命令，memory_pressure/df 实测不到 1 秒
const readJSON = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };

function cfgOf(config) {
  const g = config.gateway || {};
  const bridgeHome = g.bridgeHome || path.join(HOME, '.cc-connect-maomao');
  return {
    bridgeConfig: g.bridgeConfig || path.join(bridgeHome, 'config.toml'),
    bridgeData: g.bridgeData || path.join(bridgeHome, 'data'),
    management: g.management || 'http://127.0.0.1:9820',
    nezha: g.nezha || 'ws://127.0.0.1:8008/api/v1/ws/server',
    nezhaUrl: g.nezhaUrl || '',
    bothouseUrl: g.bothouseUrl || '',
    inspirationUrl: g.inspirationUrl || '',   // 灵感收藏箱（本机 Karakeep）的网址
    macName: g.macName || 'Mac mini',
    win: g.win === false ? null : { host: (g.win || {}).host || '100.97.84.11', user: (g.win || {}).user || 'zxy', name: (g.win || {}).name || 'Win3060 笔记本' },   // 来源：wiki win3060-laptop（Tailscale IP、SSH 用户 zxy）
    colabHomes: g.colabHomes || [HOME, path.join(HOME, '.colab-acct2-home')],
    boardFile: g.boardFile || path.join(bridgeHome, 'team', 'board.jsonl'),   // 桥的任务板（BOARD_DIR）
  };
}

// ---- 本机 ----
async function macStat(macName) {
  const [mp, df] = await Promise.all([run('memory_pressure', ['-Q']), run('df', ['-k', '/System/Volumes/Data'])]);
  const free = mp && +(mp.match(/free percentage:\s*(\d+)/) || [])[1];
  const d = df && df.trim().split('\n').pop().split(/\s+/);
  const total = os.totalmem();
  return {
    name: macName, kind: 'mac', online: true,
    memTotal: total, memUsed: Number.isFinite(free) ? Math.round(total * (100 - free) / 100) : null,
    diskTotal: d ? +d[1] * 1024 : null, diskUsed: d ? +d[2] * 1024 : null, uptime: os.uptime(), load: os.loadavg()[0], cpus: os.cpus().length,
  };
}

// ---- Win 笔记本：SSH 跑一句 PowerShell（只读）----
const WIN_PS = `$o=Get-CimInstance Win32_OperatingSystem; $d=Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='C:'"; "{0} {1} {2} {3} {4}" -f $o.TotalVisibleMemorySize,$o.FreePhysicalMemory,$d.Size,$d.FreeSpace,[int]((Get-Date)-$o.LastBootUpTime).TotalSeconds`;
function runIn(cmd, args, input, ms) {
  return new Promise((ok) => {
    const p = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'ignore'] }); let out = '', done = false;
    const end = (v) => { if (!done) { done = true; clearTimeout(t); ok(v); } };
    const t = setTimeout(() => { p.kill(); end(null); }, ms);
    p.stdout.on('data', (b) => { out += b; }); p.on('error', () => end(null)); p.on('close', (c) => end(c === 0 ? out : null));
    p.stdin.on('error', () => {}); p.stdin.end(input);
  });
}
async function winStat(w) {
  const out = await runIn('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', `${w.user}@${w.host}`, 'powershell -NoProfile -Command -'], WIN_PS, 12000);   // 来源：实测 4.7 秒，连接超时 5 秒再留余量
  const n = out && out.trim().split(/\s+/).map(Number);
  if (!n || n.length < 5 || n.some(x => !Number.isFinite(x))) return { name: w.name, kind: 'win', online: false, note: '连不上（SSH 没通或机器睡了）' };
  return { name: w.name, kind: 'win', online: true, memTotal: n[0] * 1024, memUsed: (n[0] - n[1]) * 1024, diskTotal: n[2], diskUsed: n[2] - n[3], uptime: n[4] };
}

// ---- Colab：看门狗每 5 分钟写的状态（state/<账号>.json 里有的就是还开着的卡）----
function colabCards(homes) {
  const dir = path.join(HOME, '.colab-watchdog', 'state'), cards = [];
  for (const h of homes) {
    const tag = path.basename(h);
    const st = readJSON(path.join(dir, `${tag}.json`)) || {};
    let log = []; try { log = fs.readFileSync(path.join(dir, `${tag}.log`), 'utf8').trim().split('\n').slice(-200); } catch {}   // 来源：每卡每 5 分钟一行，200 行够找到每张卡最近一行
    for (const [ep, s] of Object.entries(st)) {
      if (!s || typeof s !== 'object') continue;
      const line = [...log].reverse().find(l => l.includes(ep) && l.includes('util=')) || '';
      const m = line.match(/（([^）]+)）\s+util=([\d.]+)/), hrs = line.match(/开了 ([\d.]+) 小时/), at = line.match(/^(\d\d-\d\d \d\d:\d\d)/);
      cards.push({ name: ep, kind: 'colab', online: true, gpu: m ? m[1] : '', util: m ? +m[2] : null, hours: hrs ? +hrs[1] : null, diskUsed: s.disk_used || null, seenAt: at ? at[1] : '', activeAt: s.active_at || '', account: tag === path.basename(HOME) ? '主号' : tag.replace(/^\.colab-|-home$/g, '') });
    }
  }
  return cards;
}

// ---- 哪吒：公开推送的服务器列表（首页那份）。自己握手、读到第一帧就直接断开（Node 自带 WebSocket 关不掉，会一直挂着）----
function wsFirstFrame(url, ms) {
  return new Promise((ok) => {
    const u = new URL(url.replace(/^ws/, 'http')); let sock = null, done = false;
    const end = (v) => { if (done) return; done = true; clearTimeout(t); try { sock && sock.destroy(); req.destroy(); } catch {} ok(v); };
    const t = setTimeout(() => end(null), ms);
    const req = http.get({ host: u.hostname, port: u.port, path: u.pathname, headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64') } });
    req.on('error', () => end(null)); req.on('response', () => end(null));
    req.on('upgrade', (res, s, head) => {
      sock = s; let buf = head;
      const tryParse = () => {
        if (buf.length < 2) return;
        let len = buf[1] & 127, off = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
        if (buf.length >= off + len) end(buf.subarray(off, off + len).toString('utf8'));
      };
      tryParse(); s.on('data', (d) => { buf = Buffer.concat([buf, d]); tryParse(); }); s.on('error', () => end(null));
    });
  });
}
// 月流量：哪吒面板里配好的「流量周期」提醒规则（套餐总量、重置日都在规则里），公开接口 /api/v1/service 的 cycle_transfer_stats
async function nezhaTraffic(wsUrl) {
  const out = {};
  try {
    const r = await fetch(wsUrl.replace(/^ws/, 'http').replace(/\/ws\/server$/, '/service'), { signal: AbortSignal.timeout(4000) });   // 来源：本机回环，实测几十毫秒返回
    for (const c of Object.values((await r.json())?.data?.cycle_transfer_stats || {}))
      for (const [id, used] of Object.entries(c.transfer || {})) out[id] = { used, total: c.max, resetAt: c.to };
  } catch {}
  return out;
}
async function nezhaServers(url) {
  const [txt, traffic] = await Promise.all([wsFirstFrame(url, 4000), nezhaTraffic(url)]);   // 来源：本机回环，实测几十毫秒内推第一帧
  try {
    const d = JSON.parse(txt);
    return (d.servers || []).map(s => ({ name: s.name, traffic: traffic[s.id] || null, kind: 'server', online: Date.now() - Date.parse(s.last_active) < 60000, cpu: s.state?.cpu, memTotal: s.host?.mem_total, memUsed: s.state?.mem_used, diskTotal: s.host?.disk_total, diskUsed: s.state?.disk_used, uptime: s.state?.uptime, country: s.country_code, order: s.display_index || 0 })).sort((a, b) => b.order - a.order);   // 来源：哪吒前端 60 秒没上报算离线
  } catch { return null; }
}

// ---- 角色：桥的管理接口 /roles（忙闲、在做什么、额度窗口）+ 冷却文件 + 最近活动 ----
function bridgeToken(file) {
  try { const t = fs.readFileSync(file, 'utf8'); const sec = t.split(/^\[management\]\s*$/m)[1] || ''; return ((sec.split(/^\[/m)[0]).match(/^\s*token\s*=\s*"([^"]*)"/m) || [])[1] || ''; } catch { return ''; }
}
function lastActivity(dataDir) {
  const f = path.join(dataDir, 'events.jsonl'), out = {};
  try {
    const size = fs.statSync(f).size, len = Math.min(size, 4 << 20);   // 来源：实测 events.jsonl 末尾 3 MB 覆盖全部六个角色当天的动作
    const fd = fs.openSync(f, 'r'), buf = Buffer.alloc(len); fs.readSync(fd, buf, 0, len, size - len); fs.closeSync(fd);
    for (const l of buf.toString('utf8').split('\n')) {
      if (!l.startsWith('{')) continue;
      try { const e = JSON.parse(l); if (e.project && /^(tool|tool_done|reply)$/.test(e.type)) out[e.project] = e.time; } catch {}
    }
  } catch {}
  return out;
}
async function roles(c, opts = {}) {
  const tok = bridgeToken(c.bridgeConfig);
  let list = null, err = '';
  try {
    const r = await fetch(c.management + '/api/v1/roles', { headers: tok ? { authorization: 'Bearer ' + tok } : {}, signal: AbortSignal.timeout(6000) });   // 来源：本机回环接口，实测一秒内返回
    const j = await r.json(); list = j?.data?.roles || null; if (!list) err = j?.error || ('HTTP ' + r.status);
  } catch (e) { err = e.message; }
  if (!list) return { error: '桥的管理接口没连上：' + err, roles: [] };
  const act = lastActivity(c.bridgeData), now = Date.now();
  const quotaByRole = await resolveRoleQuotas(list, { bridgeConfig: c.bridgeConfig, bridgeData: c.bridgeData, now, waitAll: !!opts.waitQuota });
  return {
    roles: list.map(r => {
      const cool = readJSON(path.join(c.bridgeData, 'quota-cooling', r.name + '.json')) || {};
      const until = Date.parse(cool.cooling_until || '');
      const q = quotaByRole[r.name] || { windows: [], quotaStatus: 'unsupported', quotaCachedAt: '', quotaStale: false, quotaError: '', quotaFailStreak: 0 };
      const cooling = Number.isFinite(until) && until > now ? cool.cooling_until : '';
      return {
        name: r.name, display: r.display_name || r.name, model: r.conversation_model || r.model || '',
        online: !!r.online, busy: !!r.busy, paused: !!r.paused, task: r.current_task || '',
        windows: q.windows, quotaStatus: q.quotaStatus, quotaCachedAt: q.quotaCachedAt, quotaStale: q.quotaStale, quotaError: q.quotaError, quotaFailStreak: q.quotaFailStreak,
        cooling, exhausted: !!cooling || q.windows.some(w => w.left <= 0), lastAt: act[r.name] || '',
      };
    }),
  };
}

// ---- 汇总，带缓存（SSH 和哪吒不必每次刷都打）----
let CACHE = { at: 0, v: null }, PENDING = null;
const TTL = 30000;   // 来源：页面 30 秒刷一次，和看板刷新节奏一致
export function invalidateGatewayCache() { CACHE = { at: 0, v: null }; }
// extra.platforms：web.mjs 的平台登录列表（各号登录体检结果），给「要你动手」卡用
export async function gatewayData(config, extra = {}) {
  const museJobs = config.muse?.enabled === false ? null : readMuseJobs(config.muse?.bridgeTasksPath || path.join(HOME, 'Applications', 'MuseBridge', 'tasks.json'));   // 本地文件，每次现读不进缓存
  if (CACHE.v && Date.now() - CACHE.at < TTL && !extra.waitQuota) {
    const now = Date.now();
    const freshRoles = (CACHE.v.roles || []).map(r => {
      const q = readCachedRoleQuota(r, { now });
      if (q.quotaStatus === 'unsupported') return r;
      return {
        ...r,
        windows: q.windows, quotaStatus: q.quotaStatus, quotaCachedAt: q.quotaCachedAt,
        quotaStale: q.quotaStale, quotaError: q.quotaError, quotaFailStreak: q.quotaFailStreak,
        exhausted: !!r.cooling || q.windows.some(w => w.left <= 0),
      };
    });
    return { ...CACHE.v, roles: freshRoles, museJobs };
  }
  if (PENDING) return PENDING;
  const c = cfgOf(config);
  PENDING = (async () => {
    const [mac, win, servers, rl, services, museQuota, spend] = await Promise.all([macStat(c.macName), c.win ? winStat(c.win) : null, nezhaServers(c.nezha), roles(c, { waitQuota: !!extra.waitQuota }), serviceHealth(config),
      config.muse?.enabled === false ? null : collectMuseAccountsStatus(config).then(museQuotaView).catch(() => null), spendData(c.colabHomes).catch(e => ({ error: e.message }))]);
    const todo = await todoData({ platforms: extra.platforms || [], museQuota, boardFile: c.boardFile, skip: closedLoginKeys(config) }).catch(e => ({ error: e.message }));
    const v = { at: new Date().toISOString(), machines: [mac, win].filter(Boolean), colab: colabCards(c.colabHomes), servers, services, nezhaUrl: c.nezhaUrl, bothouseUrl: c.bothouseUrl, inspirationUrl: c.inspirationUrl, museQuota, todo, spend, progress: progressData(), ...rl };
    CACHE = { at: Date.now(), v }; return { ...v, museJobs };
  })().finally(() => { PENDING = null; });
  return PENDING;
}

// 「打开 bothouse」：已登录 z家 的人点了才拼上桥的口令跳过去（bothouse 网页 /login?token= 自动登录），口令不进页面
export function bothouseJump(config) {
  const c = cfgOf(config);
  if (!c.bothouseUrl) return '';
  const tok = bridgeToken(c.bridgeConfig);
  return c.bothouseUrl.replace(/\/$/, '') + (tok ? '/login?token=' + encodeURIComponent(tok) : '/');
}
