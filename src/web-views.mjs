// z家网页只读视图与通用操作辅助：平台列表、期数详情、动态流、小组件、缩略图、后台任务启动
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { db, NAMES, STATE_CN, episodes, getTasks, recentLogs, getSnapshot, getMeta } from './db.mjs';
import { config } from './feishu.mjs';
import { SITE, siteOn, matchesSiteData } from './site.mjs';
import { review, ageNow } from './review.mjs';
import { ROOT as CCBAG_ROOT } from './ccbag.mjs';
import { ccbagAccountOf, checkCcbagSwitchConflict } from './chrome-shim.mjs';
import { douyinTargets, douyinAccountsOf, targetDisplayName, isDouyinTarget, getDouyinIdentity } from './douyin-accounts.mjs';
import { xhsAccountsOf } from './xhs-accounts.mjs';
import { accountsOf, getTargets, groupDisabledTargetIds } from './targets.mjs';

export const SRC_DIR = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(SRC_DIR, '..');
const latestMetricStmt = db.prepare('SELECT * FROM metrics WHERE episode_id=? AND platform=? ORDER BY day DESC LIMIT 1');

const readPj = (dir) => {
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'publish.json'), 'utf8')); }
  catch { return null; }
};
const shortTitle = (n) => n.split(/[｜|]/)[0].trim();
const nickOf = (name, pj) => (pj && pj.nick) || (shortTitle(name).split(/[，,？?！!：:。]/)[0].trim() || shortTitle(name)).slice(0, 16);
const metaJson = (k) => { const v = getMeta(k); if (!v) return null; try { return JSON.parse(v); } catch { return null; } };

export const activePlatforms = () => [
  'bilibili', 'douyin', 'xhs', 'channels', 'youtube', 'x', 'instagram', 'threads',
  ...(config.batches?.flat().includes('wechat') ? ['wechat'] : []),
];
export const nameOf = (id) => targetDisplayName(id, config) || NAMES[id] || id;
export const validActionTarget = (id) => activePlatforms().includes(id)
  || (isDouyinTarget(id) && douyinTargets(config).some(t => t.id === id))
  || getTargets(config).some(t => t.id === id);

/** 检查目标账号是否触发 CCBagB 切号冲突。 */
export function loginSwitchConflict(targetsOrIds, actions) {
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

function mapMultiAccountRows(list, { platform, label, groupOff, disabled, getVerifiedNick = () => '', extraFields = () => ({}) }) {
  return list.map(a => {
    const tid = a.id === 'default' ? platform : `${platform}@${a.id}`;
    const isOff = disabled || !a.enabled || groupOff.has(tid);
    const verifiedNick = isOff ? '' : getVerifiedNick(tid);
    return {
      id: tid,
      name: a.id === 'default' && a.name === '默认账号' ? label : `${label} · ${a.name}`,
      basePlatform: platform,
      accountId: a.id,
      ...extraFields(a),
      verifiedNickname: verifiedNick,
      state: isOff ? '' : (getMeta(`login:${tid}`) || ''),
      reason: isOff ? '' : (getMeta(`loginReason:${tid}`) || (verifiedNick ? `已核对昵称：${verifiedNick}` : '')),
      day: isOff ? '' : (getMeta(`loginDay:${tid}`) || ''),
      disabled: isOff,
      disabledByGroup: !disabled && a.enabled && groupOff.has(tid),
      canAct: !isOff,
    };
  });
}

/** 汇总所有平台及多账号登录健康状态列表。 */
export function platformList() {
  const groupOff = groupDisabledTargetIds(config);
  const platforms = activePlatforms();
  return platforms.filter(id => id !== 'zsz' || !SITE?.salesOnly).flatMap(id => {
    const disabled = (config.disabled || []).includes(id);
    if (id === 'douyin' && Array.isArray(config.douyinAccounts) && config.douyinAccounts.length) {
      const dyList = douyinAccountsOf(config).filter(a => !a.removed);
      if (dyList.length) {
        return mapMultiAccountRows(dyList, {
          platform: 'douyin', label: '抖音', groupOff, disabled,
          getVerifiedNick: tid => getDouyinIdentity(db, tid)?.nickname || getMeta(`loginNick:${tid}`) || '',
          extraFields: a => ({ nickname: a.nickname || '', note: a.note || '' }),
        });
      }
    }
    if (id === 'xhs' && Array.isArray(config.xhsAccounts) && config.xhsAccounts.length) {
      const xhList = xhsAccountsOf(config).filter(a => !a.removed);
      if (xhList.length) {
        return mapMultiAccountRows(xhList, {
          platform: 'xhs', label: '小红书', groupOff, disabled,
          getVerifiedNick: tid => getMeta(`loginNick:${tid}`) || '',
          extraFields: a => {
            const tid = a.id === 'default' ? 'xhs' : `xhs@${a.id}`;
            return { nickname: a.nickname || '', note: a.note || '', siteOrigin: getMeta(`xhsSite:${tid}`) || '' };
          },
        });
      }
    }
    if (id === 'bilibili' && Array.isArray(config.bilibiliAccounts) && config.bilibiliAccounts.length) {
      const blList = accountsOf(config).filter(a => !a.removed);
      if (blList.length) {
        return mapMultiAccountRows(blList, {
          platform: 'bilibili', label: 'B站', groupOff, disabled,
          getVerifiedNick: tid => getMeta(`loginNick:${tid}`) || '',
          extraFields: a => ({ uid: a.uid || '' }),
        });
      }
    }
    const isOff = disabled || groupOff.has(id);
    return [{
      id, name: nameOf(id),
      state: isOff ? '' : (getMeta(`login:${id}`) || ''),
      reason: isOff ? '' : (getMeta(`loginReason:${id}`) || ''),
      day: isOff ? '' : (getMeta(`loginDay:${id}`) || ''),
      disabled: isOff,
    }];
  });
}

function isTailscaleIp(ip) {
  const m = String(ip).match(/^100\.(\d+)\./);
  return !!(m && Number(m[1]) >= 64 && Number(m[1]) <= 127);
}

/** 采集本机、局域网、Tailscale 与 Tunnel 访问地址。 */
export function accessUrls(W) {
  const port = Number(W.port) || 8787;
  const lan = [], tailscale = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const info of list || []) {
      if (!info || info.family !== 'IPv4' || info.internal) continue;
      const addr = info.address;
      if (isTailscaleIp(addr)) tailscale.push(`http://${addr}:${port}`);
      else if (/^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(addr)) lan.push(`http://${addr}:${port}`);
    }
  }
  let tunnel = '';
  try { tunnel = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'data', 'tunnel.json'), 'utf8')).base || ''; } catch {}
  return { local: `http://127.0.0.1:${port}`, lan: [...new Set(lan)], tailscale: [...new Set(tailscale)], tunnel, keyRequired: !!W.key };
}

/** 枚举本机可用的局域网 IPv4 地址（供端口分拆监听兜底）。 */
export function lanAddrs() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const info of list || []) {
      if (!info || info.family !== 'IPv4' || info.internal) continue;
      if (/^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(info.address)) out.push(info.address);
    }
  }
  return [...new Set(out)];
}

/** 构造单期发布视图（full=true 包含日志、分天曲线、复盘卡片与工程文件列表）。 */
export function episodeView(ep, full = false) {
  const snap = getSnapshot(ep.id), pj = (snap && JSON.parse(snap.project)) || readPj(ep.dir) || { platforms: {} };
  let views = 0, inter = 0;
  const tasks = getTasks(ep.id).map(t => {
    const m = latestMetricStmt.get(ep.id, t.platform) || null;
    if (m) { views += m.views || 0; inter += (m.likes || 0) + (m.comments || 0) + (m.favorites || 0) + (m.shares || 0); }
    const p = pj.platforms[t.platform] || {};
    return {
      platform: t.platform, name: nameOf(t.platform), state: t.state, stateCn: STATE_CN[t.state] || t.state,
      detail: t.detail || '', url: t.url || '', updatedAt: t.updated_at,
      m: m && { day: m.day, views: m.views, likes: m.likes, comments: m.comments, favorites: m.favorites, shares: m.shares, extra: JSON.parse(m.extra || '{}') },
      publishedAt: t.published_at || p.published_at || '', publishedTitle: t.published_title || p.published_title || '',
      ...(full ? { copy: { title: p.title || p.shortTitle || '', body: p.desc || p.body || p.text || p.description || '', tags: p.tags || p.topics || [], covers: p.covers || [] }, shot: fs.existsSync(path.join(ep.dir, '发布档案', `${t.platform}.jpg`)) } : {}),
    };
  });
  const covers = Object.keys(pj.covers || {});
  let coverMtime = 0, coverSize = 0;
  for (const k of covers) { try { const s = fs.statSync(path.join(ep.dir, pj.covers[k])); coverMtime = Math.max(coverMtime, Math.round(s.mtimeMs)); coverSize += s.size; } catch {} }
  const coverVer = coverMtime ? Math.round(coverMtime / 1000).toString(36) + '-' + coverSize.toString(36) : '';
  const MAIN_PLAT = ['douyin', 'bilibili', 'xhs', 'youtube', 'x', 'instagram', 'zsz'];
  const when = (raw) => {
    if (!raw) return NaN;
    const x = String(raw).replace(' ', 'T');
    return Date.parse(/[zZ]$|[+-]\d\d:?\d\d$/.test(x) ? x : x + (x.length === 16 ? ':00+08:00' : '+08:00'));
  };
  const ANCHOR_PLAT = new Set([...MAIN_PLAT, 'channels']);
  let firstPublish = 0, anyPublish = 0;
  for (const [pid, p] of Object.entries(pj.platforms || {})) {
    if (p.skip) continue;
    const basePid = String(pid).split('@')[0];
    const t = when((tasks.find(x => x.platform === pid) || {}).publishedAt || p.published_at);
    if (!Number.isFinite(t)) continue;
    if (ANCHOR_PLAT.has(basePid) && (!anyPublish || t < anyPublish)) anyPublish = t;
    if (MAIN_PLAT.includes(basePid) && (!firstPublish || t < firstPublish)) firstPublish = t;
  }
  const fallback = Object.entries(pj.platforms || {}).filter(([, p]) => !p.skip).map(([, p]) => when(p.published_at)).filter(Number.isFinite);
  const publishMs = firstPublish || anyPublish || (fallback.length ? Math.min(...fallback) : 0);
  const publishAt = publishMs ? new Date(publishMs).toISOString() : '';
  const out = {
    id: ep.id, episode: ep.episode, name: ep.name, short: shortTitle(ep.name), nick: nickOf(ep.name, pj),
    schedule: ep.schedule, publishAt, createdAt: ep.created_at, dir: ep.dir,
    campaign: (JSON.stringify(pj.platforms).match(/utm_campaign=([\w-]+)/) || [])[1] || '',
    covers, coverVer, durationSec: pj.durationSec || 0, tasks, views, inter,
  };
  if (full) {
    out.logs = recentLogs(ep.id, 200);
    out.metrics = db.prepare('SELECT day, platform, views, likes, comments, favorites, shares FROM metrics WHERE episode_id=? ORDER BY day').all(ep.id);
    out.snapshotAt = snap && snap.taken_at;
    const t0 = Date.parse(ep.schedule || ep.created_at);
    out.reviews = tasks.some(t => t.state === 'published') ? [1, 3, 7].filter(a => Date.now() >= t0 + a * 864e5 || a === 1).map(a => {
      try {
        const r = review(ep, a);
        return {
          age: a, partial: Date.now() < t0 + a * 864e5, views: r.cur.views, ints: r.cur.ints,
          rows: r.cur.rows.map(x => ({ p: x.p, views: x.m.views, inter: x.m.likes + x.m.comments + x.m.favorites + x.m.shares })),
          prev: r.prev && { nick: r.prev.nick, views: r.prev.views, rows: r.prev.rows.map(x => ({ p: x.p, views: x.m.views })) },
          fans: r.fans.sum, conv: r.conv || null,
        };
      } catch { return null; }
    }).filter(Boolean) : [];
    out.files = ['成片.mp4', '字幕.srt', '发布素材.md', 'publish.json', '发布记录.json'].filter(f => fs.existsSync(path.join(ep.dir, f)));
  }
  return out;
}

const ACT = {
  links: '取链接', mark: '标记', 'login-expired': '登录过期', upload: '上传', fill: '填写', submit: '提交',
  verify: '核对', state: '状态', 'start-batch': '开跑', plan: '登记计划', 'manual-submit': '手动提交',
  'metrics-error': '采集出错', 'screenshot-error': '截图失败', 'article-job': '长文', 'deferred-run': '自动建课',
};

/** 读取最近 N 条操作动态。 */
export function feed(n = 14) {
  const names = Object.fromEntries(episodes().map(e => [e.id, e.episode]));
  const nicks = Object.fromEntries(episodes().map(e => [e.id, nickOf(e.name, readPj(e.dir))]));
  return db.prepare('SELECT * FROM logs ORDER BY id DESC LIMIT ?').all(n).map(l => {
    let r = l.result || '';
    try { const j = JSON.parse(r); r = j.status || j.note || ''; } catch {}
    return { ts: l.ts, episode: names[l.episode_id] || '', nick: nicks[l.episode_id] || '', platform: nameOf(l.platform) || '', action: ACT[l.action] || l.action, result: STATE_CN[r] || String(r).slice(0, 40) };
  });
}

/** 探测 CCBagB 浏览器 MCP 套接字是否在线。 */
export async function chromeUp() {
  return new Promise(res => {
    const s = net.connect(path.join(CCBAG_ROOT, 'automation-run', 'mcp.sock'));
    const done = v => { s.destroy(); res(v); };
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
    setTimeout(() => done(false), 800).unref();
  });
}

export const latestPublished = () => episodes().filter(e => e.schedule && Date.parse(e.schedule) <= Date.now()).sort((a, b) => Date.parse(b.schedule) - Date.parse(a.schedule))[0];

export function widgetScript(req, file, W) {
  let base = `${req.headers['x-forwarded-proto'] || (req.headers['cf-visitor'] ? 'https' : 'http')}://${req.headers.host}`;
  try { base = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'data', 'tunnel.json'), 'utf8')).base || base; } catch {}
  return fs.readFileSync(path.join(ROOT_DIR, 'scripts', 'widget', file), 'utf8').replace('__MAITIAN_URL__', base).replace('__WIDGET_TOKEN__', W.widgetToken);
}

/** 手机小组件只读汇总数据（粉丝、涨幅、最新一期播放、站点近 7 天）。 */
export function widgetData(W) {
  const ORDER = ['bilibili', 'douyin', 'xhs', 'channels', 'youtube', 'x', 'instagram', 'threads'];
  const rows = db.prepare("SELECT day, platform, total FROM followers WHERE day >= date('now','localtime','-40 day') AND total IS NOT NULL ORDER BY day").all();
  const by = {}; for (const r of rows) (by[r.platform] ||= []).push(r);
  const today = new Date().toLocaleDateString('sv-SE');
  const ago = (d, n) => { const t = new Date(d + 'T12:00:00'); t.setDate(t.getDate() - n); return t.toLocaleDateString('sv-SE'); };
  const stat = (p) => {
    const a = by[p]; if (!a || !a.length) return null;
    const last = a[a.length - 1];
    const prev = [...a].reverse().find(r => r.day < last.day);
    const week = [...a].reverse().find(r => r.day <= ago(last.day, 7)) || (a[0] !== last ? a[0] : null);
    return { id: p, name: NAMES[p] || p, total: last.total, today: last.day === today && prev ? last.total - prev.total : 0, week: week ? last.total - week.total : 0, day: last.day };
  };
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
  return {
    name: config.name || 'z家', owner: W.owner || '', avatar: !!W.avatar,
    fans: { total: sum('total'), today: sum('today'), week: sum('week') }, platforms,
    latest: ev && { title: ev.short, nick: ev.nick, views: ev.views, inter: ev.inter, hours: Math.round((now - Date.parse(pub.schedule)) / 36e5) },
    site: SITE && (SITE.salesOnly ? { name: SITE.name, salesOnly: true, dataThrough: days.length ? siteDay : null, orders: salesTotal('orders'), revenue, refund, net: revenue != null && refund != null ? Math.round((revenue - refund) * 100) / 100 : null }
      : { name: SITE.name, users: zsz && zsz.total, reg: days.reduce((n, d) => n + (d.reg || 0), 0), vip: days.reduce((n, d) => n + (d.vip || 0), 0), revenue: days.reduce((n, d) => n + (d.revenue || 0), 0) }),
    metricsDay: getMeta('metricsDay') || '', now: new Date().toISOString(),
  };
}

export const widgetPage = (code) => `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>z家小组件</title>
<style>body{font-family:-apple-system,'PingFang SC',sans-serif;margin:0;padding:22px 18px 40px;background:#f6f1e6;color:#1c1a16;line-height:1.6}h1{font-size:24px;margin:0 0 6px}ol{padding-left:20px;font-size:15px}li{margin:6px 0}
button{width:100%;height:50px;border:0;border-radius:14px;background:#1c1a16;color:#fff;font-size:17px;font-weight:800;margin:14px 0}pre{background:#fff;border-radius:12px;padding:12px;font-size:11px;max-height:220px;overflow:auto;white-space:pre-wrap;word-break:break-all}
.tip{font-size:13px;color:#7a7160}</style></head><body><h1>z家小组件</h1>
<ol><li>App Store 安装 <b>Scriptable</b>（免费）</li><li>点下面的按钮复制脚本（自动更新的加载器，只需粘贴这一次）</li><li>打开 Scriptable → 右上角 <b>＋</b> → 粘贴 → 标题改成「z家」；已经有「麦田」或「z家」脚本的，打开它全选、粘贴覆盖</li><li>长按桌面 → 左上角 <b>＋</b> → 搜 Scriptable → 选中号 → 添加；长按小组件 → 编辑小组件 → Script 选「z家」</li><li>锁屏：长按锁屏 → 自定 → 添加小组件 → Scriptable → 同样选「z家」</li></ol>
<button id="b">复制脚本</button><p class="tip">以后小组件改样式，手机上会自动用上新版，不用再粘贴。脚本里带着小组件口令，只能读汇总数字（粉丝、播放、站点近 7 天），打不开 z家 别的页面。别发给别人；泄露了在 config.json 换一个 widgetToken 即可。</p>
<pre id="c"></pre><script>const code=${JSON.stringify(code).replace(/</g, '\\u003c')};document.getElementById('c').textContent=code;
document.getElementById('b').onclick=async()=>{try{await navigator.clipboard.writeText(code);b.textContent='已复制 ✓';}catch{const r=document.createRange();r.selectNodeContents(c);getSelection().removeAllRanges();getSelection().addRange(r);b.textContent='长按选中的文字复制';}};</script></body></html>`;

/** 使用 macOS sips 生成并按文件修改时间缓存 JPEG 缩略图。 */
export function thumb(f, w) {
  try {
    const st = fs.statSync(f), dir = path.join(ROOT_DIR, 'data', 'thumbs');
    const out = path.join(dir, crypto.createHash('sha1').update(`${f}|${st.mtimeMs}|${w}`).digest('hex') + '.jpg');
    if (fs.existsSync(out)) return out;
    fs.mkdirSync(dir, { recursive: true });
    execFileSync('/usr/bin/sips', ['-Z', String(w), '-s', 'format', 'jpeg', '-s', 'formatOptions', '78', f, '--out', out], { stdio: 'ignore', timeout: 20000 });
    return fs.existsSync(out) ? out : null;
  } catch { return null; }
}

/** 集成配置与近期站点汇总视图。 */
export function integrations(W) {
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

/** 在后台拉起 hub.mjs 子命令并把输出与完成状态记入共享 actions 列表。 */
export function spawnHubAction(actions, rec, argv, { maxActions = 0 } = {}) {
  actions.push(rec);
  if (maxActions > 0) {
    while (actions.length > maxActions && actions[0].done) actions.shift();
  }
  const child = spawn(process.execPath, [path.join(SRC_DIR, 'hub.mjs'), ...argv], {
    cwd: ROOT_DIR,
    env: { ...process.env, HUB_NO_WEB: '1' },
  });
  const output = (d) => { rec.tail = (rec.tail + d).slice(-600); };
  const finish = (ok) => { rec.done = true; rec.ok = ok; rec.endedAt = new Date().toISOString(); };
  child.stdout.on('data', output);
  child.stderr.on('data', output);
  child.on('error', (err) => { output(err.message); finish(false); });
  child.on('close', (code) => finish(code === 0));
  return child;
}

export const snapConfig = () => JSON.parse(JSON.stringify(config));
export const rollbackConfig = (backup) => { for (const k of Object.keys(config)) delete config[k]; Object.assign(config, backup); };
export const readEpisodeProject = readPj;
