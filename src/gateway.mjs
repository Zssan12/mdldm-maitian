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
import { fetchNewapiOverview } from './newapi-status.mjs';
import { resolveRoleQuotas, readCachedRoleQuota } from './role-quota.mjs';
import { bridgeConfigOf, bridgeToken, fetchBridgeJson, readJsonFile, colabAccountLabel } from './bridge-client.mjs';

const HOME = os.homedir();
const run = (cmd, args) => new Promise((ok) => execFile(cmd, args, { timeout: 8000 }, (e, out) => ok(e ? null : String(out))));   // 来源：本机命令，vm_stat/df 实测不到 1 秒

// ---- 本机 ----
// CPU 占用：两次系统计数器的差（和 Stats、活动监视器同一来源）。负载是排队数，不是占用，不能拿来画环
export function cpuPct(a, b) {
  const sum = (cs) => cs.reduce((t, c) => { const all = Object.values(c.times).reduce((x, y) => x + y, 0); return { all: t.all + all, idle: t.idle + c.times.idle }; }, { all: 0, idle: 0 });
  const x = sum(a), y = sum(b), all = y.all - x.all;
  return all > 0 ? Math.max(0, Math.min(100, (1 - (y.idle - x.idle) / all) * 100)) : null;   // 来源：百分比
}
const CPU_SAMPLE_MS = 3000;   // 来源：实测 3 秒差值不抖，且和同一轮里 4.7 秒的 Win SSH 并行，不拖慢接口
async function macCpu() {
  const a = os.cpus();
  await new Promise(ok => setTimeout(ok, CPU_SAMPLE_MS));
  return cpuPct(a, os.cpus());
}
// 内存已用，照 Stats 的算法：App（匿名 − 可清除）+ 固定 + 压缩器占用；可回收的文件缓存不算
export function macMemUsed(out) {
  const n = (k) => +((out || '').match(new RegExp(k + '[^:\\n]*:\\s*(\\d+)')) || [])[1];
  const page = +((out || '').match(/page size of (\d+) bytes/) || [])[1];
  const used = (n('Anonymous pages') - n('Pages purgeable') + n('Pages wired down') + n('Pages occupied by compressor')) * page;
  return Number.isFinite(used) ? used : null;
}
async function macStat(macName) {
  const [vm, df, cpu] = await Promise.all([run('vm_stat', []), run('df', ['-k', '/System/Volumes/Data']), macCpu()]);
  const d = df && df.trim().split('\n').pop().split(/\s+/);
  return {
    name: macName, kind: 'mac', online: true, cpu,
    memTotal: os.totalmem(), memUsed: macMemUsed(vm),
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
    const st = readJsonFile(path.join(dir, `${tag}.json`), {});
    let log = []; try { log = fs.readFileSync(path.join(dir, `${tag}.log`), 'utf8').trim().split('\n').slice(-200); } catch {}   // 来源：每卡每 5 分钟一行，200 行够找到每张卡最近一行
    for (const [ep, s] of Object.entries(st)) {
      if (!s || typeof s !== 'object') continue;
      const line = [...log].reverse().find(l => l.includes(ep) && l.includes('util=')) || '';
      const m = line.match(/（([^）]+)）\s+util=([\d.]+)/), hrs = line.match(/开了 ([\d.]+) 小时/), at = line.match(/^(\d\d-\d\d \d\d:\d\d)/);
      cards.push({ name: ep, kind: 'colab', online: true, gpu: m ? m[1] : '', util: m ? +m[2] : null, hours: hrs ? +hrs[1] : null, diskUsed: s.disk_used || null, seenAt: at ? at[1] : '', activeAt: s.active_at || '', account: colabAccountLabel(h, HOME) });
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
  const res = await fetchBridgeJson({}, '/api/v1/roles', { baseUrl: c.management, token: tok, timeoutMs: 6000 });
  const list = res.data?.data?.roles || null;
  if (!list) return { error: '桥的管理接口没连上：' + (res.error || ('HTTP ' + res.status)), roles: [] };
  const act = lastActivity(c.bridgeData), now = Date.now();
  const quotaByRole = await resolveRoleQuotas(list, { bridgeConfig: c.bridgeConfig, bridgeData: c.bridgeData, now, waitAll: !!opts.waitQuota });
  return {
    roles: list.map(r => {
      const cool = readJsonFile(path.join(c.bridgeData, 'quota-cooling', r.name + '.json'), {});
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
const TTL = 28000;   // 来源：页面 30 秒刷一次，留 2 秒抖动；从开始取时算，不然页面隔一轮才拿到新数（12-01 实测连着两轮拿同一份）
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
  const c = bridgeConfigOf(config);
  PENDING = (async () => {
    const startedAt = Date.now();
    const [mac, win, servers, rl, services, museQuota, spend, newapi] = await Promise.all([macStat(c.macName), c.win ? winStat(c.win) : null, nezhaServers(c.nezha), roles(c, { waitQuota: !!extra.waitQuota }), serviceHealth(config),
      config.muse?.enabled === false ? null : collectMuseAccountsStatus(config).then(museQuotaView).catch(() => null), spendData(c.colabHomes, Date.now(), { shared: c.sharedAccounts }).catch(e => ({ error: e.message })),
      fetchNewapiOverview(config).catch(e => ({ configured: true, ok: false, alert: true, alerts: ['中转站接口拉取异常'], error: e.message }))]);
    const todo = await todoData({ platforms: extra.platforms || [], museQuota, boardFile: c.boardFile, skip: closedLoginKeys(config) }).catch(e => ({ error: e.message }));
    const v = { at: new Date().toISOString(), machines: [mac, win].filter(Boolean), colab: colabCards(c.colabHomes), servers, services, nezhaUrl: c.nezhaUrl, bothouseUrl: c.bothouseUrl, inspirationUrl: c.inspirationUrl, newapiUrl: newapi?.consoleUrl || '', newapi, museQuota, todo, spend, progress: progressData(), ...rl };
    CACHE = { at: startedAt, v }; return { ...v, museJobs };
  })().finally(() => { PENDING = null; });
  return PENDING;
}

// 「打开 bothouse」：已登录 z家 的人点了才拼上桥的口令跳过去（bothouse 网页 /login?token= 自动登录），口令不进页面
export function bothouseJump(config) {
  const c = bridgeConfigOf(config);
  if (!c.bothouseUrl) return '';
  const tok = bridgeToken(c.bridgeConfig);
  return c.bothouseUrl.replace(/\/$/, '') + (tok ? '/login?token=' + encodeURIComponent(tok) : '/');
}
