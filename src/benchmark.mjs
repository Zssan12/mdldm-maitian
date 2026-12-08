// 对标账号盯梢：填别人的 B站 / 抖音 / 小红书主页，发新作品就推 Discord，之后几天记涨势、标出爆款；
// 看中的一条能一键下载（无水印）进云盘素材库并转出文字稿。
// 取数都走 z家 自己的专用浏览器（读页面已经拿到的数据，不自己签名、不另装服务）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { db } from './db.mjs';
import { config } from './feishu.mjs';
import { notifyDiscordAlert } from './discord.mjs';
import { accountTargets } from './account-targets.mjs';
import { trafficAlertConfig } from './traffic-alerts.mjs';

export const PLATFORM_NAMES = { bilibili: 'B站', douyin: '抖音', xhs: '小红书' };
// 来源：沿用复盘看第 1/3/7 天，新作品涨势记到第 7 天为止
const TRACK_DAYS = 7;
// 来源：沿用 traffic-alerts.mjs 的 DAY_MS，一整天的毫秒数
const DAY_MS = 864e5;
// 来源：本地语音识别服务 local.bothouse.whisper-stt 的地址，沿用 watchvid.py 的 LOCAL_WHISPER_URL
const DEFAULT_ASR_URL = 'http://127.0.0.1:18997/v1/audio/transcriptions';
// 来源：用户 2026-11-24 定的素材库「仓库/<用途>/」放公共素材，对标视频归这里
const DRIVE_ROOT = 'gdrive:素材库/仓库/对标参考';
const RCLONE = path.join(os.homedir(), '.local/bin/rclone-airport');

db.exec(`
CREATE TABLE IF NOT EXISTS bench_accounts (id INTEGER PRIMARY KEY AUTOINCREMENT, platform TEXT NOT NULL, uid TEXT NOT NULL, url TEXT NOT NULL, name TEXT, added_at TEXT, checked_at TEXT, ok_at TEXT, error TEXT, UNIQUE(platform, uid));
CREATE TABLE IF NOT EXISTS bench_posts (platform TEXT, post_id TEXT, account_id INTEGER, title TEXT, cover TEXT, url TEXT, published_at TEXT, first_seen TEXT, pinned INTEGER, notified_at TEXT, hot_at TEXT, PRIMARY KEY (platform, post_id));
CREATE TABLE IF NOT EXISTS bench_samples (platform TEXT, post_id TEXT, ts TEXT, views INTEGER, likes INTEGER, comments INTEGER, PRIMARY KEY (platform, post_id, ts));
CREATE TABLE IF NOT EXISTS bench_saves (platform TEXT, post_id TEXT, state TEXT, detail TEXT, drive_path TEXT, transcript TEXT, updated_at TEXT, PRIMARY KEY (platform, post_id));
`);

const nowIso = () => new Date().toISOString();
// 来源：北京时间 = UTC+8，沿用 traffic-alerts.mjs 的 bjDay 写法
const bj = (t) => new Date(t + 8 * 3600e3).toISOString().slice(0, 16).replace('T', ' ');

// ---------- 主页链接 ----------
const SHORT = /https?:\/\/(?:b23\.tv|v\.douyin\.com|xhslink\.com)\/[^\s，,。]+/i;
export function parseAccountUrl(input) {
  const text = String(input || '').trim();
  const url = (text.match(/https?:\/\/[^\s，,。]+/) || [])[0] || text;
  let m;
  if ((m = url.match(/space\.bilibili\.com\/(\d+)/))) return { platform: 'bilibili', uid: m[1], url: `https://space.bilibili.com/${m[1]}` };
  if ((m = url.match(/douyin\.com\/user\/(MS4w[\w-]+)/))) return { platform: 'douyin', uid: m[1], url: `https://www.douyin.com/user/${m[1]}` };
  if ((m = url.match(/xiaohongshu\.com\/user\/profile\/([0-9a-f]{24})/))) {
    const u = new URL(url.startsWith('http') ? url : `https://${url}`), tok = u.searchParams.get('xsec_token');
    return { platform: 'xhs', uid: m[1], url: `https://www.xiaohongshu.com/user/profile/${m[1]}${tok ? `?xsec_token=${encodeURIComponent(tok)}&xsec_source=${encodeURIComponent(u.searchParams.get('xsec_source') || 'app_share')}` : ''}` };
  }
  return null;
}
// App 里「分享主页」给的是短链，先跟跳转
async function resolveInput(input) {
  const direct = parseAccountUrl(input);
  if (direct) return direct;
  const short = (String(input).match(SHORT) || [])[0];
  if (!short) return null;
  let u = short;
  // 来源：短链一般跳一两次，跟到第 5 次还没到主页就算认不出
  for (let i = 0; i < 5 && u; i++) {
    // 来源：沿用 B站采集单次请求 15 秒超时
    const r = await fetch(u, { redirect: 'manual', signal: AbortSignal.timeout(15000) });
    const loc = r.headers.get('location');
    const hit = parseAccountUrl(loc || '');
    if (hit) return hit;
    u = loc && new URL(loc, u).href;
  }
  return null;
}

export async function addAccount(input) {
  const a = await resolveInput(input);
  if (!a) throw new Error('认不出这个主页链接：要 B站空间、抖音主页或小红书主页的链接（App 里「分享主页」复制的也行）');
  const old = db.prepare('SELECT id FROM bench_accounts WHERE platform=? AND uid=?').get(a.platform, a.uid);
  if (old) { db.prepare('UPDATE bench_accounts SET url=? WHERE id=?').run(a.url, old.id); return { id: old.id, ...a, existed: true }; }
  const r = db.prepare('INSERT INTO bench_accounts (platform, uid, url, name, added_at) VALUES (?,?,?,?,?)').run(a.platform, a.uid, a.url, null, nowIso());
  return { id: Number(r.lastInsertRowid), ...a };
}
export function removeAccount(id) {
  return db.prepare('DELETE FROM bench_accounts WHERE id=?').run(id).changes > 0;
}

// ---------- 专用浏览器 ----------
function browserTarget(platform) {
  const ts = accountTargets(config);
  return ts.find(t => t.platform === platform) || ts[0];
}
async function withPage(platform, url, fn, { hook } = {}) {
  const shim = await import('./chrome-shim.mjs');
  return shim.withBrowser(browserTarget(platform), async () => {
    await shim.launchChrome();
    const t = await shim.chrome.tabs.create({ url: hook ? 'about:blank' : url, active: false });
    const send = (m, p) => shim.chrome.debugger.sendCommand({ tabId: t.id }, m, p);
    const ev = async (expression) => {
      const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description?.split('\n')[0] || '页面脚本出错');
      return r.result.value;
    };
    try {
      if (hook) { await send('Page.enable', {}); await send('Page.addScriptToEvaluateOnNewDocument', { source: hook }); await send('Page.navigate', { url }); }
      return await fn(ev);
    } finally { await shim.chrome.tabs.remove(t.id).catch(() => {}); }
  });
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function waitFor(ev, expr, ms) {
  const end = Date.now() + ms;
  for (;;) { const v = await ev(expr).catch(() => null); if (v || Date.now() > end) return v; await sleep(1000); }
}

// 页面自己发出去的接口请求，原样记下返回内容（抖音作品列表要签名，借页面自己的请求）
const captureHook = (pattern) => `(()=>{const RE=new RegExp(${JSON.stringify(pattern)});window.__benchCap=[];
const o=XMLHttpRequest.prototype.open,s=XMLHttpRequest.prototype.send;
XMLHttpRequest.prototype.open=function(m,u){this.__benchU=u;return o.apply(this,arguments)};
XMLHttpRequest.prototype.send=function(){if(RE.test(String(this.__benchU)))this.addEventListener('load',()=>{try{window.__benchCap.push(this.responseText||'')}catch(e){window.__benchCap.push('')}});return s.apply(this,arguments)};
const f=window.fetch;window.fetch=async function(i){const r=await f.apply(this,arguments);if(RE.test(String(i&&i.url||i)))r.clone().text().then(t=>window.__benchCap.push(t||'')).catch(()=>{});return r}})()`;

// ---------- 三个平台的作品列表 ----------
// 来源：「1.2万」这类写法的换算沿用 account-xhs.mjs 的 count()
const UNIT = { 万: 1e4, 亿: 1e8, w: 1e4, k: 1e3 };
const n = (v) => { if (v == null || v === '') return null; if (typeof v === 'number') return Number.isFinite(v) ? Math.round(v) : null;
  const m = String(v).replace(/,/g, '').trim().match(/^(\d+(?:\.\d+)?)\s*(万|亿|w|k)?\+?$/i);
  return m ? Math.round(Number(m[1]) * (UNIT[m[2]?.toLowerCase()] || 1)) : null; };
const https = (u) => (u ? String(u).replace(/^http:\/\//, 'https://') : null);

// 来源：B站风控错误码 -352 / -412，见 bilibili-API-collect 文档
const BILI_RISK = [-352, -412];
export function parseBilibiliList(body) {
  if (BILI_RISK.includes(body?.code)) throw new Error('B站暂时风控，下一轮再试');
  if (body?.code !== 0) throw new Error(`B站接口返回错误：${body?.message || body?.code}`);
  const list = body.data?.list?.vlist || [];
  return { name: list[0]?.author || null, posts: list.map(v => ({ id: v.bvid, title: v.title, cover: https(v.pic), url: `https://www.bilibili.com/video/${v.bvid}/`,
    publishedAt: v.created ? new Date(v.created * 1e3).toISOString() : null, views: n(v.play), likes: null, comments: n(v.comment), pinned: false })) };
}
// 借空间页自己发的作品列表请求（带签名和风控参数），不自己拼
async function fetchBilibili(acc) {
  return withPage('bilibili', `https://space.bilibili.com/${acc.uid}/upload/video`, async (ev) => {
    const got = await waitFor(ev, `window.__benchCap&&window.__benchCap.length?window.__benchCap:null`, PAGE_WAIT_MS);
    const bodies = (got || []).map(t => { try { return JSON.parse(t); } catch { return null; } });
    if (!bodies.length) throw new Error('B站空间页没发出作品列表请求');
    return parseBilibiliList(bodies.find(x => x?.code === 0) || bodies.find(Boolean) || { code: BILI_RISK[0] });
  }, { hook: captureHook('/x/space/wbi/arc/search') });
}

export function parseDouyinList(texts) {
  const lists = texts.map(t => { try { return JSON.parse(t); } catch { return null; } }).filter(Boolean);
  if (!lists.length) throw new Error('抖音没给作品列表：网页版要登录，点「去登录」在 z家 专用浏览器里扫码后下一轮自动恢复');
  const items = lists.flatMap(j => j.aweme_list || []);
  return { name: items[0]?.author?.nickname || null, posts: items.filter(a => a?.aweme_id).map(a => {
    const st = a.statistics || {}, v = a.video || {};
    return { id: String(a.aweme_id), title: (a.desc || a.item_title || '').trim() || String(a.aweme_id), cover: https(v.cover?.url_list?.[0] || v.origin_cover?.url_list?.[0]),
      url: `https://www.douyin.com/video/${a.aweme_id}`, publishedAt: a.create_time ? new Date(a.create_time * 1e3).toISOString() : null,
      views: n(st.play_count) || null, likes: n(st.digg_count), comments: n(st.comment_count), pinned: !!a.is_top,
      media: (v.play_addr?.url_list || []).find(u => /^https?:/.test(u)) || null, images: (a.images || []).map(i => i.url_list?.[0]).filter(Boolean) };
  }) };
}
// 来源：实测抖音主页 15 秒、B站空间页 12 秒内发出作品列表请求，留到 25 秒
const PAGE_WAIT_MS = 25000;
async function fetchDouyin(acc) {
  return withPage('douyin', acc.url, async (ev) => {
    const got = await waitFor(ev, `window.__benchCap&&window.__benchCap.length?window.__benchCap:null`, PAGE_WAIT_MS);
    return parseDouyinList((got || []).filter(Boolean));
  }, { hook: captureHook('/aweme/v1/web/aweme/post/') });
}

// 没登录时小红书不给笔记编号，用封面图编号认同一条（封面换了会当成新的一条）
const coverKey = (c) => ((c.cover?.infoList?.[0]?.url || c.cover?.urlDefault || c.cover?.url || '').match(/\/([0-9a-z]{16,})(?:!|$)/) || [])[1];
export function parseXhsState(state, profileUrl = '') {
  const notes = (state?.user?.notes || []).flat().filter(Boolean);
  const info = state?.user?.userPageData;
  return { name: info?.basicInfo?.nickname || null, posts: notes.map(x => {
    const c = x.noteCard || {}, noteId = c.noteId || x.id, key = coverKey(c), id = noteId || (key && `c:${key}`), tok = c.xsecToken || x.xsecToken;
    return { id, title: c.displayTitle || id, cover: https(c.cover?.urlDefault || c.cover?.url || c.cover?.infoList?.[0]?.url),
      url: noteId ? `https://www.xiaohongshu.com/explore/${noteId}${tok ? `?xsec_token=${encodeURIComponent(tok)}&xsec_source=pc_user` : ''}` : profileUrl,
      publishedAt: Number.isFinite(c.time) ? new Date(c.time).toISOString() : null, views: null, likes: n(c.interactInfo?.likedCount), comments: null,
      pinned: !!c.interactInfo?.sticky };
  }).filter(p => p.id) };
}
const XHS_STATE = `(()=>{const s=window.__INITIAL_STATE__;if(/\\/login/.test(location.pathname))return {login:true};if(!s||!s.user)return null;
const un=v=>v&&typeof v==='object'&&('_rawValue' in v||'_value' in v)?(v._rawValue!==undefined?v._rawValue:v._value):v;
const notes=un(s.user.notes);if(!notes||!notes.flat().length)return null;
return JSON.parse(JSON.stringify({user:{notes,userPageData:un(s.user.userPageData)}}))})()`;
// 来源：实测小红书主页 12 秒内渲染完，留到 20 秒
const XHS_WAIT_MS = 20000;
async function fetchXhs(acc) {
  return withPage('xhs', acc.url, async (ev) => {
    const st = await waitFor(ev, XHS_STATE, XHS_WAIT_MS);
    if (!st) throw new Error('小红书主页没读到作品');
    if (st.login) throw new Error('小红书要登录才给看：用 App 里「分享主页」复制的链接（带口令）重新添加，或点「去登录」扫码');
    return parseXhsState(st, acc.url);
  });
}
// 在 z家 专用浏览器里打开对应平台网页版，让人扫码登录（抖音、小红书看别人主页要登录）
export const LOGIN_URLS = { bilibili: 'https://passport.bilibili.com/login', douyin: 'https://www.douyin.com/', xhs: 'https://www.xiaohongshu.com/explore' };
export async function openLogin(platform, { force = false } = {}) {
  const drv = await import('./driver.mjs');
  await drv.openTargetLogin(browserTarget(platform), [LOGIN_URLS[platform]], { force });
}
const FETCH = { bilibili: fetchBilibili, douyin: fetchDouyin, xhs: fetchXhs };

// ---------- 一轮检查 ----------
const metricOf = (p) => p.views ?? p.likes;
const metricName = (platform) => platform === 'bilibili' ? '播放' : '点赞';
const median = (xs) => { const a = [...xs].sort((x, y) => x - y), m = Math.floor(a.length / 2); return a.length ? (a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2) : null; };
const fmt = (v) => v == null ? '–' : v >= UNIT.万 ? `${(v / UNIT.万).toFixed(1)}万` : String(v);
const accName = (acc) => acc.name || acc.uid;

export function applyFetch(acc, result, { now = Date.now(), factor = trafficAlertConfig().surge.factor } = {}) {
  const first = !acc.ok_at, since = acc.ok_at ? Date.parse(acc.ok_at) : 0, at = new Date(now).toISOString(), ts = at.slice(0, 16), msgs = [];
  const name = result.name || acc.name;
  db.prepare('UPDATE bench_accounts SET name=COALESCE(?, name), checked_at=?, ok_at=?, error=NULL WHERE id=?').run(name, at, at, acc.id);
  const label = `${PLATFORM_NAMES[acc.platform]}「${name || acc.uid}」`;
  const mid = median(result.posts.map(metricOf).filter(v => v != null));
  for (const p of result.posts) {
    const old = db.prepare('SELECT * FROM bench_posts WHERE platform=? AND post_id=?').get(acc.platform, p.id);
    if (!old) {
      db.prepare('INSERT INTO bench_posts (platform, post_id, account_id, title, cover, url, published_at, first_seen, pinned) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(acc.platform, p.id, acc.id, p.title, p.cover, p.url, p.publishedAt, at, p.pinned ? 1 : 0);
      // 第一次检查只建底，不把老作品当新作品推；之后只推这一轮新冒出来、发布时间不早于上次成功检查的
      if (!first && !p.pinned && (!p.publishedAt || Date.parse(p.publishedAt) >= since)) {
        msgs.push(`🆕 对标${label}发了新作品\n${p.title}\n发布：${p.publishedAt ? bj(Date.parse(p.publishedAt)) : '刚发现'}\n${p.url}${p.cover ? `\n封面：${p.cover}` : ''}`);
        db.prepare('UPDATE bench_posts SET notified_at=? WHERE platform=? AND post_id=?').run(at, acc.platform, p.id);
      }
    } else db.prepare('UPDATE bench_posts SET title=?, cover=COALESCE(?, cover), url=?, published_at=COALESCE(?, published_at), pinned=? WHERE platform=? AND post_id=?')
      .run(p.title, p.cover, p.url, p.publishedAt, p.pinned ? 1 : 0, acc.platform, p.id);
    const row = db.prepare('SELECT * FROM bench_posts WHERE platform=? AND post_id=?').get(acc.platform, p.id);
    if (now - Date.parse(row.published_at || row.first_seen) > TRACK_DAYS * DAY_MS) continue;
    db.prepare('INSERT OR REPLACE INTO bench_samples (platform, post_id, ts, views, likes, comments) VALUES (?,?,?,?,?,?)').run(acc.platform, p.id, ts, p.views, p.likes, p.comments);
    const v = metricOf(p);
    // 爆款：7 天内的新作品，播放/点赞到了这个号近期作品中位数的「暴涨倍数」倍（沿用流量异常提醒的暴涨倍数设置）
    if (!first && !row.hot_at && v != null && mid > 0 && v >= factor * mid) {
      msgs.push(`🔥 对标${label}这条爆了：${metricName(acc.platform)} ${fmt(v)}，是这个号近期作品中位数 ${fmt(mid)} 的 ${(v / mid).toFixed(1)} 倍\n${p.title}\n${p.url}`);
      db.prepare('UPDATE bench_posts SET hot_at=? WHERE platform=? AND post_id=?').run(at, acc.platform, p.id);
    }
  }
  return msgs;
}

let running = null;
export const benchmarkRunning = () => !!running;
// 页面上刚加的号：等手上这一轮跑完再单独查它，不用等下一轮
export async function checkSoon(ids) { if (running) await running.catch(() => {}); return checkAccounts(ids); }
export function checkAccounts(ids = null, { notify = notifyDiscordAlert, fetchers = FETCH } = {}) {
  if (running) return running;
  running = (async () => {
    const accs = db.prepare('SELECT * FROM bench_accounts ORDER BY id').all().filter(a => !ids || ids.includes(a.id));
    const out = [];
    for (const acc of accs) {
      try {
        const msgs = applyFetch(acc, await fetchers[acc.platform](acc));
        for (const m of msgs) await notify(m);
        out.push({ id: acc.id, ok: true, pushed: msgs.length });
      } catch (e) {
        db.prepare('UPDATE bench_accounts SET checked_at=?, error=? WHERE id=?').run(nowIso(), String(e.message).slice(0, 300), acc.id);
        out.push({ id: acc.id, ok: false, error: e.message });
      }
    }
    return out;
  })().finally(() => { running = null; });
  return running;
}

// ---------- 页面数据 ----------
// 来源：每个号列最近 10 条，和 B站空间页首屏条数相当
const PER_ACCOUNT = 10;
export function benchmarkView({ now = Date.now() } = {}) {
  const accounts = db.prepare('SELECT * FROM bench_accounts ORDER BY id').all();
  const posts = accounts.flatMap(a => db.prepare('SELECT * FROM bench_posts WHERE account_id=? ORDER BY COALESCE(published_at, first_seen) DESC LIMIT ?').all(a.id, PER_ACCOUNT).map(p => {
    const samples = db.prepare('SELECT ts, views, likes, comments FROM bench_samples WHERE platform=? AND post_id=? ORDER BY ts').all(p.platform, p.post_id);
    const m = (s) => s && (s.views ?? s.likes), last = samples[samples.length - 1];
    const dayAgo = [...samples].reverse().find(s => Date.parse(s.ts + 'Z') <= now - DAY_MS);
    const save = db.prepare('SELECT state, detail, drive_path, transcript, updated_at FROM bench_saves WHERE platform=? AND post_id=?').get(p.platform, p.post_id) || null;
    return { ...p, account: accName(a), metricName: metricName(p.platform), metric: m(last) ?? null,
      gain24h: dayAgo && m(last) != null && m(dayAgo) != null ? m(last) - m(dayAgo) : null, trend: samples.map(s => [s.ts, m(s)]), save };
  }));
  // 来源：检查间隔沿用 hub.mjs 守护进程的 sampleHours（默认 6 小时）
  return { accounts, posts, running: benchmarkRunning(), platforms: PLATFORM_NAMES, everyHours: config.sampleHours || 6 };
}

// ---------- 一键下载进云盘 + 文字稿 ----------
const run = (cmd, args) => new Promise((ok, no) => execFile(cmd, args, { maxBuffer: 1 << 26 }, (e, out, err) => e ? no(new Error(String(err || e.message).trim().split('\n').slice(-1)[0])) : ok(String(out))));
const dataDir = () => path.join(path.dirname(path.resolve(process.env.MAITIAN_DB || new URL('../data/hub.db', import.meta.url).pathname)), 'benchmark');
// 来源：云盘目录名留 40 字，和素材库现有目录名长度相当
const NAME_MAX = 40;
const safeName = (s) => String(s || '').replace(/[\\/:*?"<>|\n\r#]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, NAME_MAX) || '未命名';

async function mediaOf(post, acc) {
  if (post.platform === 'bilibili') {
    return withPage('bilibili', post.url, async (ev) => {
      await waitFor(ev, `document.readyState==='complete'&&location.host==='www.bilibili.com'`, PAGE_WAIT_MS);
      // 来源：qn=64 是 720P、fnval=1 要带声音的单个 mp4，见 bilibili-API-collect 文档
      const r = await ev(`(async()=>{const v=await fetch('https://api.bilibili.com/x/web-interface/view?bvid=${post.post_id}',{credentials:'include'}).then(r=>r.json());
        const cid=v.data&&v.data.cid;if(!cid)return {error:'没拿到视频信息'};
        const p=await fetch('https://api.bilibili.com/x/player/playurl?bvid=${post.post_id}&cid='+cid+'&qn=64&fnval=1&platform=html5&high_quality=1',{credentials:'include'}).then(r=>r.json());
        const u=p.data&&p.data.durl&&p.data.durl[0]&&p.data.durl[0].url;return u?{video:u,desc:v.data.desc||''}:{error:'没拿到视频地址'}})()`);
      if (r?.error) throw new Error('B站' + r.error);
      return { video: r.video, desc: r.desc, headers: { referer: 'https://www.bilibili.com/' } };
    });
  }
  if (post.platform === 'douyin') {
    const res = await fetchDouyin(acc), p = res.posts.find(x => x.id === post.post_id);
    if (!p) throw new Error('抖音主页上没找到这条（可能已删或不在最近一页）');
    if (!p.media && !p.images.length) throw new Error('抖音没给这条的视频地址');
    return { video: p.images.length ? null : p.media, images: p.images, desc: p.title, headers: { referer: 'https://www.douyin.com/' } };
  }
  if (post.post_id.startsWith('c:')) throw new Error('小红书网页版没登录，拿不到这条的作品地址：点「去登录」扫码后，等下一轮检查再点下载');
  return withPage('xhs', post.url, async (ev) => {
    const r = await waitFor(ev, `(()=>{const s=window.__INITIAL_STATE__;if(/\\/login|\\/404/.test(location.pathname))return {error:'要登录或链接口令过期'};
      const un=v=>v&&typeof v==='object'&&('_rawValue' in v||'_value' in v)?(v._rawValue!==undefined?v._rawValue:v._value):v;
      const m=s&&un(s.note&&s.note.noteDetailMap);const d=m&&m[${JSON.stringify(post.post_id)}];const note=d&&d.note;if(!note||!note.noteId)return null;
      const st=note.video&&note.video.media&&note.video.media.stream||{};const vs=[...(st.h264||[]),...(st.h265||[])];
      return {video:vs[0]&&(vs[0].masterUrl||(vs[0].backupUrls||[])[0])||null,images:note.video?[]:(note.imageList||[]).map(i=>i.urlDefault||i.url).filter(Boolean),desc:(note.title||'')+'\\n'+(note.desc||'')}})()`, XHS_WAIT_MS);
    if (!r) throw new Error('小红书笔记页没读到');
    if (r.error) throw new Error('小红书' + r.error);
    return { video: https(r.video), images: r.images.map(https), desc: r.desc, headers: { referer: 'https://www.xiaohongshu.com/' } };
  });
}
// 来源：长视频下载留 10 分钟
const DOWNLOAD_TIMEOUT_MS = 600000;
async function download(url, file, headers) {
  const r = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36', ...headers }, signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!r.ok) throw new Error(`下载失败 HTTP ${r.status}`);
  fs.writeFileSync(file, Buffer.from(await r.arrayBuffer()));
}
// 来源：长视频识别留 30 分钟，沿用 bothouse 定时任务默认 30 分钟
const ASR_TIMEOUT_MS = 1800000;
async function transcribe(video, dir) {
  const audio = path.join(dir, 'audio.mp3');
  // 来源：16k 单声道沿用 watchvid.py 送识别的格式
  await run('ffmpeg', ['-y', '-loglevel', 'error', '-i', video, '-vn', '-ac', '1', '-ar', '16000', audio]);
  const form = new FormData();
  form.append('file', new Blob([fs.readFileSync(audio)], { type: 'audio/mpeg' }), 'audio.mp3');
  form.append('model', 'whisper-1'); form.append('response_format', 'json'); form.append('language', 'zh');
  try {
    const r = await fetch(config.benchmark?.asrUrl || DEFAULT_ASR_URL, { method: 'POST', body: form, signal: AbortSignal.timeout(ASR_TIMEOUT_MS) });
    if (!r.ok) throw new Error(`转文字失败 HTTP ${r.status}`);
    return String((await r.json()).text || '').trim();
  } finally { fs.rmSync(audio, { force: true }); }
}

const saving = new Map();
function setSave(post, state, detail, extra = {}) {
  db.prepare(`INSERT INTO bench_saves (platform, post_id, state, detail, drive_path, transcript, updated_at) VALUES (?,?,?,?,?,?,?)
    ON CONFLICT(platform, post_id) DO UPDATE SET state=excluded.state, detail=excluded.detail, drive_path=COALESCE(excluded.drive_path, bench_saves.drive_path), transcript=COALESCE(excluded.transcript, bench_saves.transcript), updated_at=excluded.updated_at`)
    .run(post.platform, post.post_id, state, detail, extra.drivePath ?? null, extra.transcript ?? null, nowIso());
}
export function startSave(platform, postId, deps = {}) {
  const post = db.prepare('SELECT * FROM bench_posts WHERE platform=? AND post_id=?').get(platform, postId);
  if (!post) throw new Error('没有这条作品');
  const key = `${platform}:${postId}`;
  if (saving.has(key)) return saving.get(key);
  const acc = db.prepare('SELECT * FROM bench_accounts WHERE id=?').get(post.account_id) || { platform, uid: '', name: '' };
  setSave(post, 'running', '正在取视频地址');
  const job = saveOne(post, acc, deps).catch(e => { setSave(post, 'failed', e.message); return { ok: false, error: e.message }; }).finally(() => saving.delete(key));
  saving.set(key, job);
  return job;
}
async function saveOne(post, acc, { media = mediaOf, fetchFile = download, asr = transcribe, upload = (dir, dest) => run(RCLONE, ['copy', dir, dest]) } = {}) {
  const dir = path.join(dataDir(), `${post.platform}-${post.post_id}`);
  fs.mkdirSync(dir, { recursive: true });
  const m = await media(post, acc);
  setSave(post, 'running', '正在下载');
  const files = [];
  if (m.video) { const f = path.join(dir, 'video.mp4'); await fetchFile(m.video, f, m.headers); files.push(f); }
  for (const [i, u] of (m.images || []).entries()) { const f = path.join(dir, `图${i + 1}.jpg`); await fetchFile(u, f, m.headers); files.push(f); }
  if (!files.length) throw new Error('这条没有能下载的视频或图片');
  let text = '';
  if (m.video) { setSave(post, 'running', '正在转文字稿'); text = await asr(files[0], dir); }
  const head = [`标题：${post.title}`, `账号：${PLATFORM_NAMES[post.platform]} ${accName(acc)}`, `发布：${post.published_at ? bj(Date.parse(post.published_at)) : '未知'}`, `链接：${post.url}`];
  const transcript = [...head, '', '【简介】', (m.desc || '').trim() || '（无）', '', '【口播文字稿】', text || (m.video ? '（没识别出说话）' : '（图文作品，没有口播）')].join('\n');
  const tf = path.join(dir, '文字稿.txt');
  fs.writeFileSync(tf, transcript + '\n');
  files.push(tf);
  const day = bj(post.published_at ? Date.parse(post.published_at) : Date.now()).slice(0, 10);
  const dest = `${DRIVE_ROOT}/${PLATFORM_NAMES[post.platform]}-${safeName(accName(acc))}/${day} ${safeName(post.title)}`;
  setSave(post, 'running', '正在传云盘');
  await upload(dir, dest);
  for (const f of files) fs.rmSync(f, { force: true });
  fs.rmdirSync(dir);
  setSave(post, 'done', `已存云盘${m.video ? '，文字稿已转好' : ''}`, { drivePath: dest.replace(/^gdrive:/, ''), transcript });
  return { ok: true, drivePath: dest, transcript };
}
