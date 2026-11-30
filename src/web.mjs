// z家（原麦田）：本地网页。播种（发布）、长势（流量）、收成（转化）、粮仓（档案）
import http from 'node:http'; import net from 'node:net'; import crypto from 'node:crypto'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { spawn, execFileSync } from 'node:child_process'; import { fileURLToPath } from 'node:url';
import { db, NAMES, STATE_CN, episodes, getEpisode, getTasks, recentLogs, getSnapshot, getMeta, setMeta } from './db.mjs';
import { config, testFeishu } from './feishu.mjs';
import { SITE, siteOn, refreshSite, matchesSiteData } from './site.mjs';
import { applyFeishuPatch, applySitePatch, saveConfig, testSite } from './config-admin.mjs';
import { learnOn, learnUrl } from './learn.mjs';
import { buildSalesSummary, salesDateRange } from './sales.mjs';
import { review, reviewAndLearn, ageNow } from './review.mjs';
import { notifyDiscord } from './discord.mjs';
import { accessEmail } from './access.mjs';
import { ROOT as CCBAG_ROOT } from './ccbag.mjs';
import { ccbagAccountOf, checkCcbagSwitchConflict } from './chrome-shim.mjs';
import { initLogin, sessionOk, handleLogin } from './login.mjs';
import { douyinTargets, douyinAccountsOf, targetDisplayName, isDouyinTarget, getDouyinIdentity } from './douyin-accounts.mjs';
import { xhsTargets, xhsAccountsOf } from './xhs-accounts.mjs';
import { accountsOf, getTargets, groupDisabledTargetIds } from './targets.mjs';
import { buildGroupViews, groupsOf, groupTargetIds } from './groups.mjs';
import { proxyMediaHub } from './media-hub-proxy.mjs';
import { collectMuseAccountsStatus } from './muse-status.mjs';
import { gatewayData, bothouseJump, invalidateGatewayCache } from './gateway.mjs';
import { trendConfig, validateTrendSettings, trendItems, trendStatus, collectTrends, poolList, poolAction, FETCH_EVERY_MIN } from './trends.mjs';
import { checkProject } from './preflight.mjs';
import { trafficAlertConfig, validateTrafficAlertConfig, detectTrafficAlerts, trafficAlertBasis } from './traffic-alerts.mjs';

const DIR = path.dirname(fileURLToPath(import.meta.url)), ROOT = path.resolve(DIR, '..');
const museBridgeUrl = () => (process.env.MAITIAN_MUSE_BRIDGE_URL ?? config.muse?.bridgeUrl ?? 'http://127.0.0.1:18610').replace(/\/$/, '');
// MuseBridge 的接口密钥只从它自己的本机密钥文件读（同 MuseBridge server.py ENV_FILE）
function museBridgeKey() {
  try { return (fs.readFileSync(path.join(os.homedir(), '.config/bothouse/muse-local.env'), 'utf8').match(/^MUSE_LOCAL_API_KEY=(.+)$/m) || [])[1]?.trim() || ''; }
  catch { return ''; }
}
let W = config.web || { port: 8787, key: '' };
const send = (res, code, body, type = 'application/json; charset=utf-8', extra = {}) => { res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', ...extra }); res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body)); };
const readPj = (dir) => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'publish.json'), 'utf8')); } catch { return null; } };
const short = (n) => n.split(/[｜|]/)[0].trim();
const nickOf = (name, pj) => (pj && pj.nick) || (short(name).split(/[，,？?！!：:。]/)[0].trim() || short(name)).slice(0, 16);
const latest = db.prepare('SELECT * FROM metrics WHERE episode_id=? AND platform=? ORDER BY day DESC LIMIT 1');
const actions = [];   // 最近的操作（内存里）
// 平台管理：登录状态、按平台打开登录页、停用/启用（停用写 config.disabled）
const PLATFORMS = ['bilibili', 'douyin', 'xhs', 'channels', 'youtube', 'x', 'instagram', 'threads', ...(config.batches?.flat().includes('wechat') ? ['wechat'] : [])];   // 知识站不是平台账号，不在这里
const CFG = process.env.MAITIAN_CONFIG || path.join(ROOT, 'config.json');
const nameOf = (id) => targetDisplayName(id, config) || NAMES[id] || id;
const validActionTarget = (id) => PLATFORMS.includes(id) || (isDouyinTarget(id) && douyinTargets(config).some(t => t.id === id)) || getTargets(config).some(t => t.id === id);
function loginSwitchConflict(targetsOrIds) {
  const allTargets = getTargets(config);
  for (const item of targetsOrIds) {
    const t = typeof item === 'string' ? allTargets.find(x => x.id === item) : item;
    const acc = t ? ccbagAccountOf(t, config) : null;
    if (!acc) continue;
    const conflict = checkCcbagSwitchConflict(acc, { db, actions });
    if (conflict) return conflict;
  }
  return null;
}
const platformList = () => {
  const groupOff = groupDisabledTargetIds(config);
  const baseRows = PLATFORMS.filter(id => id !== 'zsz' || !SITE?.salesOnly).flatMap(id => {
    const disabled = (config.disabled || []).includes(id);
    if (id === 'douyin' && Array.isArray(config.douyinAccounts) && config.douyinAccounts.length) {
      const dyList = douyinAccountsOf(config).filter(a => !a.removed);
      if (dyList.length) {
        return dyList.map(a => {
          const tid = a.id === 'default' ? 'douyin' : `douyin@${a.id}`;
          const isOff = disabled || !a.enabled || groupOff.has(tid);
          const idRow = getDouyinIdentity(db, tid);
          const verifiedNick = isOff ? '' : (idRow?.nickname || getMeta(`loginNick:${tid}`) || '');
          return {
            id: tid, name: a.id === 'default' && a.name === '默认账号' ? '抖音' : `抖音 · ${a.name}`, basePlatform: 'douyin', accountId: a.id,
            nickname: a.nickname || '', verifiedNickname: verifiedNick, note: a.note || '',
            state: isOff ? '' : (getMeta(`login:${tid}`) || ''),
            reason: isOff ? '' : (getMeta(`loginReason:${tid}`) || (verifiedNick ? `已核对昵称：${verifiedNick}` : '')),
            day: isOff ? '' : (getMeta(`loginDay:${tid}`) || ''), disabled: isOff, disabledByGroup: !disabled && a.enabled && groupOff.has(tid), canAct: !isOff,
          };
        });
      }
    }
    if (id === 'xhs' && Array.isArray(config.xhsAccounts) && config.xhsAccounts.length) {
      const xhList = xhsAccountsOf(config).filter(a => !a.removed);
      if (xhList.length) {
        return xhList.map(a => {
          const tid = a.id === 'default' ? 'xhs' : `xhs@${a.id}`;
          const isOff = disabled || !a.enabled || groupOff.has(tid);
          const verifiedNick = isOff ? '' : (getMeta(`loginNick:${tid}`) || '');
          return {
            id: tid, name: a.id === 'default' && a.name === '默认账号' ? '小红书' : `小红书 · ${a.name}`, basePlatform: 'xhs', accountId: a.id,
            nickname: a.nickname || '', verifiedNickname: verifiedNick, note: a.note || '',
            state: isOff ? '' : (getMeta(`login:${tid}`) || ''),
            reason: isOff ? '' : (getMeta(`loginReason:${tid}`) || ''),
            day: isOff ? '' : (getMeta(`loginDay:${tid}`) || ''), disabled: isOff, disabledByGroup: !disabled && a.enabled && groupOff.has(tid), canAct: !isOff,
          };
        });
      }
    }
    if (id === 'bilibili' && Array.isArray(config.bilibiliAccounts) && config.bilibiliAccounts.length) {
      const blList = accountsOf(config).filter(a => !a.removed);
      if (blList.length) {
        return blList.map(a => {
          const tid = a.id === 'default' ? 'bilibili' : `bilibili@${a.id}`;
          const isOff = disabled || !a.enabled || groupOff.has(tid);
          const verifiedNick = isOff ? '' : (getMeta(`loginNick:${tid}`) || '');
          return {
            id: tid, name: a.name === '默认账号' ? 'B站' : `B站 · ${a.name}`, basePlatform: 'bilibili', accountId: a.id,
            uid: a.uid || '', verifiedNickname: verifiedNick,
            state: isOff ? '' : (getMeta(`login:${tid}`) || ''),
            reason: isOff ? '' : (getMeta(`loginReason:${tid}`) || (verifiedNick ? `已核对昵称：${verifiedNick}` : '')),
            day: isOff ? '' : (getMeta(`loginDay:${tid}`) || ''), disabled: isOff, disabledByGroup: !disabled && a.enabled && groupOff.has(tid), canAct: !isOff,
          };
        });
      }
    }
    const isOff = disabled || groupOff.has(id);
    return [{ id, name: nameOf(id), state: isOff ? '' : (getMeta(`login:${id}`) || ''), reason: isOff ? '' : (getMeta(`loginReason:${id}`) || ''), day: isOff ? '' : (getMeta(`loginDay:${id}`) || ''), disabled: isOff }];
  });
  return baseRows;
};

function isTailscaleIp(ip) {
  const m = String(ip).match(/^100\.(\d+)\./);
  return !!(m && Number(m[1]) >= 64 && Number(m[1]) <= 127);
}
function accessUrls() {
  const port = Number(W.port) || 8787;
  const lan = [], tailscale = [];
  const ifaces = os.networkInterfaces();
  for (const list of Object.values(ifaces)) {
    for (const info of list || []) {
      if (!info || info.family !== 'IPv4' || info.internal) continue;
      const addr = info.address;
      if (isTailscaleIp(addr)) tailscale.push(`http://${addr}:${port}`);
      else if (/^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(addr)) lan.push(`http://${addr}:${port}`);
    }
  }
  let tunnel = '';
  try { tunnel = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'tunnel.json'), 'utf8')).base || ''; } catch {}
  return {
    local: `http://127.0.0.1:${port}`,
    lan: [...new Set(lan)],
    tailscale: [...new Set(tailscale)],
    tunnel,
    keyRequired: !!W.key,
  };
}

function episodeView(ep, full = false) {
  const snap = getSnapshot(ep.id), pj = (snap && JSON.parse(snap.project)) || readPj(ep.dir) || { platforms: {} };
  let views = 0, inter = 0;
  const tasks = getTasks(ep.id).map(t => {
    const m = latest.get(ep.id, t.platform) || null;
    if (m) { views += m.views || 0; inter += (m.likes || 0) + (m.comments || 0) + (m.favorites || 0) + (m.shares || 0); }
    const p = pj.platforms[t.platform] || {};
    return { platform: t.platform, name: nameOf(t.platform), state: t.state, stateCn: STATE_CN[t.state] || t.state, detail: t.detail || '', url: t.url || '', updatedAt: t.updated_at,
      m: m && { day: m.day, views: m.views, likes: m.likes, comments: m.comments, favorites: m.favorites, shares: m.shares, extra: JSON.parse(m.extra || '{}') },
      publishedAt: t.published_at || p.published_at || '', publishedTitle: t.published_title || p.published_title || '',
      ...(full ? { copy: { title: p.title || p.shortTitle || '', body: p.desc || p.body || p.text || p.description || '', tags: p.tags || p.topics || [], covers: p.covers || [] }, shot: fs.existsSync(path.join(ep.dir, '发布档案', `${t.platform}.jpg`)) } : {}) };
  });
  // 封面缓存版本号：封面文件被替换（同 URL、新内容）时改 v，避免浏览器继续用旧的占位图
  const covers = Object.keys(pj.covers || {});
  let coverMtime = 0, coverSize = 0;
  for (const k of covers) { try { const s = fs.statSync(path.join(ep.dir, pj.covers[k])); coverMtime = Math.max(coverMtime, Math.round(s.mtimeMs)); coverSize += s.size; } catch {} }
  const coverVer = coverMtime ? Math.round(coverMtime / 1000).toString(36) + '-' + coverSize.toString(36) : '';
  // 实际发布时间：取各平台 published_at 里最早的一个（北京时间），没有就退回计划时间。
  // 视频号可能提前单独发布；保留平台原时间，整期优先按主平台定位。
  // 它的时间照实记在 platforms.channels.published_at 里，但不参与这个锚点，否则整期会回退到前一天。
  const MAIN_PLAT = ['douyin', 'bilibili', 'xhs', 'youtube', 'x', 'instagram', 'zsz'];
  const when = (raw) => {
    if (!raw) return NaN;
    const s = String(raw);
    const x = s.replace(' ', 'T');
    return Date.parse(/[zZ]$|[+-]\d\d:?\d\d$/.test(x) ? x : x + (x.length === 16 ? ':00+08:00' : '+08:00'));
  };
  // 扩展平台可能隔天单独发布，不改变已有主平台的日期锚点。
  // 否则整期会被拖到公众号那天，日历上就看不见四家真正发布的那一天。
  const ANCHOR_PLAT = new Set([...MAIN_PLAT, 'channels']);
  let firstPublish = 0, anyPublish = 0;
  for (const [pid, p] of Object.entries(pj.platforms || {})) {
    if (p.skip) continue;
    const basePid = String(pid).split('@')[0];
    const t = when((tasks.find(t => t.platform === pid) || {}).publishedAt || p.published_at);
    if (!Number.isFinite(t)) continue;
    if (ANCHOR_PLAT.has(basePid) && (!anyPublish || t < anyPublish)) anyPublish = t;   // 兜底：只有视频号发过也照样定位
    if (MAIN_PLAT.includes(basePid) && (!firstPublish || t < firstPublish)) firstPublish = t;
  }
  const fallback = Object.entries(pj.platforms || {}).filter(([, p]) => !p.skip).map(([, p]) => when(p.published_at)).filter(Number.isFinite);
  const publishMs = firstPublish || anyPublish || (fallback.length ? Math.min(...fallback) : 0);
  const publishAt = publishMs ? new Date(publishMs).toISOString() : '';
  const out = { id: ep.id, episode: ep.episode, name: ep.name, short: short(ep.name), nick: nickOf(ep.name, pj), schedule: ep.schedule, publishAt, createdAt: ep.created_at, dir: ep.dir,
    campaign: (JSON.stringify(pj.platforms).match(/utm_campaign=([\w-]+)/) || [])[1] || '', covers, coverVer, durationSec: pj.durationSec || 0, tasks, views, inter };
  if (full) {
    out.logs = recentLogs(ep.id, 200);
    out.metrics = db.prepare('SELECT day, platform, views, likes, comments, favorites, shares FROM metrics WHERE episode_id=? ORDER BY day').all(ep.id);
    out.snapshotAt = snap && snap.taken_at;
    // 复盘：已经到了第 1/3/7 天的节点（和飞书卡片同一套算法）
    const t0 = Date.parse(ep.schedule || ep.created_at);
    out.reviews = tasks.some(t => t.state === 'published') ? [1, 3, 7].filter(a => Date.now() >= t0 + a * 864e5 || a === 1).map(a => { try { const r = review(ep, a); return { age: a, partial: Date.now() < t0 + a * 864e5, views: r.cur.views, ints: r.cur.ints, rows: r.cur.rows.map(x => ({ p: x.p, views: x.m.views, inter: x.m.likes + x.m.comments + x.m.favorites + x.m.shares })), prev: r.prev && { nick: r.prev.nick, views: r.prev.views, rows: r.prev.rows.map(x => ({ p: x.p, views: x.m.views })) }, fans: r.fans.sum, conv: r.conv || null }; } catch { return null; } }).filter(Boolean) : [];
    out.files = ['成片.mp4', '字幕.srt', '发布素材.md', 'publish.json', '发布记录.json'].filter(f => fs.existsSync(path.join(ep.dir, f)));
  }
  return out;
}

const ACT = { links: '取链接', mark: '标记', 'login-expired': '登录过期', upload: '上传', fill: '填写', submit: '提交', verify: '核对', state: '状态', 'start-batch': '开跑', plan: '登记计划', 'manual-submit': '手动提交', 'metrics-error': '采集出错', 'screenshot-error': '截图失败', 'article-job': '长文', 'deferred-run': '自动建课' };
function feed(n = 14) {
  const names = Object.fromEntries(episodes().map(e => [e.id, e.episode])), nicks = Object.fromEntries(episodes().map(e => [e.id, nickOf(e.name, readPj(e.dir))]));
  return db.prepare('SELECT * FROM logs ORDER BY id DESC LIMIT ?').all(n).map(l => {
    let r = l.result || ''; try { const j = JSON.parse(r); r = j.status || j.note || ''; } catch {}
    return { ts: l.ts, episode: names[l.episode_id] || '', nick: nicks[l.episode_id] || '', platform: nameOf(l.platform) || '', action: ACT[l.action] || l.action, result: STATE_CN[r] || String(r).slice(0, 40) };
  });
}
// 浏览器在线 = CCBagB 的浏览器服务在跑（它的本机 MCP 套接字有人监听）
async function chromeUp() { return new Promise(res => { const s = net.connect(path.join(CCBAG_ROOT, 'automation-run', 'mcp.sock')); const done = v => { s.destroy(); res(v); }; s.once('connect', () => done(true)); s.once('error', () => done(false)); setTimeout(() => done(false), 800).unref(); }); }

function widgetScript(req, file) {
  let base = `${req.headers['x-forwarded-proto'] || (req.headers['cf-visitor'] ? 'https' : 'http')}://${req.headers.host}`;
  try { base = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'tunnel.json'), 'utf8')).base || base; } catch {}
  return fs.readFileSync(path.join(ROOT, 'scripts', 'widget', file), 'utf8').replace('__MAITIAN_URL__', base).replace('__WIDGET_TOKEN__', W.widgetToken);
}
const latestPublished = () => episodes().filter(e => e.schedule && Date.parse(e.schedule) <= Date.now()).sort((a, b) => Date.parse(b.schedule) - Date.parse(a.schedule))[0];
// 手机小组件：只读汇总（粉丝、涨幅、最新一期播放、站点近 7 天），用单独的 config.web.widgetToken，只能读这一个接口
function widgetData() {
  const ORDER = ['bilibili', 'douyin', 'xhs', 'channels', 'youtube', 'x', 'instagram', 'threads'];
  const rows = db.prepare("SELECT day, platform, total FROM followers WHERE day >= date('now','localtime','-40 day') AND total IS NOT NULL ORDER BY day").all();
  const by = {}; for (const r of rows) (by[r.platform] ||= []).push(r);
  const today = new Date().toLocaleDateString('sv-SE');
  const ago = (d, n) => { const t = new Date(d + 'T12:00:00'); t.setDate(t.getDate() - n); return t.toLocaleDateString('sv-SE'); };
  const stat = (p) => { const a = by[p]; if (!a || !a.length) return null; const last = a[a.length - 1];
    const prev = [...a].reverse().find(r => r.day < last.day), week = [...a].reverse().find(r => r.day <= ago(last.day, 7)) || (a[0] !== last ? a[0] : null);   // 记录不满 7 天就从最早一天算
    return { id: p, name: NAMES[p] || p, total: last.total, today: last.day === today && prev ? last.total - prev.total : 0, week: week ? last.total - week.total : 0, day: last.day }; };
  const platforms = ORDER.map(stat).filter(Boolean);
  const sum = k => platforms.reduce((n, p) => n + (p[k] || 0), 0);
  const now = Date.now();
  const pub = latestPublished();
  const ev = pub && episodeView(pub);
  const siteDay = SITE && SITE.salesOnly ? db.prepare('SELECT MAX(day) day FROM site_daily').get().day || today : today;
  const days = matchesSiteData(getMeta('siteShopName')) ? db.prepare('SELECT * FROM site_daily WHERE day >= ? AND day <= ? ORDER BY day').all(ago(siteDay, 6), siteDay) : [];
  const zsz = stat('zsz');
  const salesTotal = key => days.length === 7 && days.every(d => d[key] != null && Number.isFinite(d[key])) ? days.reduce((n, d) => n + Math.round(d[key] * 100), 0) / 100 : null;
  const revenue = salesTotal('revenue'), refund = salesTotal('refund');
  return { name: config.name || 'z家', owner: W.owner || '', avatar: !!W.avatar, fans: { total: sum('total'), today: sum('today'), week: sum('week') }, platforms,
    latest: ev && { title: ev.short, nick: ev.nick, views: ev.views, inter: ev.inter, hours: Math.round((now - Date.parse(pub.schedule)) / 36e5) },
    site: SITE && (SITE.salesOnly ? { name: SITE.name, salesOnly: true, dataThrough: days.length ? siteDay : null, orders: salesTotal('orders'), revenue, refund, net: revenue != null && refund != null ? Math.round((revenue - refund) * 100) / 100 : null }
      : { name: SITE.name, users: zsz && zsz.total, reg: days.reduce((n, d) => n + (d.reg || 0), 0), vip: days.reduce((n, d) => n + (d.vip || 0), 0), revenue: days.reduce((n, d) => n + (d.revenue || 0), 0) }),
    metricsDay: getMeta('metricsDay') || '', now: new Date().toISOString() };
}
const tokenEq = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

const widgetPage = (code) => `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>z家小组件</title>
<style>body{font-family:-apple-system,'PingFang SC',sans-serif;margin:0;padding:22px 18px 40px;background:#f6f1e6;color:#1c1a16;line-height:1.6}h1{font-size:24px;margin:0 0 6px}ol{padding-left:20px;font-size:15px}li{margin:6px 0}
button{width:100%;height:50px;border:0;border-radius:14px;background:#1c1a16;color:#fff;font-size:17px;font-weight:800;margin:14px 0}pre{background:#fff;border-radius:12px;padding:12px;font-size:11px;max-height:220px;overflow:auto;white-space:pre-wrap;word-break:break-all}
.tip{font-size:13px;color:#7a7160}</style></head><body><h1>z家小组件</h1>
<ol><li>App Store 安装 <b>Scriptable</b>（免费）</li><li>点下面的按钮复制脚本（自动更新的加载器，只需粘贴这一次）</li><li>打开 Scriptable → 右上角 <b>＋</b> → 粘贴 → 标题改成「z家」；已经有「麦田」或「z家」脚本的，打开它全选、粘贴覆盖</li><li>长按桌面 → 左上角 <b>＋</b> → 搜 Scriptable → 选中号 → 添加；长按小组件 → 编辑小组件 → Script 选「z家」</li><li>锁屏：长按锁屏 → 自定 → 添加小组件 → Scriptable → 同样选「z家」</li></ol>
<button id="b">复制脚本</button><p class="tip">以后小组件改样式，手机上会自动用上新版，不用再粘贴。脚本里带着小组件口令，只能读汇总数字（粉丝、播放、站点近 7 天），打不开 z家 别的页面。别发给别人；泄露了在 config.json 换一个 widgetToken 即可。</p>
<pre id="c"></pre><script>const code=${JSON.stringify(code).replace(/</g, '\\u003c')};document.getElementById('c').textContent=code;
document.getElementById('b').onclick=async()=>{try{await navigator.clipboard.writeText(code);b.textContent='已复制 ✓';}catch{const r=document.createRange();r.selectNodeContents(c);getSelection().removeAllRanges();getSelection().addRange(r);b.textContent='长按选中的文字复制';}};</script></body></html>`;

// 缩略图：macOS 自带 sips 缩放转 JPEG，按 原文件路径+修改时间+尺寸 缓存；失败返回 null（退回原图）
function thumb(f, w) {
  try {
    const st = fs.statSync(f), dir = path.join(ROOT, 'data', 'thumbs');
    const out = path.join(dir, crypto.createHash('sha1').update(`${f}|${st.mtimeMs}|${w}`).digest('hex') + '.jpg');
    if (fs.existsSync(out)) return out;
    fs.mkdirSync(dir, { recursive: true });
    execFileSync('/usr/bin/sips', ['-Z', String(w), '-s', 'format', 'jpeg', '-s', 'formatOptions', '78', f, '--out', out], { stdio: 'ignore', timeout: 20000 });
    return fs.existsSync(out) ? out : null;
  } catch { return null; }
}

// ---------- 集成管理（飞书 / 知识站） ----------
const metaJson = (k) => { const v = getMeta(k); if (!v) return null; try { return JSON.parse(v); } catch { return null; } };
function integrations() {
  const cs = config.site || {};
  const summary = SITE && !SITE.salesOnly && matchesSiteData(getMeta('siteShopName')) ? (() => {
    const rows = db.prepare("SELECT day, reg, revenue FROM site_daily WHERE day >= date('now','localtime','-7 day')").all();
    return { reg: rows.reduce((n, r) => n + (r.reg || 0), 0), revenue: rows.reduce((n, r) => n + (r.revenue || 0), 0) };
  })() : null;
  return {
    feishu: { webhook: config.feishuWebhook || '', login: W.login === 'feishu', lastTest: metaJson('integrations.feishu.lastTest') },
    site: {
      enabled: siteOn(), salesOnly: cs.provider === 'xiaoe', shopName: cs.shopName || '', name: cs.name || '', base: cs.base || '',
      adminPath: cs.adminPath || '/admin', coursesApi: cs.coursesApi || '/api/courses?admin=1',
      dashboardApi: cs.dashboardApi || '/api/admin/dashboard', coursePath: cs.coursePath || '/series/{seriesId}?courseId={id}',
      logo: cs.logo || '', lastTest: metaJson('integrations.site.lastTest'), summary,
    },
  };
}
const readJson = (req) => new Promise((res, rej) => { let b = ''; req.on('data', (d) => { b += d; if (b.length > 20000) req.destroy(); }); req.on('end', () => { try { res(JSON.parse(b || '{}')); } catch { res({}); } }); req.on('error', rej); });
const snapConfig = () => JSON.parse(JSON.stringify(config));
const rollbackConfig = (backup) => { for (const k of Object.keys(config)) delete config[k]; Object.assign(config, backup); };

const breezeGatewayUrl = () => (process.env.BREEZE_GATEWAY_URL || 'http://127.0.0.1:8798').replace(/\/+$/, '');
const BREEZE_TIMEOUT_MS = 1500;   // 来源：沿用 service-health.mjs 本机回环 1500ms
async function breezeBackendProxy(method, payload) {
  let upstream;
  try {
    upstream = await fetch(`${breezeGatewayUrl()}/backend`, {
      method,
      headers: payload ? { 'content-type': 'application/json' } : undefined,
      body: payload ? JSON.stringify(payload) : undefined,
      signal: AbortSignal.timeout(BREEZE_TIMEOUT_MS),
    });
  } catch (e) {
    // SPEC：HTTP 502 表示网关或代理拿不到上游服务。
    return { status: 502, body: { error: 'Breeze 配音网关不可达：' + e.message } };
  }
  const data = await upstream.json().catch(() => null);
  if (!upstream.ok) return { status: upstream.status, body: { error: data?.error || `Breeze 配音网关返回 ${upstream.status}` } };
  if (!data || typeof data.default !== 'string' || !data.choices || typeof data.choices !== 'object') {
    // SPEC：HTTP 502 表示网关或代理收到的上游响应不能正常使用。
    return { status: 502, body: { error: 'Breeze 配音网关返回格式不对' } };
  }
  return { status: upstream.status, body: data };
}

async function handle(req, res) {
  const u = new URL(req.url, 'http://x');
  // 访问控制：前面挂了 Cloudflare Access（邮箱验证码）就认它的登录凭证；否则用口令（第一次带 ?key= 进来，之后用 cookie）
  if (/^\/static\/icon-\d+\.png$/.test(u.pathname)) return send(res, 200, fs.readFileSync(path.join(DIR, 'web', path.basename(u.pathname))), 'image/png', { 'cache-control': 'max-age=86400' });   // 主屏幕图标不用登录
  if (u.pathname === '/api/widget/img') {   // 小组件图片：头像（config.web.avatar）或最新一期封面缩略图，同一个只读口令
    if (!W.widgetToken || !tokenEq(u.searchParams.get('t'), W.widgetToken)) return send(res, 401, '');
    let f = null;
    if (u.searchParams.get('k') === 'avatar') f = W.avatar && path.resolve(ROOT, W.avatar);
    else { const ep = latestPublished(); const pj = ep && (readPj(ep.dir) || {}); const rel = pj && ((pj.covers || {})[u.searchParams.get('k') || '4x3'] || Object.values(pj.covers || {})[0]); f = rel && path.join(ep.dir, rel); }
    if (!f || !fs.existsSync(f)) return send(res, 404, '');
    const t = thumb(f, Math.min(800, +u.searchParams.get('w') || 400));
    return send(res, 200, fs.readFileSync(t || f), t ? 'image/jpeg' : 'image/png', { 'cache-control': 'max-age=1800' });
  }
  if (u.pathname === '/api/widget/code') return W.widgetToken && tokenEq(u.searchParams.get('t'), W.widgetToken) ? send(res, 200, widgetScript(req, 'maitian-widget.js'), 'text/javascript; charset=utf-8') : send(res, 401, '');   // 加载器每次刷新来取最新代码
  if (u.pathname === '/api/widget') return W.widgetToken && tokenEq(u.searchParams.get('t') || req.headers['x-widget-token'], W.widgetToken) ? send(res, 200, widgetData()) : send(res, 401, { error: '小组件口令不对' });
  if (u.pathname === '/manifest.webmanifest') return send(res, 200, { name: config.name || 'z家', short_name: config.name || 'z家', start_url: '/', display: 'standalone', background_color: '#f4f3ef', theme_color: '#f4f3ef', icons: [{ src: '/static/icon-512.png', sizes: '512x512', type: 'image/png' }] }, 'application/manifest+json');
  // 飞书验证码登录（config.web.login = "feishu"）：/login 页面和接口不需要先登录
  const LOGIN = W.login === 'feishu' && config.feishuWebhook;
  if (LOGIN && await handleLogin(req, res, u, send)) return;
  const cookieKey = ((req.headers.cookie || '').match(/mt_key=([^;]+)/) || [])[1];
  if (W.key && cookieKey !== W.key && !(LOGIN && sessionOk(req)) && !(await accessEmail(req, W.access))) {
    if (u.searchParams.get('key') === W.key) {
      const dest = (u.pathname === '/p' || u.pathname === '/board' || u.pathname === '/assets' || u.pathname === '/home') ? u.pathname : '/';
      return send(res, 302, '', 'text/plain', { 'set-cookie': `mt_key=${W.key}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax`, location: dest });
    }
    const isApi = u.pathname.startsWith('/api/') || u.pathname.startsWith('/assets/api/');
    if (LOGIN) return isApi ? send(res, 401, { error: '需要登录' }) : send(res, 302, '', 'text/plain', { location: '/login' });
    if (isApi) return send(res, 401, { error: '需要访问口令' });
    return send(res, 401, '<meta charset="utf-8"><body style="font:16px system-ui;padding:40px">需要访问口令。请用带 <code>?key=…</code> 的地址打开一次。</body>', 'text/html; charset=utf-8');
  }
  if (u.pathname === '/api/bilibili-accounts') {
    const { bilibiliAccountView, saveBilibiliAccounts, InvalidBilibiliAccounts } = await import('./config-admin.mjs');
    if (req.method === 'GET') return send(res, 200, { bilibiliAccounts: bilibiliAccountView() });
    if (req.method !== 'POST') return send(res, 405, { error: '请求方法不支持' }, undefined, { allow: 'GET, POST' });
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) return send(res, 415, { error: '请发送 JSON' });
    const a = await readJson(req);
    try { const out = saveBilibiliAccounts(a); invalidateGatewayCache(); return send(res, 200, out); }
    catch (e) {
      return e instanceof InvalidBilibiliAccounts ? send(res, 400, { error: e.message }) : send(res, 500, { error: '保存 B 站账号失败' });
    }
  }
  if (u.pathname === '/api/douyin-accounts') {
    const { douyinAccountView, addDouyinAccount, saveDouyinAccounts, syncDouyinFromCcbag, InvalidDouyinAccounts } = await import('./config-admin.mjs');
    if (req.method === 'GET') {
      const list = douyinAccountView().map(a => {
        const tid = a.id === 'default' ? 'douyin' : `douyin@${a.id}`;
        const idRow = getDouyinIdentity(db, tid);
        return { ...a, targetId: tid, verifiedNickname: idRow?.nickname || getMeta(`loginNick:${tid}`) || '', loginState: getMeta(`login:${tid}`) || '' };
      });
      return send(res, 200, { douyinAccounts: list, minGapMinutes: config.douyinMinGapMinutes || 0 });
    }
    if (req.method !== 'POST') return send(res, 405, { error: '请求方法不支持' }, undefined, { allow: 'GET, POST' });
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) return send(res, 415, { error: '请发送 JSON' });
    const a = await readJson(req);
    try {
      if (a.action === 'import-ccbag') { const out = syncDouyinFromCcbag(); invalidateGatewayCache(); return send(res, 200, out); }
      if (a.action === 'add') { const out = addDouyinAccount(a); invalidateGatewayCache(); return send(res, 200, out); }
      const out = saveDouyinAccounts(a); invalidateGatewayCache(); return send(res, 200, out);
    } catch (e) {
      return e instanceof InvalidDouyinAccounts ? send(res, 400, { error: e.message }) : send(res, 500, { error: '保存抖音账号失败' });
    }
  }
  if (u.pathname === '/api/xhs-accounts') {
    const { xhsAccountView, saveXhsAccounts, InvalidXhsAccounts } = await import('./config-admin.mjs');
    if (req.method === 'GET') {
      const list = xhsAccountView().map(a => {
        const tid = a.id === 'default' ? 'xhs' : `xhs@${a.id}`;
        return { ...a, targetId: tid, loginState: getMeta(`login:${tid}`) || '' };
      });
      return send(res, 200, { xhsAccounts: list });
    }
    if (req.method !== 'POST') return send(res, 405, { error: '请求方法不支持' }, undefined, { allow: 'GET, POST' });
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) return send(res, 415, { error: '请发送 JSON' });
    const a = await readJson(req);
    try { const out = saveXhsAccounts(a); invalidateGatewayCache(); return send(res, 200, out); }
    catch (e) {
      return e instanceof InvalidXhsAccounts ? send(res, 400, { error: e.message }) : send(res, 500, { error: '保存小红书账号失败' });
    }
  }
  if (u.pathname === '/api/muse-backup') {
    // Muse 备用号池（用户 11-29「自动上号…号真死了就自动换」）：转给本机 MuseBridge，密码只进 MuseBridge 的本机密钥文件
    if (!['GET', 'POST'].includes(req.method)) return send(res, 405, { error: '请求方法不支持' }, undefined, { allow: 'GET, POST' });
    let body;
    if (req.method === 'POST') {
      if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) return send(res, 415, { error: '请发送 JSON' });
      const j = await readJson(req);
      if (typeof j.text !== 'string' || !j.text.trim()) return send(res, 400, { error: '把发货文本整段贴进来' });
      body = JSON.stringify({ text: j.text });
    }
    try {
      const r = await fetch(`${museBridgeUrl()}/v1/backup-accounts`, {
        method: req.method, body,
        headers: { authorization: `Bearer ${museBridgeKey()}`, ...(body ? { 'content-type': 'application/json' } : {}) },
        signal: AbortSignal.timeout(10000),   // 来源：录入只写本机文件，换号在 MuseBridge 后台跑；沿用 muse-status 读桥 1 秒的量级再放宽到 10 秒
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) return send(res, r.status, { error: data?.detail?.error?.message || data?.error || `MuseBridge HTTP ${r.status}` });
      return send(res, 200, data);
    } catch (e) {
      return send(res, 502, { error: `连不上 MuseBridge：${e.message}` });
    }
  }
  if (u.pathname === '/api/muse-parse') {
    // 用户 11-29「我可能同时粘贴好几个号 自动根据账号分割」：按「邮箱：」切块给页面预览，不存
    if (req.method !== 'POST') return send(res, 405, { error: '请求方法不支持' }, undefined, { allow: 'POST' });
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) return send(res, 415, { error: '请发送 JSON' });
    const j = await readJson(req);
    if (typeof j.text !== 'string' || !j.text.trim()) return send(res, 400, { error: '把发货文本整段贴进来' });
    try {
      const r = await fetch(`${museBridgeUrl()}/v1/backup-accounts/parse`, {
        method: 'POST', body: JSON.stringify({ text: j.text }),
        headers: { authorization: `Bearer ${museBridgeKey()}`, 'content-type': 'application/json' },
        signal: AbortSignal.timeout(10000),   // 来源：沿用下面 /api/muse-backup 的 10 秒
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) return send(res, r.status, { error: data?.detail?.error?.message || data?.error || `MuseBridge HTTP ${r.status}` });
      return send(res, 200, data);
    } catch (e) {
      return send(res, 502, { error: `连不上 MuseBridge：${e.message}` });
    }
  }
  if (u.pathname === '/api/muse-relogin' || u.pathname === '/api/muse-slot-creds') {
    // 用户 11-29「怎么重新登录？现在z家这个大网关没有能重新登录的选项」：重新登录、给 1–5 号补录原号密码和 2FA，都转给本机 MuseBridge
    // 用户 11-29「做个账号密码暂存吧…每个账号自己粘贴…我也能手动修改」：暂存框逐项填（email/password/totp_secret/totp_url，密码和密钥留空不改），DELETE 清掉
    const creds = u.pathname === '/api/muse-slot-creds';
    if (!(req.method === 'POST' || (creds && req.method === 'DELETE'))) return send(res, 405, { error: '请求方法不支持' }, undefined, { allow: creds ? 'POST, DELETE' : 'POST' });
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) return send(res, 415, { error: '请发送 JSON' });
    const j = await readJson(req);
    const slot = Number(j.slot);
    if (!Number.isInteger(slot) || slot < 1) return send(res, 400, { error: '要说是几号' });
    let body = '{}';
    if (creds && req.method === 'POST') {
      if (typeof j.email === 'string') {
        if (!j.email.includes('@')) return send(res, 400, { error: '邮箱不对' });
        body = JSON.stringify({ email: j.email, password: String(j.password || ''), totp_secret: String(j.totp_secret || ''), ...(typeof j.totp_url === 'string' ? { totp_url: j.totp_url } : {}) });
      } else if (typeof j.text === 'string' && j.text.trim()) body = JSON.stringify({ text: j.text });
      else return send(res, 400, { error: '把这个号的邮箱、密码、2FA密钥贴进来' });
    }
    try {
      const r = await fetch(`${museBridgeUrl()}/v1/pool/slots/${slot}/${creds ? 'credentials' : 'relogin'}`, {
        method: req.method, ...(req.method === 'POST' ? { body } : {}),
        headers: { authorization: `Bearer ${museBridgeKey()}`, 'content-type': 'application/json' },
        signal: AbortSignal.timeout(10000),   // 来源：沿用上面 /api/muse-backup 的 10 秒；登录本身在 MuseBridge 后台跑
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) return send(res, r.status, { error: data?.detail?.error?.message || data?.error || `MuseBridge HTTP ${r.status}` });
      return send(res, 200, data);
    } catch (e) {
      return send(res, 502, { error: `连不上 MuseBridge：${e.message}` });
    }
  }
  if (u.pathname === '/api/muse-accounts') {
    if (req.method !== 'GET') return send(res, 405, { error: '请求方法不支持' }, undefined, { allow: 'GET' });
    return send(res, 200, await collectMuseAccountsStatus(config));
  }
  if (u.pathname === '/api/breeze-backend') {
    if (!['GET', 'POST'].includes(req.method)) {
      // SPEC：HTTP 405 表示这个入口不支持当前请求方法。
      return send(res, 405, { error: '请求方法不支持' }, undefined, { allow: 'GET, POST' });
    }
    let payload;
    if (req.method === 'POST') {
      if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) {
        // SPEC：HTTP 415 表示请求体类型不支持。
        return send(res, 415, { error: '请发送 JSON' });
      }
      const body = await readJson(req);
      if (typeof body.backend !== 'string' || !body.backend.trim()) {
        // SPEC：HTTP 400 表示请求参数无效。
        return send(res, 400, { error: '要切换的配音后端不能为空' });
      }
      payload = { backend: body.backend.trim() };
    }
    const out = await breezeBackendProxy(req.method, payload);
    return send(res, out.status, out.body);
  }
  if (u.pathname === '/api/groups') {
    const { saveGroups, provisionGroupAndSave, toggleGroupPlatformAndSave, InvalidGroups, douyinAccountView, xhsAccountView, bilibiliAccountView } = await import('./config-admin.mjs');
    if (req.method === 'GET') {
      const { knownChannelsList } = await import('./autoremake.mjs');
      const platHealth = platformList();
      const followerRows = db.prepare("SELECT day, platform, total FROM followers WHERE day >= date('now','localtime','-40 day') ORDER BY day").all();
      const accountVideos = db.prepare('SELECT platform, views FROM account_videos WHERE active=1').all();
      const accountStatuses = db.prepare('SELECT platform AS id, synced_at AS syncedAt, count, error FROM account_traffic_state').all();
      const gv = buildGroupViews(config, { platformHealth: platHealth, followers: followerRows, accountStatuses, accountVideos });
      return send(res, 200, {
        ...gv,
        availableAccounts: {
          douyin: douyinAccountView().length ? douyinAccountView() : [{ id: 'default', name: '默认账号', nickname: '', note: '', enabled: true }],
          xhs: xhsAccountView().length ? xhsAccountView() : [{ id: 'default', name: '默认账号', nickname: '', note: '', enabled: true }],
          bilibili: bilibiliAccountView(),
        },
        knownChannels: knownChannelsList(config),
        accessUrls: accessUrls(),
      });
    }
    if (req.method !== 'POST') return send(res, 405, { error: '请求方法不支持' }, undefined, { allow: 'GET, POST' });
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) return send(res, 415, { error: '请发送 JSON' });
    const a = await readJson(req);
    try {
      let out;
      if (a.action === 'provision') out = provisionGroupAndSave(a);
      else if (a.action === 'toggle-platform') out = toggleGroupPlatformAndSave(a);
      else out = saveGroups(a);
      invalidateGatewayCache();
      return send(res, 200, out);
    } catch (e) {
      return e instanceof InvalidGroups ? send(res, 400, { error: e.message }) : send(res, 500, { error: '保存矩阵分组失败' });
    }
  }
  if (u.pathname.startsWith('/static/')) { const f = path.join(DIR, 'web', path.basename(u.pathname)); if (!/\.(css|js|png|svg)$/.test(f) || !fs.existsSync(f)) return send(res, 404, ''); return send(res, 200, fs.readFileSync(f), f.endsWith('.css') ? 'text/css; charset=utf-8' : f.endsWith('.png') ? 'image/png' : f.endsWith('.svg') ? 'image/svg+xml' : 'text/javascript; charset=utf-8'); }
  if (u.pathname === '/p') return send(res, 200, fs.readFileSync(path.join(DIR, 'web', 'pages.html')), 'text/html; charset=utf-8');
  if (u.pathname === '/assets' || u.pathname === '/assets/') return send(res, 200, fs.readFileSync(path.join(DIR, 'web', 'assets.html')), 'text/html; charset=utf-8');
  if (u.pathname.startsWith('/assets/api/')) return await proxyMediaHub(req, res, u, config);
  if (u.pathname === '/home') return send(res, 200, fs.readFileSync(path.join(DIR, 'web', 'home.html')), 'text/html; charset=utf-8');   // z家总览
  if (u.pathname === '/api/gateway') return send(res, 200, await gatewayData(config, { platforms: platformList() }));
  if (u.pathname === '/go/bothouse') { const to = bothouseJump(config); return to ? send(res, 302, '', 'text/plain', { location: to, 'cache-control': 'no-store' }) : send(res, 404, '<meta charset="utf-8">没配 config.gateway.bothouseUrl', 'text/html; charset=utf-8'); }
  if (u.pathname === '/board') return send(res, 200, fs.readFileSync(path.join(DIR, 'web', 'board.html')), 'text/html; charset=utf-8');
  if (u.pathname === '/') return send(res, 200, fs.readFileSync(path.join(DIR, 'web', 'board.html')), 'text/html; charset=utf-8');
  if (u.pathname === '/widget') {   // 小组件安装页（已登录才能看）：脚本里填好 z家 地址和小组件口令，手机上一键复制
    if (!W.widgetToken) return send(res, 404, '<meta charset="utf-8">没配 config.web.widgetToken', 'text/html; charset=utf-8');
    return send(res, 200, widgetPage(widgetScript(req, 'maitian-loader.js')), 'text/html; charset=utf-8');
  }
  if (u.pathname === '/api/overview') {
    const salesOnly = !!SITE?.salesOnly, salesNow = Date.now(), range = salesOnly && salesDateRange(salesNow);
    const readable = matchesSiteData(getMeta('siteShopName'));
    const siteDays = !readable ? [] : salesOnly ? db.prepare('SELECT * FROM site_daily WHERE day>=? AND day<=? ORDER BY day').all(range.start, range.today) : db.prepare('SELECT * FROM site_daily ORDER BY day').all();
    const sales = salesOnly ? buildSalesSummary({ days: siteDays, now: salesNow,
      orders: readable ? db.prepare('SELECT id,title,amount,status,time,kind FROM site_orders ORDER BY time DESC,id DESC LIMIT 10').all() : [],
      syncedAt: readable && getMeta('siteLiveSyncedAt'), ordersSyncedAt: readable && getMeta('siteOrdersSyncedAt'), error: getMeta('siteError'), ordersError: getMeta('siteOrdersError') }) : null;
    const episodeRows = episodes().sort((a, b) => (b.episode || 0) - (a.episode || 0)).map(e => episodeView(e));
    const platHealth = platformList();
    const followerRows = db.prepare("SELECT day, platform, total, gain, loss, source FROM followers WHERE day >= date('now','localtime','-40 day') ORDER BY day").all();
    const accountVideos = db.prepare('SELECT platform, views FROM account_videos WHERE active=1').all();
    const accountStatuses = db.prepare('SELECT platform AS id, synced_at AS syncedAt, count, error FROM account_traffic_state').all();
    const gv = buildGroupViews(config, { platformHealth: platHealth, followers: followerRows, accountStatuses, accountVideos });
    const [chromeIsUp, muse] = await Promise.all([
      chromeUp(),
      config.muse?.enabled === false ? null : collectMuseAccountsStatus(config).catch(() => null),
    ]);
    return send(res, 200, { name: config.name || 'z家', siteOn: !!SITE, siteSalesOnly: salesOnly, siteSyncedAt: SITE ? getMeta('siteSyncedAt') : '', siteError: SITE ? getMeta('siteError') : '', learn: learnOn(config) ? learnUrl('maitian-board') : '', siteName: SITE ? SITE.name : '', siteLogo: !!(SITE && config.site.logo), board: config.board && config.board.url, driver: config.driver,
      episodes: episodeRows, actions: actions.slice(-8).reverse(),
      groups: gv.groups, ungroupedTargets: gv.ungrouped, accessUrls: accessUrls(), muse,
      site: { days: siteDays, channels: readable && !salesOnly ? db.prepare('SELECT * FROM site_channels ORDER BY revenue DESC').all() : [],
        campaigns: readable && !salesOnly ? db.prepare('SELECT * FROM site_campaigns ORDER BY reg DESC').all() : [], campaignsOn: SITE && !salesOnly && getMeta('siteCampaigns') === 'on', ...(sales && { sales }) },
      metrics: db.prepare('SELECT day, episode_id, platform, views, likes, comments, favorites, shares FROM metrics ORDER BY day').all(),
      followers: followerRows,
      samples: db.prepare('SELECT ts, episode_id, platform, views FROM samples ORDER BY ts').all(),
      feed: feed(), health: { nas: fs.existsSync(config.rootPath), chrome: chromeIsUp, metricsDay: getMeta('metricsDay') || '', doctorDay: getMeta('doctorDay') || '', platforms: platHealth }, now: new Date().toISOString() });
  }
  if (u.pathname === '/site-logo') { const f = SITE && config.site.logo && path.resolve(ROOT, config.site.logo); return f && fs.existsSync(f) ? send(res, 200, fs.readFileSync(f), /\.svg$/.test(f) ? 'image/svg+xml' : /\.jpe?g$/.test(f) ? 'image/jpeg' : 'image/png', { 'cache-control': 'max-age=3600' }) : send(res, 404, ''); }
  if (u.pathname === '/api/episode') { const ep = getEpisode(u.searchParams.get('id')); return ep ? send(res, 200, episodeView(ep, true)) : send(res, 404, { error: '没有这一期' }); }
  if (u.pathname === '/api/preflight') {   // 发布前成片体检：结果按成片缓存，成片不变不重扫
    const ep = getEpisode(u.searchParams.get('id')); if (!ep) return send(res, 404, { error: '没有这一期' });
    if (!readPj(ep.dir)) return send(res, 200, { ok: true, platforms: [], videos: {}, fixable: [], note: '读不到工程目录' });
    try { return send(res, 200, await checkProject(ep.dir)); } catch (e) { return send(res, 200, { ok: false, platforms: [], videos: {}, fixable: [], note: '体检没跑成：' + e.message }); }
  }
  if (u.pathname === '/cover' || u.pathname === '/shot') {
    const ep = getEpisode(u.searchParams.get('id')); if (!ep) return send(res, 404, '');
    let f;
    if (u.pathname === '/shot') f = path.join(ep.dir, '发布档案', `${(u.searchParams.get('p') || '').replace(/[^a-zA-Z0-9_@-]/g, '')}.jpg`);
    else { const pj = readPj(ep.dir) || {}; const rel = (pj.covers || {})[u.searchParams.get('k') || '4x3'] || Object.values(pj.covers || {})[0]; f = rel && path.join(ep.dir, rel); }
    if (!f || !f.startsWith(ep.dir) || !fs.existsSync(f)) return send(res, 404, '');
    // 远程打开时原图（每张 ~700KB）太慢：默认给缩略图（长边 ≤ w，默认 720，JPEG），缓存在 data/thumbs；?full=1 给原图
    if (!u.searchParams.get('full') && !/\.svg$/.test(f)) { const t = thumb(f, Math.min(1600, +u.searchParams.get('w') || 720)); if (t) return send(res, 200, fs.readFileSync(t), 'image/jpeg', { 'cache-control': 'max-age=3600' }); }
    return send(res, 200, fs.readFileSync(f), /\.png$/.test(f) ? 'image/png' : /\.svg$/.test(f) ? 'image/svg+xml' : 'image/jpeg', { 'cache-control': 'max-age=300' });
  }
  // Account traffic stays separate from publishing and integration actions.
  if (u.pathname === '/api/account-traffic') {
    const { accountTargets } = await import('./account-targets.mjs');
    let targets;
    try { targets = accountTargets(JSON.parse(fs.readFileSync(CFG, 'utf8'))); }
    catch { return send(res, 400, { error: '账号配置无效' }); }
    const direct = (process.env.HUB_DRIVER || config.driver || 'direct') === 'direct';
    if (req.method === 'GET') {
      const { accountTrafficView } = await import('./account-traffic.mjs');
      const groups = groupsOf(config).filter(g => g.enabled && !g.removed).map(g => ({
        id: g.id, name: g.name, topic: g.topic, targetIds: g.targetIds,
      }));
      return send(res, 200, { ...accountTrafficView(db, targets.map(t => t.id)),
        accounts: targets.map(({ id, platform, name, accountId }) => ({ id, platform, name, accountId })), groups, direct });
    }
    if (req.method !== 'POST') return send(res, 405, { error: '不支持的请求方法' });
    const origin = req.headers.origin;
    const protocol = req.headers['x-forwarded-proto'] || (req.socket.encrypted || /https/.test(req.headers['cf-visitor'] || '') ? 'https' : 'http');
    if (req.headers['sec-fetch-site'] === 'cross-site' || (origin && origin !== `${protocol}://${req.headers.host}`)) return send(res, 403, { error: '不接受其他网站发起的操作' });
    let a;
    try { a = await readJson(req); } catch { return send(res, 400, { error: '请求格式不对' }); }
    if (!a || (a.type !== 'metricsAccounts' && a.type !== 'metricsLogin')) return send(res, 400, { error: '不支持的操作' });
    const login = a.type === 'metricsLogin';
    const target = login && targets.find(t => (t.platform === 'bilibili' || t.platform === 'douyin' || t.platform === 'xhs') && t.id === a.id);
    if (login && (!direct || !target)) return send(res, 400, { error: '请在 direct 模式选择已启用的 B站、抖音或小红书账号' });
    if (login && !a.force) {
      const conflict = loginSwitchConflict([target]);
      if (conflict) return send(res, 409, conflict);
    }
    if (!login && actions.some(x => !x.done && x.type !== 'mark')) return send(res, 409, { error: '上一个操作还在跑，等它结束' });
    const rec = { type: a.type, label: login ? `打开账号登录页 · ${target.name}` : '采集账号作品', startedAt: new Date().toISOString(), done: false, ok: null, tail: '' };
    actions.push(rec);
    while (actions.length > 32 && actions[0].done) actions.shift();
    const args = login ? ['metrics-login', target.id, ...(a.force ? ['--force'] : [])] : ['metrics-accounts'];
    const child = spawn(process.execPath, [path.join(DIR, 'hub.mjs'), ...args], { cwd: ROOT, env: { ...process.env, HUB_NO_WEB: '1' } });
    const output = data => { rec.tail = (rec.tail + data).slice(-600); };
    child.stdout.on('data', output);
    child.stderr.on('data', output);
    const finish = ok => { rec.done = true; rec.ok = ok; rec.endedAt = new Date().toISOString(); };
    child.on('error', error => { output(error.message); finish(false); });
    child.on('close', code => finish(code === 0));
    return send(res, 200, { ok: true });
  }
  if (u.pathname === '/api/trends' && req.method === 'GET') {   // 热点选题雷达：沾边的热点（?all=1 看全部）、各平台抓取状态、选题池、设置
    const c = trendConfig();
    return send(res, 200, { config: { enabled: c.enabled, pushHours: c.pushHours, topics: c.topics }, everyMin: FETCH_EVERY_MIN, lastRun: getMeta('trend:lastRun') || '', sources: trendStatus(), items: trendItems({ all: u.searchParams.get('all') === '1' }), pool: poolList() });
  }
  if (u.pathname.startsWith('/api/trends/') && req.method === 'POST') {
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) return send(res, 415, { error: '请发送 JSON' });
    const a = await readJson(req);
    if (u.pathname === '/api/trends/refresh') return send(res, 200, { ok: true, sources: await collectTrends() });
    if (u.pathname === '/api/trends/pool') { const r = poolAction(a); return send(res, r.ok ? 200 : 400, r); }
    if (u.pathname === '/api/trends/settings') {
      const checked = validateTrendSettings(a);
      if (!checked.ok) return send(res, 400, { error: checked.error });
      const backup = snapConfig();
      try { config.trendRadar = { ...(config.trendRadar || {}), ...checked.settings }; saveConfig(config); }
      catch (e) { rollbackConfig(backup); return send(res, 500, { error: '写配置失败：' + e.message }); }
      return send(res, 200, { ok: true });
    }
    return send(res, 404, { error: '没有这个操作' });
  }
  if (u.pathname === '/api/traffic-alerts') {
    const view = () => ({ config: trafficAlertConfig(), basis: trafficAlertBasis(), current: detectTrafficAlerts().incidents.map(x => ({ rule: x.rule, target: x.target, message: x.message })) });
    if (req.method === 'GET') return send(res, 200, view());
    if (req.method !== 'POST') return send(res, 405, { error: '请求方法不支持' }, undefined, { allow: 'GET, POST' });
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) return send(res, 415, { error: '请发送 JSON' });
    const a = await readJson(req), checked = validateTrafficAlertConfig(a);
    if (!checked.ok) return send(res, 400, { error: checked.error });
    const backup = snapConfig();
    try {
      config.trafficAlerts = checked.config;
      saveConfig(config);
    } catch (e) {
      rollbackConfig(backup);
      return send(res, 500, { error: '写配置失败：' + e.message });
    }
    return send(res, 200, { ok: true, ...view() });
  }
  if (u.pathname === '/api/autoremake/ref') {   // 复刻修改意见参考图上传（PNG/JPEG/WebP 原始二进制）
    if (req.method !== 'POST') return send(res, 405, { error: '请求方法不支持' }, undefined, { allow: 'POST' });
    const R = await import('./autoremake.mjs');
    const id = Number(u.searchParams.get('id'));
    const name = u.searchParams.get('name') || '';
    const chunks = [];
    let total = 0, tooBig = false;
    await new Promise((ok, bad) => {
      req.on('data', (d) => {
        total += d.length;
        if (total > R.MAX_REF_BYTES) { tooBig = true; req.resume(); return; }
        chunks.push(d);
      });
      req.on('end', ok);
      req.on('error', bad);
    });
    if (tooBig) return send(res, 413, { error: '单张参考图不能超过 10 MB' });
    try {
      const ref = R.saveFeedbackRef(id, Buffer.concat(chunks), name);
      return send(res, 200, { ok: true, ref: { id: ref.id, name: ref.name, mime: ref.mime, size: ref.size, url: ref.url } });
    } catch (e) { return send(res, 400, { error: e.message }); }
  }
  if (u.pathname === '/api/autoremake/file') {   // 复刻任务的质检表、原片对成片、成片、封面、修改参考图
    const f = (await import('./autoremake.mjs')).taskFile(u.searchParams.get('id'), u.searchParams.get('f') || '', u.searchParams.get('ref') || '');
    if (!f) return send(res, 404, '');
    const size = fs.statSync(f.file).size, m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    // 页面地址带 v=文件修改时间：同一版本浏览器缓存一天（沿用主屏图标的 max-age=86400），重开、拖进度不再走公网重下；不带 v 的照旧不缓存
    const cache = u.searchParams.get('v') ? 'private, max-age=86400' : 'no-store';
    if (m && f.type === 'video/mp4') {   // 手机 Safari 放视频要分段取
      const a = m[1] ? +m[1] : 0, b = m[2] ? Math.min(+m[2], size - 1) : size - 1;
      res.writeHead(206, { 'content-type': f.type, 'content-range': `bytes ${a}-${b}/${size}`, 'accept-ranges': 'bytes', 'content-length': b - a + 1, 'cache-control': cache });
      return fs.createReadStream(f.file, { start: a, end: b }).pipe(res);
    }
    res.writeHead(200, { 'content-type': f.type, 'content-length': size, 'accept-ranges': 'bytes', 'cache-control': cache });
    return fs.createReadStream(f.file).pipe(res);
  }
  if (u.pathname === '/api/autoremake') {   // 自动复刻流水线：任务列表、一键建任务、继续跑、从某环重做、提意见转交负责 bot、确认发布
    const R = await import('./autoremake.mjs');
    if (req.method === 'GET') return send(res, 200, await R.tasksViewAsync());   // 只读；回流由 hub.mjs 每 30 分钟的 syncFeedback 写
    if (req.method !== 'POST') return send(res, 405, { error: '请求方法不支持' }, undefined, { allow: 'GET, POST' });
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) return send(res, 415, { error: '请发送 JSON' });
    const a = await readJson(req);
    try {
      if (a.action === 'create') {
        await R.refreshBridgeChannels();
        const t = R.createTask({
          url: a.url, title: a.title, platform: a.platform, postId: a.postId, owner: a.owner, stats: a.stats, why: a.why, lead: a.lead,
          group: a.group, sourceChannel: a.sourceChannel, source_channel: a.source_channel, channel: a.channel,
          sourceSession: a.sourceSession, source_session: a.source_session, session: a.session, topic: a.topic, topics: a.topics,
        }, { noRun: a.noRun === true });
        return send(res, 200, {
          ok: true,
          id: t.id,
          existed: !!t.existed,
          state: t.state || '',
          group: t.group || null,
          groupSource: t.groupSource || '',
          groupMatched: t.groupMatched || '',
          sourceChannel: t.sourceChannel || '',
          sourceSession: t.sourceSession || '',
        });
      }
      if (a.action === 'feedback') {
        const rev = await R.submitFeedback({ id: Number(a.id), stage: a.stage, shots: a.shots, comment: a.comment, refs: a.refs, assignee: a.assignee, by: a.by || '用户' });
        return send(res, 200, { ok: true, revision: rev });
      }
      if (a.action === 'revision_done') {
        const rev = R.updateRevisionResult({ id: Number(a.id), revId: a.revId, status: a.status, version: a.version, summary: a.summary, actor: a.actor, model: a.model });
        return send(res, 200, { ok: true, revision: rev });
      }
      const hasFeedback = !!String(a.comment || '').trim() || (Array.isArray(a.refs) && a.refs.length > 0);
      if (a.action === 'run') {
        if (hasFeedback) {
          const rev = await R.submitFeedback({ id: Number(a.id), stage: a.stage, shots: a.shots, comment: a.comment, refs: a.refs, assignee: a.assignee, by: a.by || '用户' });
          return send(res, 200, { ok: true, revision: rev });
        }
        R.start(Number(a.id)); return send(res, 200, { ok: true });
      }
      if (a.action === 'redo' && R.STAGES.some(([k]) => k === a.stage)) {
        if (hasFeedback) {
          const rev = await R.submitFeedback({ id: Number(a.id), stage: a.stage, shots: a.shots, comment: a.comment, refs: a.refs, assignee: a.assignee, by: a.by || '用户' });
          return send(res, 200, { ok: true, revision: rev });
        }
        R.start(Number(a.id), ['--redo', a.stage]); return send(res, 200, { ok: true });
      }
      if (a.action === 'confirm') { R.confirmPublish(Number(a.id)); return send(res, 200, { ok: true }); }
      if (a.action === 'group') { const g = R.setGroup(Number(a.id), a.group ?? ''); return send(res, 200, { ok: true, group: g?.id || null }); }
    } catch (e) { return send(res, 400, { error: e.message }); }
    return send(res, 400, { error: '不支持的操作' });
  }
  if (u.pathname === '/api/benchmark/strip') {   // 爆款拆解：逐镜动作表每行的连续帧条
    const f = (await import('./breakdown.mjs')).stripFile(u.searchParams.get('id'), u.searchParams.get('f') || '');
    return f ? send(res, 200, fs.readFileSync(f), 'image/jpeg', { 'cache-control': 'max-age=300' }) : send(res, 404, '');
  }
  if (u.pathname === '/api/benchmark') {   // 对标账号盯梢：列表、加号、删号、立即检查、下载进云盘、打开登录页
    const B = await import('./benchmark.mjs');
    const K = await import('./breakdown.mjs');   // 对标爆款拆解 + 复刻
    if (req.method === 'GET') return send(res, 200, { ...B.benchmarkView(), breakdowns: K.breakdownView(), remakeTopics: K.REMAKE_TOPICS });
    if (req.method !== 'POST') return send(res, 405, { error: '请求方法不支持' }, undefined, { allow: 'GET, POST' });
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) return send(res, 415, { error: '请发送 JSON' });
    const a = await readJson(req);
    try {
      if (a.action === 'add') { const acc = await B.addAccount(a.url); B.checkSoon([acc.id]).catch(() => {}); return send(res, 200, { ok: true, account: acc }); }
      if (a.action === 'remove') return send(res, 200, { ok: B.removeAccount(Number(a.id)) });
      if (a.action === 'check') { B.checkSoon(null).catch(() => {}); return send(res, 200, { ok: true }); }
      if (a.action === 'save') { B.startSave(String(a.platform), String(a.postId)); return send(res, 200, { ok: true }); }
      if (a.action === 'login' && B.LOGIN_URLS[a.platform]) {
        if (!a.force) {
          const conflict = loginSwitchConflict([a.platform]);
          if (conflict) return send(res, 409, conflict);
        }
        await B.openLogin(a.platform, { force: !!a.force });
        return send(res, 200, { ok: true });
      }
      if (a.action === 'breakdown') { const r = K.startBreakdown(String(a.url || '')); return send(res, 200, { ok: true, id: r.id }); }
      if (a.action === 'remake') { K.startRemake(Number(a.id), String(a.topic || '')); return send(res, 200, { ok: true }); }
    } catch (e) {
      if (e?.code === 'CCBAG_BUSY') return send(res, 409, { code: e.code, currentAccount: e.currentAccount, targetAccount: e.targetAccount, jobs: e.jobs, error: e.message });
      return send(res, 400, { error: e.message });
    }
    return send(res, 400, { error: '不支持的操作' });
  }
  if (u.pathname === '/api/integrations' && req.method === 'GET') return send(res, 200, integrations());
  if (u.pathname === '/api/integrations/feishu' && req.method === 'POST') {
    const a = await readJson(req), backup = snapConfig();
    try { applyFeishuPatch(config, { webhook: String(a.webhook ?? ''), login: a.login === true }); saveConfig(config); }
    catch (e) { rollbackConfig(backup); return /先填 webhook/.test(e.message) ? send(res, 400, { error: e.message }) : send(res, 500, { error: '写配置失败：' + e.message }); }
    W = config.web || W;   // applyFeishuPatch 可能替换了 config.web 对象
    return send(res, 200, { feishu: integrations().feishu });
  }
  if (u.pathname === '/api/integrations/site' && req.method === 'POST') {
    const a = await readJson(req), backup = snapConfig();
    try {
      applySitePatch(config, { enabled: a.enabled === undefined ? undefined : a.enabled === true, name: a.name, base: a.base, adminPath: a.adminPath, coursesApi: a.coursesApi, dashboardApi: a.dashboardApi, coursePath: a.coursePath, logo: a.logo });
      saveConfig(config);
    } catch (e) {
      rollbackConfig(backup);
      const msg = e.message || '';
      return send(res, /先填站点地址/.test(msg) ? 400 : 500, { error: /先填站点地址/.test(msg) ? msg : ('写配置失败：' + msg) });
    }
    refreshSite();
    return send(res, 200, { site: integrations().site });
  }
  if (u.pathname === '/api/integrations/feishu/test' && req.method === 'POST') {
    const a = await readJson(req);
    const r = await testFeishu(a.webhook === undefined ? config.feishuWebhook : String(a.webhook).trim());
    setMeta('integrations.feishu.lastTest', JSON.stringify({ ...r, ts: new Date().toISOString() }));
    return send(res, 200, r);
  }
  if (u.pathname === '/api/integrations/site/test' && req.method === 'POST') {
    const a = await readJson(req);
    const r = await testSite({ base: a.base, adminPath: a.adminPath, coursesApi: a.coursesApi, dashboardApi: a.dashboardApi });
    setMeta('integrations.site.lastTest', JSON.stringify({ ...r, ts: new Date().toISOString() }));
    return send(res, 200, r);
  }
  if (u.pathname === '/api/platform-toggle' && req.method === 'POST') {
    let body = ''; req.on('data', d => body += d); req.on('end', () => {
      let a; try { a = JSON.parse(body); } catch { return send(res, 400, { error: '请求格式不对' }); }
      const id = a.platform, on = a.on !== false;
      if (!PLATFORMS.includes(id)) return send(res, 400, { error: '平台不对' });
      const cur = new Set(config.disabled || []); on ? cur.delete(id) : cur.add(id);
      config.disabled = [...cur].sort();
      try { if (fs.existsSync(CFG)) fs.copyFileSync(CFG, CFG + '.bak'); fs.writeFileSync(CFG, JSON.stringify(config, null, 2) + '\n'); }
      catch (e) { config.disabled = [...(new Set(JSON.parse(fs.readFileSync(CFG, 'utf8')).disabled || []))].sort(); return send(res, 500, { error: '写配置失败：' + e.message }); }
      invalidateGatewayCache();
      send(res, 200, { ok: true, disabled: config.disabled });
    });
    return;
  }
  if (u.pathname === '/api/review' && req.method === 'POST') {   // 一键复盘：按现在的天数出这一期复盘，记进经验清单，发 Discord
    const a = await readJson(req), ep = a.id && getEpisode(a.id);
    if (!ep) return send(res, 404, { error: '没有这一期' });
    const out = reviewAndLearn(ep, ageNow(ep)), sent = await notifyDiscord(out.text);
    return send(res, 200, { ok: sent.ok, error: sent.ok ? '' : sent.error, text: out.text, learned: !!out.lesson });
  }
  if (u.pathname === '/api/action' && req.method === 'POST') {
    let body = ''; req.on('data', d => body += d); req.on('end', () => {
      let a; try { a = JSON.parse(body); } catch { return send(res, 400, { error: '请求格式不对' }); }
      const validGroup = a.group && groupsOf(config).some(g => g.enabled && !g.removed && g.id === a.group) ? a.group : null;
      const map = { sync: ['sync', a.id], metrics: a.id ? ['metrics', a.id] : ['metrics'],
        doctor: ['doctor', ...(a.platform && validActionTarget(a.platform) ? ['--only', a.platform, '--quiet'] : validGroup ? ['--group', validGroup, '--quiet'] : ['--notify'])],
        board: ['board'], followers: ['followers'],
        login: ['login', ...(a.platform && validActionTarget(a.platform) ? ['--only', a.platform] : validGroup ? ['--group', validGroup] : []), ...(a.force ? ['--force'] : [])],
        mark: ['mark', a.id, a.platform, a.state, a.note || '在z家里标记', ...(a.url ? ['--url', a.url] : [])],
        'preflight-fix': ['preflight', a.id, '--fix'] };
      const argv = map[a.type];
      if (!argv || argv.some(x => x === undefined || x === null || x === '')) return send(res, 400, { error: '不支持的操作' });
      if (a.type === 'preflight-fix' && !getEpisode(a.id)) return send(res, 404, { error: '没有这一期' });
      if (a.type === 'mark' && (a.state !== 'published' || !getEpisode(a.id) || (!NAMES[a.platform] && !validActionTarget(a.platform)))) return send(res, 400, { error: '状态不对' });
      if (a.type === 'login' && !a.force) {
        const targetIds = a.platform && validActionTarget(a.platform) ? [a.platform] : validGroup ? groupTargetIds(config, validGroup) : getTargets(config).map(t => t.id);
        const conflict = loginSwitchConflict(targetIds);
        if (conflict) return send(res, 409, conflict);
      }
      // 登录不受「同一时间只跑一个」限制：掉线时正体检着也要能马上打开登录页（有切号冲突时已由上面拦截并等用户二次确认）
      if (actions.some(x => !x.done && x.type !== 'mark') && !['mark', 'login'].includes(a.type)) return send(res, 409, { error: '上一个操作还在跑，等它结束' });
      const labelSuffix = a.platform ? ` · ${nameOf(a.platform)}` : validGroup ? ` · 分组 ${validGroup}` : '';
      const rec = { type: a.type, platform: a.platform && validActionTarget(a.platform) ? a.platform : '', group: validGroup || '', label: { sync: '取链接', metrics: '采流量', doctor: '体检', board: `同步${SITE ? SITE.name : '知识站'}数据`, followers: '采粉丝', mark: '标记状态', login: '打开登录页', retry: '重跑平台', 'preflight-fix': '转合规版' }[a.type] + labelSuffix, startedAt: new Date().toISOString(), done: false, ok: null, tail: '' };
      actions.push(rec);
      const ch = spawn(process.execPath, [path.join(DIR, 'hub.mjs'), ...argv], { cwd: ROOT, env: { ...process.env, HUB_NO_WEB: '1' } });
      const on = (d) => { rec.tail = (rec.tail + d).slice(-600); }; ch.stdout.on('data', on); ch.stderr.on('data', on);
      ch.on('close', (code) => { rec.done = true; rec.ok = code === 0; rec.endedAt = new Date().toISOString(); });
      send(res, 200, { ok: true });
    });
    return;
  }
  send(res, 404, { error: 'not found' });
}
export function startWeb({ retryBind = false, onFatalError = null } = {}) {
  const reqHandler = (req, res) => { handle(req, res).catch((e) => { try { send(res, 500, { error: e.message }); } catch {} }); };
  const srv = http.createServer(reqHandler);
  // 手机经 Tailscale 上传大视频进云盘，Node 默认 300 秒收完请求体的限制会掐断，放宽到 1 小时
  const REQUEST_TIMEOUT_MS = 3600_000;
  srv.requestTimeout = REQUEST_TIMEOUT_MS;
  const extraServers = [];
  initLogin(ROOT);
  let attempts = 0;
  let fallbackTried = false;
  const logReady = (extra = '') => console.log(`z家网页：http://localhost:${W.port}/?key=${W.key}${extra}`);
  srv.once('listening', () => logReady());

  const lanAddrs = () => {
    const out = [];
    for (const list of Object.values(os.networkInterfaces())) {
      for (const info of list || []) {
        if (!info || info.family !== 'IPv4' || info.internal) continue;
        if (/^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(info.address)) out.push(info.address);
      }
    }
    return [...new Set(out)];
  };

  const trySplitBind = () => {
    fallbackTried = true;
    // 若仅因 Tailscale Serve 等占用特定虚拟网卡地址导致 0.0.0.0 EADDRINUSE，则回退到 127.0.0.1 + 局域网 IP 分别监听
    srv.listen(W.port, '127.0.0.1', () => {
      for (const ip of lanAddrs()) {
        const s2 = http.createServer(reqHandler);
        s2.requestTimeout = REQUEST_TIMEOUT_MS;
        s2.on('error', () => {});
        s2.listen(W.port, ip);
        extraServers.push(s2);
      }
    });
  };

  const origClose = srv.close.bind(srv);
  srv.close = (cb) => {
    for (const s2 of extraServers) { try { s2.closeAllConnections?.(); s2.close(); } catch {} }
    return origClose(cb);
  };
  const origCloseAll = srv.closeAllConnections?.bind(srv);
  srv.closeAllConnections = () => {
    for (const s2 of extraServers) { try { s2.closeAllConnections?.(); } catch {} }
    origCloseAll?.();
  };

  const listen = () => srv.listen(W.port, '0.0.0.0');
  srv.on('error', (e) => {
    if (e.code === 'EADDRINUSE' && !fallbackTried && Number(W.port) > 0 && (!retryBind || attempts >= 3)) {
      trySplitBind();
      return;
    }
    if (retryBind && e.code === 'EADDRINUSE' && attempts < 15) {
      attempts++;
      setTimeout(fallbackTried ? () => srv.listen(W.port, '127.0.0.1') : listen, 500);
      return;
    }
    console.error('z家网页没起来：' + e.message);
    if (onFatalError) onFatalError(e);
    else if (retryBind) process.exit(1);
  });
  listen();
  return srv;
}
