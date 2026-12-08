#!/usr/bin/env node
// 发布中控：分批发布、状态落盘、防重、飞书通知、自动取链接
//   hub login [--only a,b]                      在 CCBagB 里打开平台登录页，供你登录（网页「系统 → 平台」按平台打开）
//   hub doctor [--only a,b] [--quiet]           检查平台登录态和上传页结构（不上传、不填写），结果给网页用
//   hub run <工程目录> [--only a,b] [--force]   发起（或续跑）一期
//   hub status [id] [--logs]                    看状态
//   hub sync <id> [--only a,b]                  取链接、更新状态，写回发布记录
//   hub mark <id> <平台> <状态> [备注] [--url 链接]   人工改状态
//   hub submit <id> <instagram|threads|youtube|x>      中控卡住时，把已填好的发帖页单独提交一次（先查重）
//   hub adopt <工程目录>                         登记一期已发过的（不上传）
//   hub remake-create <视频链接> [--title ...] [--channel ...] [--session ...] [--topic ...] [--group ...] [--no-run]   在频道里发起复刻任务（默认自动带 CC_SESSION_KEY 匹配目标分组）
//   hub metrics [id]                            采集流量并发日报
//   hub metrics-login <bilibili[@账号]>         打开指定 B站账号的流量浏览器
//   hub preflight <工程目录|期id> [--fix]       发布前成片体检；--fix 一键转合规版并改 publish.json
//   hub daemon                                  常驻：到点自动取链接、提醒还没点发布的平台
import fs from 'node:fs'; import path from 'node:path'; import os from 'node:os'; import crypto from 'node:crypto'; import { execFileSync, spawn } from 'node:child_process';
import { db, NAMES, LOCKED, STATE_CN, upsertEpisode, getTask, getTasks, setTask, log, episodes, getEpisode, recentLogs, getMeta, setMeta, saveMetric, prevMetric, saveSnapshot } from './db.mjs';
import { collectors } from './metrics.mjs';
import { boardSync, syncSalesIfDue } from './board.mjs';
const board = (o) => boardSync(o).then((r) => { if (r) console.log('看板已同步：' + JSON.stringify(r)); return r; }).catch((e) => { console.error('看板同步出错：' + e.message); });
import { config, notify } from './feishu.mjs';
import { evaluateTrafficAlerts } from './traffic-alerts.mjs';
import { notifyAsMuse } from './muse-review.mjs';
import { trendRadarTick, collectTrends, pushDigest, buildDigest } from './trends.mjs';
import { collectFollowers } from './followers.mjs';
import { runDailyTrafficAi, scheduledTrafficAi } from './traffic-ai.mjs';
import { runScheduledTrafficCycle, trafficScheduleView } from './traffic-schedule.mjs';
import * as drv from './driver.mjs';
import { ccbagAccountOf } from './chrome-shim.mjs';
import { activeAccount } from './ccbag.mjs';
const shimAccount = (t) => ccbagAccountOf(t) || activeAccount();
import { SITE } from './site.mjs';
import { learnOn, learnUrl, GROUP_URL } from './learn.mjs';
import { validateProject } from './validate.mjs';
import { checkProject, fixProject, preflightText } from './preflight.mjs';
import { STORE_URL, pluginInfo } from './plugin.mjs';
import { probePlatformLogin, probeXhsLogin } from './login-status.mjs';
import { xExisting, xSubmit, ytRows, ytSubmit, zszCourses, douyinTopics, igExisting, igSubmit, threadsExisting, threadsSubmit } from './checks.mjs';
import {
  douyinTargets, resolveDouyinTarget, targetDisplayName, isDouyinTarget,
  computeVideoFingerprint, checkDuplicateVideo, recordVideoFingerprint,
  acquireDouyinLock, releaseDouyinLock, checkDouyinCooldown, recordDouyinRun,
  verifyDouyinAccountIdentity, readDouyinPageIdentity, serializeDouyinBatches,
} from './douyin-accounts.mjs';
import { xhsTargets, isXhsTarget, XHS_REDNOTE_ORIGIN, getXhsSiteOrigin, xhsUrlsForOrigin } from './xhs-accounts.mjs';
import { getTarget, getTargets } from './targets.mjs';
import { activeGroups, resolveGroup, groupTargetIds, applyGroupToPlatforms } from './groups.mjs';
import { backfillDouyinNickname } from './config-admin.mjs';
import { runDouyinCli, runGroupCli } from './cli-accounts.mjs';
// 出错时附一次交流群和教程入口；每天最多一次，不刷屏（config.learnLinks = false 关掉）
function helpTip() {
  if (!learnOn(config)) return '';
  const day = new Date().toLocaleDateString('sv-SE');
  if (getMeta('learnTipDay') === day) return '';
  setMeta('learnTipDay', day);
  return `\n\n💡 平台改版或卡住了：交流群和踩坑手册 ${GROUP_URL} ；完整教程 ${learnUrl('maitian-error')}`;
}

const args = process.argv.slice(2), cmd = args[0];
const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
const ZSZ_LEAD = 30;   // 知识站建课提前量（分钟）：上传 + 转码约 10 分钟
const strip = (s) => String(s || '').replace(/ *\d+%/, '');
const mapState = (s) => s === '待你发布' || s === '已填写' ? 'filled' : s === '异常' || s === '上传超时' ? 'failed' : s === '未登录' ? 'not_logged_in' : s === '已停止' ? 'stopped' : s === '跳过' ? 'skipped' : 'running';
const loadProject = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'publish.json'), 'utf8'));
// 平台回传的发布时间：数字是毫秒/秒时间戳，字符串是「2026-11-19 09:00」或「2026年11月19日 09:00」
function bjTime(v) {
  if (v === null || v === undefined || v === '') return '';
  const s0 = String(v);
  if (/^(\d{10}|\d{13})$/.test(s0)) {
    const ms = s0.length === 13 ? Number(s0) : Number(s0) * 1000;
    return new Date(ms + 8 * 3600e3).toISOString().slice(0, 19).replace('T', ' ');
  }
  if (/T/.test(s0) && /(?:Z|[+-]\d{2}:?\d{2})$/i.test(s0)) {
    const ms = Date.parse(s0);
    return Number.isFinite(ms) ? new Date(ms + 8 * 3600e3).toISOString().slice(0, 19).replace('T', ' ') : '';
  }
  const m = s0.match(/(\d{4})\D+(\d{1,2})\D+(\d{1,2})\D+(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (!m) return '';
  const p2 = (x) => String(x).padStart(2, '0');
  return `${m[1]}-${p2(m[2])}-${p2(m[3])} ${p2(m[4])}:${m[5]}:${m[6] || '00'}`;
}
// 每家平台各自记一份真实发布时间，取链接时顺手写回工程与快照
const projectOf = (ep, pj) => ({ dir: path.relative(config.rootPath, ep.dir), data: pj });
// 停用的平台：config.disabled（系统页里开关）。从登录、体检、保活、发布、采粉丝里都去掉
// 每次现读 config.disabled：网页「系统 → 平台」改的是同一个 config 对象，守护进程不用重启就生效
export const DISABLED = { has: (id) => (config.disabled || []).includes(id) || (config.disabled || []).includes(String(id).split('@')[0]) };
const baseOf = (id) => String(id).split('@')[0];
const nameOf = (id) => targetDisplayName(id, config) || NAMES[id] || id;
const ALL_IDS = ['bilibili', 'xhs', 'douyin', 'channels', 'youtube', 'x', 'instagram', 'threads', ...(config.batches?.flat().includes('wechat') ? ['wechat'] : []), 'zsz'];
// 每次都重算：知识站可能在系统页停用（SITE 热更新），停用的平台由 config.disabled 决定
const canPublish = id => id !== 'zsz' || !SITE?.salesOnly;
const ALL = () => ALL_IDS.filter(id => (id !== 'zsz' || SITE) && !DISABLED.has(id) && canPublish(id));   // 没配自有站点就不管 zsz；停用的不管
const ALL_TARGETS = () => {
  const active = getTargets(config).map(t => t.id);
  const baseSet = new Set(ALL());
  return active.filter(id => baseSet.has(baseOf(id)));
};
const isIsolatedTarget = (id) => {
  if (!String(id).includes('@')) return false;
  try {
    const t = getTarget(config, id);
    return t.chromePort !== (config.chromePort || 9333);
  } catch { return true; }
};
const hasCcbagAccount = (id) => {
  try { return !!ccbagAccountOf(getTarget(config, id)); } catch { return false; }
};
const LOGIN_PAGES = { wechat: 'https://mp.weixin.qq.com/', bilibili: 'https://member.bilibili.com/platform/upload/video/frame', xhs: 'https://creator.xiaohongshu.com/publish/publish?source=official&target=video', douyin: 'https://creator.douyin.com/creator-micro/content/upload', channels: 'https://channels.weixin.qq.com/platform/post/create', youtube: 'https://studio.youtube.com/', x: 'https://x.com/home', instagram: 'https://www.instagram.com/', threads: 'https://www.threads.com/', get zsz() { return SITE ? SITE.admin : ''; } };
const loginPageFor = (id) => isXhsTarget(id) ? xhsUrlsForOrigin(getXhsSiteOrigin(id, getMeta)).login : LOGIN_PAGES[baseOf(id)];

// 上传批次：config.batches 里没写到的平台（比如新接入的 Threads）排在最后单独一批，避免被漏掉
const BATCHES = () => { const b = config.batches || []; const rest = ALL_IDS.filter(id => !b.flat().includes(id)); return rest.length ? [...b, rest] : b; };

function table(eid) {
  return getTasks(eid).map(t => `${nameOf(t.platform)}：${STATE_CN[t.state] || t.state}${t.detail ? `（${t.detail.slice(0, 80)}）` : ''}${t.url ? ` ${t.url}` : ''}`).join('\n');
}

function projectForSingleTarget(ep, pj, targetId) {
  const entry = pj.platforms[targetId];
  return { dir: path.relative(config.rootPath, ep.dir), data: { ...pj, platforms: { [baseOf(targetId)]: entry } } };
}

async function executeSingleTargetBatch(ep, pj, targetId, target, { identity = null } = {}) {
  const base = baseOf(targetId);
  log(ep.id, targetId, 'start-batch', `${drv.mode} (${target.chromeProfile})`);
  const last = {};
  const onState = (s) => {
    const mappedId = s.id === base ? targetId : s.id;
    const state = mapState(s.status), tail = (s.logs || []).filter(l => l.kind === 'err').slice(-1)[0];
    const detail = state === 'running' ? strip(s.status) : (state === 'filled' ? '' : (tail ? tail.msg : s.status));
    last[mappedId] = { state, tabId: s.tabId, logs: s.logs || [] };
    if (setTask(ep.id, mappedId, state, detail, { tabId: s.tabId })) {
      log(ep.id, mappedId, 'state', `${s.status} ${detail}`);
      if (state === 'failed' || state === 'not_logged_in') notify(`❌ ${ep.name}\n${nameOf(mappedId)}：${STATE_CN[state]}，${detail}${helpTip()}`);
    }
  };
  await drv.runBatch(projectForSingleTarget(ep, pj, targetId), [base], onState, () => notify(`⚠️ ${ep.name}\n${nameOf(targetId)} 浏览器 2 分钟没响应，请看一眼`));
  if (last[targetId]) {
    await after(ep, pj, targetId, last[targetId], identity);
    const t = getTask(ep.id, targetId);
    if (t && ['awaiting_user', 'scheduled', 'published'].includes(t.state)) {
      await notify(`${t.state === 'awaiting_user' ? '👉' : '✅'} ${ep.name}\n${nameOf(targetId)}：${STATE_CN[t.state]}${t.detail ? `，${t.detail}` : ''}${t.url ? `\n${t.url}` : ''}`);
    }
  }
  return last;
}

async function runIsolatedNonDouyinTarget(ep, pj, targetId) {
  const target = getTarget(config, targetId);
  return drv.withTargetBrowser(target, () => executeSingleTargetBatch(ep, pj, targetId, target));
}

async function runBatch(ep, pj, batch) {
  log(ep.id, batch.join(','), 'start-batch', drv.mode);
  const last = {};
  const onState = (s) => {
    const state = mapState(s.status), tail = (s.logs || []).filter(l => l.kind === 'err').slice(-1)[0];
    const detail = state === 'running' ? strip(s.status) : (state === 'filled' ? '' : (tail ? tail.msg : s.status));
    last[s.id] = { state, tabId: s.tabId, logs: s.logs || [] };
    if (setTask(ep.id, s.id, state, detail, { tabId: s.tabId })) {
      log(ep.id, s.id, 'state', `${s.status} ${detail}`);
      if (state === 'failed' || state === 'not_logged_in') notify(`❌ ${ep.name}\n${nameOf(s.id)}：${STATE_CN[state]}，${detail}${helpTip()}`);
    }
  };
  await drv.runBatch(projectOf(ep, pj), batch, onState, () => notify(`⚠️ ${ep.name}\n浏览器 2 分钟没响应，可能有弹窗卡住了，请看一眼`));
  return last;
}

// 单个抖音账号隔离执行：串行锁 → 冷却检查 → 跨号同片指纹防重 → 切入该号隔离浏览器 → 强制核对页面昵称 → 填写并停在待人工点发布
async function runDouyinTarget(ep, pj, targetId, { allowDuplicate = false, noCooldown = false } = {}) {
  const target = resolveDouyinTarget(config, targetId);
  const entry = pj.platforms[targetId];
  const videoRel = entry?.video || pj.video;
  const videoAbs = videoRel ? path.join(ep.dir, videoRel) : '';
  let fingerprint = '';
  if (videoAbs && fs.existsSync(videoAbs)) {
    fingerprint = computeVideoFingerprint(videoAbs);
    if (!allowDuplicate) {
      const dup = checkDuplicateVideo(db, fingerprint, target.id);
      if (dup) {
        const msg = `同一视频已用于 ${nameOf(dup.target_id)}（工程 ${dup.episode_id}），禁止不同抖音号发同片（确需覆写加 --allow-duplicate-video）`;
        setTask(ep.id, targetId, 'failed', msg);
        log(ep.id, targetId, 'guard-duplicate', msg);
        await notify(`⚠️ ${ep.name}\n${nameOf(targetId)}：${msg}`);
        return null;
      }
    }
  }
  if (!noCooldown) {
    const cd = checkDouyinCooldown(db, target.id, config.douyinMinGapMinutes || 0);
    if (!cd.ok) {
      const mins = Math.ceil(cd.waitMs / 60000);
      const msg = `距上一个抖音号（${nameOf(cd.lastTarget)}）发布不足 ${config.douyinMinGapMinutes} 分钟，还需等约 ${mins} 分钟（加 --no-cooldown 可跳过）`;
      setTask(ep.id, targetId, 'failed', msg);
      log(ep.id, targetId, 'guard-cooldown', msg);
      await notify(`⏳ ${ep.name}\n${nameOf(targetId)}：${msg}`);
      return null;
    }
  }
  const lockOwner = acquireDouyinLock(db, target.id);
  try {
    return await drv.withTargetBrowser(target, async () => {
      let identity;
      try {
        identity = await verifyDouyinAccountIdentity(db, target, () => readDouyinPageIdentity(drv));
        log(ep.id, targetId, 'verify-identity', `已核对页面账号：${identity.nickname || identity.uid || target.name}`);
      } catch (e) {
        const notLogin = /未登录|扫码|过期/.test(e.message);
        setTask(ep.id, targetId, notLogin ? 'not_logged_in' : 'failed', e.message);
        log(ep.id, targetId, 'verify-identity-fail', e.message);
        await notify(`${notLogin ? '🔑' : '❌'} ${ep.name}\n${nameOf(targetId)}：${e.message}`);
        return null;
      }
      const last = await executeSingleTargetBatch(ep, pj, targetId, target, { identity });
      if (last[targetId] && fingerprint && ['filled', 'awaiting_user', 'scheduled', 'published'].includes(getTask(ep.id, targetId)?.state)) {
        recordVideoFingerprint(db, fingerprint, target.id, ep.id, videoRel);
        recordDouyinRun(db, target.id);
      }
      return last;
    });
  } finally {
    releaseDouyinLock(db, lockOwner);
  }
}

// 批次跑完后：自动平台回读核对并提交，手动平台交给你自己点
async function after(ep, pj, id, res, douyinIdentity = null) {
  if (!canPublish(id)) return;
  const base = baseOf(id);
  const p = pj.platforms[id];
  if (res.state !== 'filled') return;
  // 存档：提交前把填好的页面截一张图
  try { if (base !== 'zsz') { const dir = path.join(ep.dir, '发布档案'); fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, `${id}.jpg`), await drv.screenshot(res.tabId)); } } catch (e) { log(ep.id, id, 'screenshot-error', e.message); }
  try {
    if (base === 'douyin') {
      const nickTag = douyinIdentity?.nickname ? `（已核对页面昵称「${douyinIdentity.nickname}」）` : '';
      const got = await douyinTopics(res.tabId).catch(() => []);
      if (got.length !== (p.topics || []).length) { setTask(ep.id, id, 'awaiting_user', `话题只识别了 ${got.length}/${(p.topics || []).length} 个，发之前请补${nickTag}`); return; }
      setTask(ep.id, id, 'awaiting_user', (pj.schedule ? '已设定时，核对后点「定时发布」' : '核对后点发布') + nickTag);
      return;
    }
    if ((config.manual || []).includes(base)) { setTask(ep.id, id, 'awaiting_user', pj.schedule ? '已设定时，核对后点「定时发布」' : '核对后点发布'); return; }
    if (base === 'zsz') {
      const cs = await zszCourses(p.title);
      if (cs.length === 1) setTask(ep.id, id, cs[0].vis === 'published' ? 'published' : 'scheduled', cs[0].vis === 'published' ? '已上线' : '转码中，完成后自动上线', { url: SITE.courseUrl(cs[0]) });
      else { setTask(ep.id, id, 'failed', `后台同名课程有 ${cs.length} 节`); await notify(`❌ ${ep.name}\n知识站：同名课程 ${cs.length} 节，请检查`); }
      return;
    }
    const r = base === 'x' ? await xSubmit(res.tabId, p.text, pj.schedule) : base === 'instagram' ? await igSubmit(res.tabId, p.caption, pj.schedule) : base === 'threads' ? await threadsSubmit(res.tabId, p.text, pj.schedule) : await ytSubmit(res.tabId, p.title, pj.schedule);
    log(ep.id, id, 'submit', JSON.stringify(r));
    if (r.ok) setTask(ep.id, id, r.state, r.detail || '', { url: r.url });
    else { setTask(ep.id, id, 'awaiting_user', r.reason); await notify(`⚠️ ${ep.name}\n${nameOf(id)} 没能自动提交：${r.reason}`); }
  } catch (e) { setTask(ep.id, id, 'awaiting_user', `自动步骤出错：${e.message}`); await notify(`⚠️ ${ep.name}\n${nameOf(id)} 自动步骤出错：${e.message}`); }
}

// hub submit <id> <平台>：中控卡住时，把专用 Chrome 里已经填好的发帖页单独提交一次（只限 X / YouTube / Instagram / Threads）
// 先查重，页面必须恰好一个，然后走和自动流程一样的 after()：存档截图 → 核对 → 点一次 → 记状态
const SUBMIT_PAGES = {
  instagram: [/instagram\.com/, `!!document.querySelector('[role=dialog] [contenteditable=true]')`],
  threads: [/threads\.(com|net)/, `!![...document.querySelectorAll('div[role=dialog]')].find(d=>d.querySelector('[contenteditable=true]')&&d.querySelector('video'))`],
  youtube: [/studio\.youtube\.com/, `!!document.querySelector('ytcp-uploads-dialog')`],
  x: [/(x|twitter)\.com/, `!!document.querySelector('[data-testid=tweetTextarea_0]')`],
};
const refuse = (m) => Object.assign(new Error(m), { quiet: true });   // 拒绝提交是正常保护，不发飞书
async function submitOne() {
  const ep = getEpisode(args[1]), id = args[2];
  if (!ep) throw refuse('没有这一期，先 hub status 看 id');
  if (!SUBMIT_PAGES[id]) throw refuse(`hub submit 只支持 ${Object.keys(SUBMIT_PAGES).join(' / ')}；国内平台由你自己点发布`);
  const pj = loadProject(ep.dir), p = pj.platforms[id];
  if (!p || p.skip) throw refuse(`publish.json 里没有 ${id}，或已设 skip`);
  const t = getTask(ep.id, id);
  if (t && ['scheduled', 'published'].includes(t.state)) throw refuse(`${NAMES[id]} 已经是「${STATE_CN[t.state]}」，不再提交`);
  await drv.ensure();
  if (id === 'instagram' && await igExisting(p.caption, pj.schedule).catch(() => null)) throw refuse('Instagram 上已经有这一期（定时内容或主页），不再提交');
  if (id === 'x' && await xExisting(p.text).catch(() => null)) throw refuse('X 上已经有这条，不再提交');
  if (id === 'threads' && await threadsExisting(p.text).catch(() => null)) throw refuse('Threads 主页上已经有这条，不再提交');
  if (id === 'youtube') { const rows = await ytRows(p.title).catch(() => null); if (rows && (rows.length > 1 || rows.some(r => !/草稿|待处理|上传|处理中/.test(r)))) throw refuse(`YouTube Studio 里已有：${rows.join('；')}，不再提交`); }
  const [re, ready] = SUBMIT_PAGES[id], cands = [];
  for (const tab of await drv.adoptTabs(re)) if (await drv.evaluate(tab, ready).catch(() => false)) cands.push(tab);
  if (cands.length !== 1) throw refuse(`专用 Chrome 里填好的 ${NAMES[id]} 发帖页有 ${cands.length} 个，要恰好 1 个才提交`);
  log(ep.id, id, 'manual-submit', `tab ${cands[0]}`);
  await after(ep, pj, id, { state: 'filled', tabId: cands[0] });
  const now = getTask(ep.id, id);
  console.log(`${NAMES[id]}：${STATE_CN[now.state] || now.state}${now.detail ? `（${now.detail}）` : ''}`);
  if (['scheduled', 'published'].includes(now.state)) await notify(`✅ ${ep.name}\n${NAMES[id]}（hub submit）：${STATE_CN[now.state]}${now.detail ? `，${now.detail}` : ''}`);
  await board({ site: false }).catch(() => {});
}

async function run() {
  const dir = path.resolve(args[1] || '');
  if (!fs.existsSync(path.join(dir, 'publish.json'))) throw new Error(`${dir} 里没有 publish.json`);
  const selected = opt('--only');
  let only = selected ? selected.split(',') : null;
  const douyinOpt = opt('--douyin');
  const groupOpt = opt('--group');
  const allowDuplicate = args.includes('--allow-duplicate-video');
  const noCooldown = args.includes('--no-cooldown');
  // 只读销售站不是发布目标，不需要调用发布助手校验。
  if (only?.every(id => !canPublish(id))) { console.log('没有要跑的平台。'); return; }
  const v = await validateProject(dir);
  if (!v.ok) throw new Error(`校验没通过：\n${v.text.slice(-800)}`);
  const pj = loadProject(dir);
  const effectiveGroup = groupOpt || pj.group;
  if (effectiveGroup) {
    const gTargets = groupTargetIds(config, effectiveGroup);
    if (!gTargets.length) throw new Error(`分组「${resolveGroup(config, effectiveGroup).name}」没有开启的平台`);
    pj.platforms = applyGroupToPlatforms(config, pj.platforms, effectiveGroup);
    if (groupOpt && !only) only = gTargets;
  }
  // 支持用 --douyin <账号id/名称> 或 publish.json 的 douyinAccount 把标准 douyin 键定向到指定抖音号
  const requestedDouyin = douyinOpt || pj.douyinAccount || pj.platforms?.douyin?.account;
  if (requestedDouyin && pj.platforms?.douyin && !pj.platforms.douyin.skip) {
    const resolved = resolveDouyinTarget(config, requestedDouyin);
    if (resolved.id !== 'douyin') {
      pj.platforms[resolved.id] = { ...pj.platforms.douyin };
      delete pj.platforms.douyin;
    }
  }
  const ep = { id: pj.id, episode: pj.episode, name: pj.name, dir, schedule: pj.schedule || null };
  upsertEpisode(ep); saveSnapshot(ep.id, pj, true);
  const force = args.includes('--force');
  const matchesOnly = (id) => !only || only.includes(id) || only.includes(baseOf(id));
  let todo = Object.keys(pj.platforms).filter(id => canPublish(id) && !pj.platforms[id].skip && matchesOnly(id));
  // 停用的平台：直接标跳过，不参与这一轮
  const off = todo.filter(id => DISABLED.has(id));
  for (const id of off) setTask(ep.id, id, 'skipped', '已在系统里停用');
  if (off.length) { todo = todo.filter(id => !DISABLED.has(id)); console.log(`已停用、跳过：${off.map(nameOf).join('、')}`); }
  // 知识站已停用（系统页开关）：不进这一轮
  if (!SITE && todo.includes('zsz')) { setTask(ep.id, 'zsz', 'skipped', '已在系统里停用'); todo = todo.filter(i => i !== 'zsz'); console.log('知识站已停用，跳过'); }
  // X 长文模式（长文 + 视频帖引用长文）：不走插件填写，定时前 25 分钟由守护进程调长文脚本
  if (todo.includes('x') && pj.platforms.x.mode === 'article+quote') {
    if (!articleOn()) throw new Error('这期 X 是长文模式，只在作者自己的本地插件环境里可用；把 publish.json 里 X 的 mode 去掉，按普通视频帖发');
    todo = todo.filter(i => i !== 'x');
    if (!LOCKED.includes((getTask(ep.id, 'x') || {}).state)) setTask(ep.id, 'x', 'scheduled', '长文模式：定时前 25 分钟由麦田启动长文脚本（长文 + 视频帖引用长文）');
  }

  // 防重 1：库里已经到位的不再跑
  const locked = todo.filter(id => LOCKED.includes((getTask(ep.id, id) || {}).state));
  if (locked.length && !force) { console.log(`已到位、跳过：${locked.map(nameOf).join('、')}（确实要重跑加 --force）`); todo = todo.filter(i => !locked.includes(i)); }
  if (!todo.length) { console.log('没有要跑的平台。\n' + table(ep.id)); return; }

  const nonDouyinTodo = todo.filter(id => !isDouyinTarget(id));
  const defaultBrowserTodo = nonDouyinTodo.filter(id => !isIsolatedTarget(id));
  const douyinTodo = todo.filter(id => isDouyinTarget(id));
  if (defaultBrowserTodo.length) {
    await drv.ensure();
    if (await drv.busy()) throw new Error('插件里还有一轮在跑，等它结束或先停掉');
  }

  // 防重 2：平台上已经有了的不再跑
  if (todo.includes('x')) { const e = await xExisting(pj.platforms.x.text).catch(() => null); if (e) { setTask(ep.id, 'x', e.state, e.detail, { url: e.url }); todo = todo.filter(i => i !== 'x'); console.log('X 上已经有这条，跳过'); } }
  if (todo.includes('youtube')) { const rows = await ytRows(pj.platforms.youtube.title).catch(() => null); if (rows && rows.length) {
    todo = todo.filter(i => i !== 'youtube');
    const url = (rows[0].match(/https:\S+/) || [])[0];
    if (rows.length === 1 && /已安排|定时|首播|公开/.test(rows[0]) && !/草稿|待处理/.test(rows[0])) setTask(ep.id, 'youtube', /已安排|定时|首播/.test(rows[0]) ? 'scheduled' : 'published', rows[0].replace(/ https:\S+/, ''), { url });
    else { setTask(ep.id, 'youtube', 'awaiting_user', `Studio 里已有 ${rows.length} 条同标题视频：${rows.join('；')}`); await notify(`⚠️ ${ep.name}\nYouTube Studio 里已有同标题视频（${rows.join('；')}），没有再上传，请先处理`); }
  } }
  if (todo.includes('instagram')) { const e = await igExisting(pj.platforms.instagram.caption, pj.schedule).catch(() => null); if (e) { setTask(ep.id, 'instagram', e.count > 1 ? 'awaiting_user' : e.state, e.detail, { url: e.url }); todo = todo.filter(i => i !== 'instagram'); console.log('Instagram 上已经有这一期，跳过'); if (e.count > 1) await notify(`⚠️ ${ep.name}\nInstagram ${e.detail}，请去定时内容里删掉多余的`); } }
  if (todo.includes('threads')) { const e = await threadsExisting(pj.platforms.threads.text).catch(() => null); if (e) { setTask(ep.id, 'threads', e.state, e.detail, { url: e.url }); todo = todo.filter(i => i !== 'threads'); console.log('Threads 上已经有这条，跳过'); } }
  if (todo.includes('zsz')) { const cs = await zszCourses(pj.platforms.zsz.title).catch(() => []); if (cs.length) { setTask(ep.id, 'zsz', cs[0].vis === 'published' ? 'published' : 'scheduled', '后台已有同名课程', { url: SITE.courseUrl(cs[0]) }); todo = todo.filter(i => i !== 'zsz'); } }
  // 知识站没有定时：建课转码完就直接上线、发 VIP 群通知。定时发布的期推迟到定时前 ZSZ_LEAD 分钟由守护进程建课
  if (todo.includes('zsz') && !args.includes('--now') && pj.schedule && Date.parse(pj.schedule) - Date.now() > (ZSZ_LEAD + 10) * 60000) {
    setTask(ep.id, 'zsz', 'pending', `定时前 ${ZSZ_LEAD} 分钟自动建课（知识站没有定时，转码完即上线）`);
    todo = todo.filter(i => i !== 'zsz');
    console.log(`知识站推迟到定时前 ${ZSZ_LEAD} 分钟由守护进程上传`);
  }
  if (!todo.length) { await notify(`📋 ${ep.name}\n本轮没有需要现在上传的平台\n${table(ep.id)}`); return; }

  for (const id of todo) setTask(ep.id, id, 'pending', '');
  // 开跑前先查登录：默认浏览器平台走 defaultBrowser checkLogin，隔离多号走各自独立浏览器核对
  let loggedOut = [];
  try {
    const checkNonDouyin = defaultBrowserTodo.filter(i => i !== 'zsz');
    if (checkNonDouyin.length) {
      const lr = await drv.withDefaultBrowser(() => drv.checkLogin(checkNonDouyin));
      loggedOut.push(...checkNonDouyin.filter(i => lr[i] && !lr[i].ok));
    }
    if (loggedOut.length) await notify(`🔑 ${ep.name}\n这些平台没登录：${loggedOut.map(nameOf).join('、')}\n请现在在 CCBagB 里扫码，其他平台先跑；扫完 20 分钟内会自动补跑\n${loggedOut.map(i => LOGIN_PAGES[baseOf(i)]).join('\n')}`);
  } catch (e) { console.error('开跑前登录检查出错：' + e.message); }

  const expandedBatches = serializeDouyinBatches(
    BATCHES().map(b => b.flatMap(id => {
      if (id === 'douyin') return douyinTodo.length ? douyinTodo : ['douyin'];
      if (id === 'xhs') {
        const xs = todo.filter(t => isXhsTarget(t));
        return xs.length ? xs : ['xhs'];
      }
      if (id === 'bilibili') {
        const bs = todo.filter(t => t === 'bilibili' || String(t).startsWith('bilibili@'));
        return bs.length ? bs : ['bilibili'];
      }
      return [id];
    })),
    todo,
  );
  await notify(`🚀 开始发布：${ep.name}\n定时：${pj.schedule ? pj.schedule.replace('T', ' ').slice(0, 16) : '立即'}\n本轮：${todo.map(nameOf).join('、')}\n顺序：${expandedBatches.map(b => b.map(nameOf).join('+')).join(' → ')}`);

  const pending = [];
  for (const batch of expandedBatches) {
    if (batch.length === 1 && isDouyinTarget(batch[0])) {
      try { await runDouyinTarget(ep, pj, batch[0], { allowDuplicate, noCooldown }); }
      catch (e) { setTask(ep.id, batch[0], 'failed', e.message); await notify(`❌ ${ep.name}\n${nameOf(batch[0])} 没跑起来：${e.message}${helpTip()}`); }
      continue;
    }
    const iso = batch.filter(isIsolatedTarget);
    const std = batch.filter(id => !isIsolatedTarget(id));
    for (const id of iso) {
      try { await runIsolatedNonDouyinTarget(ep, pj, id); }
      catch (e) { setTask(ep.id, id, 'failed', e.message); await notify(`❌ ${ep.name}\n${nameOf(id)} 没跑起来：${e.message}${helpTip()}`); }
    }
    if (!std.length) continue;
    let res;
    try { res = await drv.withDefaultBrowser(() => runBatch(ep, pj, std)); }
    catch (e) { for (const id of std) setTask(ep.id, id, 'failed', e.message); await notify(`❌ ${ep.name}\n${std.map(nameOf).join('、')} 这一批没跑起来：${e.message}${helpTip()}`); continue; }
    for (const id of std) if (res[id]) pending.push(after(ep, pj, id, res[id]).then(async () => {
      const t = getTask(ep.id, id);
      if (['awaiting_user', 'scheduled', 'published'].includes(t.state)) await notify(`${t.state === 'awaiting_user' ? '👉' : '✅'} ${ep.name}\n${nameOf(id)}：${STATE_CN[t.state]}${t.detail ? `，${t.detail}` : ''}${t.url ? `\n${t.url}` : ''}`);
    }));
  }
  await Promise.all(pending);
  // 补跑开跑时没登录的非抖音平台：每分钟查一次登录，最多 20 分钟
  let retry = loggedOut.filter(i => getTask(ep.id, i)?.state === 'not_logged_in');
  for (let k = 0; retry.length && k < 20; k++) {
    await drv.sleep(60000);
    const lr = await drv.checkLogin(retry).catch(() => ({}));
    const ok = retry.filter(i => lr[i] && lr[i].ok);
    if (!ok.length) continue;
    retry = retry.filter(i => !ok.includes(i));
    let res; try { res = await runBatch(ep, pj, ok); } catch (e) { for (const id of ok) setTask(ep.id, id, 'failed', e.message); continue; }
    await Promise.all(ok.filter(id => res[id]).map(id => after(ep, pj, id, res[id]).then(async () => {
      const t = getTask(ep.id, id);
      if (['awaiting_user', 'scheduled', 'published'].includes(t.state)) await notify(`${t.state === 'awaiting_user' ? '👉' : '✅'} ${ep.name}\n${nameOf(id)}（扫码后补跑）：${STATE_CN[t.state]}${t.detail ? `，${t.detail}` : ''}${t.url ? `\n${t.url}` : ''}`);
    })));
  }
  if (retry.length) await notify(`⚠️ ${ep.name}\n${retry.map(nameOf).join('、')} 20 分钟内还没登录，没补跑；登录后运行 hub run <目录> --only ${retry.join(',')}`);
  await notify(`📋 ${ep.name} 本轮结束\n${table(ep.id)}`);
  await board({ site: false });
}

// 取链接、更新状态；写 NAS 的 发布记录.json，回填发布素材 md 头部的「已发布」行
async function sync(ep, ids, quiet = false) {
  const pj = loadProject(ep.dir);
  ids = (ids || Object.keys(pj.platforms)).filter(i => canPublish(i) && pj.platforms[i] && !pj.platforms[i].skip);
  if (!ids.length) return false;
  const before = table(ep.id);
  const nonIsolatedIds = ids.filter(i => !isDouyinTarget(i) && !isIsolatedTarget(i));
  const isolatedIds = ids.filter(i => isDouyinTarget(i) || isIsolatedTarget(i));
  const r = {};
  if (nonIsolatedIds.length) {
    Object.assign(r, await drv.withDefaultBrowser(() => drv.links(projectOf(ep, pj), nonIsolatedIds)));
  }
  if (isolatedIds.length) {
    const items = isolatedIds.map(id => ({ id, target: isDouyinTarget(id) ? resolveDouyinTarget(config, id) : getTarget(config, id) }));
    await drv.runByBrowser(items, async ({ id, target }, groupErr) => {
      if (groupErr) throw groupErr;
      const base = baseOf(id);
      const sub = await drv.withTargetBrowser(target, () => drv.links(projectForSingleTarget(ep, pj, id), [base]));
      if (sub?.[base]) r[id] = sub[base];
    }, x => x.target);
  }
  let touchedPlat = false;
  for (const [id, v] of Object.entries(r)) {
    const state = /定时|审核|转码/.test(v.status || '') ? 'scheduled' : v.url || /已发布|已上线/.test(v.status || '') ? 'published' : null;
    const bjt = bjTime(v.time);
    if (bjt && pj.platforms[id] && /已发布|已上线|定时|审核/.test(v.status || '')) {
      pj.platforms[id].published_at = bjt;
      pj.platforms[id].published_title = pj.platforms[id].published_title || pj.platforms[id].title || pj.platforms[id].shortTitle || '';
      touchedPlat = true;
    }
    log(ep.id, id, 'links', JSON.stringify(v));
    if (state) setTask(ep.id, id, state, [v.status, v.note].filter(Boolean).join('，'), { url: v.url || undefined, publishedAt: bjt || undefined, publishedTitle: pj.platforms[id] && pj.platforms[id].published_title });
    // 平台实际记录的定时和计划不一致就报警（视频号第 36 期 15:00、第 37 期 22:00、第 4 期 20:00 都被改过）
    if (state === 'scheduled' && pj.schedule && v.time) {
      let t = typeof v.time === 'number' ? v.time : NaN;
      const m = typeof v.time === 'string' && v.time.match(/(\d{4})\D+(\d{1,2})\D+(\d{1,2})\D+(\d{1,2}):(\d{2})/);
      if (m) t = Date.parse(`${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}T${m[4].padStart(2, '0')}:${m[5]}:00+08:00`);
      if (t && Math.abs(t - Date.parse(pj.schedule)) > 60000 && Date.now() - (+getMeta(`timewarn:${ep.id}:${id}`) || 0) > 60 * 60000 && (setMeta(`timewarn:${ep.id}:${id}`, Date.now()), true)) {
        await notify(`⚠️ ${ep.name}\n${nameOf(id)}平台上记录的定时是 ${new Date(t + 8 * 3600e3).toISOString().slice(0, 16).replace('T', ' ')}，计划是 ${pj.schedule.slice(0, 16).replace('T', ' ')}，请去作品管理改`);
      }
    }
  }
  if (touchedPlat) {
    try { fs.writeFileSync(path.join(ep.dir, 'publish.json'), JSON.stringify(pj, null, 2) + '\n'); } catch (e) { console.error('发布时间没写回工程：' + e.message); }
    saveSnapshot(ep.id, pj, true);
  }
  const tasks = getTasks(ep.id);
  try { fs.writeFileSync(path.join(ep.dir, '发布记录.json'), JSON.stringify({ updatedAt: new Date().toISOString(), platforms: Object.fromEntries(tasks.map(t => [t.platform, { name: nameOf(t.platform), state: STATE_CN[t.state] || t.state, url: t.url || '', detail: t.detail || '' }])) }, null, 2) + '\n'); } catch (e) { console.error('发布记录没写进 NAS：' + e.message); }
  try {
    const md = pj.source && path.join(os.homedir(), 'doc', pj.source);
    if (md && fs.existsSync(md)) {
      const line = '> 已发布：' + tasks.map(t => `${nameOf(t.platform)} ${STATE_CN[t.state] || t.state}${t.url ? ` ${t.url}` : ''}`).join('；') + `（发布中控 ${new Date().toLocaleString('zh-CN', { hour12: false })} 更新）  `;
      const s = fs.readFileSync(md, 'utf8');
      if (/^> 已发布：.*$/m.test(s)) fs.writeFileSync(md, s.replace(/^> 已发布：.*$/m, line));
    }
  } catch (e) { console.error('发布素材 md 没回填：' + e.message); }
  const now = table(ep.id);
  if (!quiet || now !== before) await notify(`🔗 ${ep.name} 链接和状态\n${now}`);
  if (now !== before) await board({ site: false });
  return now !== before;
}

// 采集一期的流量（只采已发布的平台），返回日报文字
const today = () => new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
let SKIP_METRICS = [];   // hub metrics --skip xhs：这次不采的平台
async function collectMetrics(ep, health) {
  const pj = loadProject(ep.dir), day = today(), lines = []; let total = 0, totalDelta = 0, any = false;
  const tasks = getTasks(ep.id).filter(t => canPublish(t.platform) && collectors[baseOf(t.platform)] && pj.platforms[t.platform] && t.state === 'published' && !SKIP_METRICS.includes(t.platform) && !SKIP_METRICS.includes(baseOf(t.platform)));
  if (!tasks.length) return null;
  if (tasks.some(t => !isDouyinTarget(t.platform) && !isIsolatedTarget(t.platform))) await drv.ensure();
  for (const t of tasks) {
    const base = baseOf(t.platform), fn = collectors[base], p = pj.platforms[t.platform];
    let m = null;
    try {
      if (isDouyinTarget(t.platform)) {
        const target = resolveDouyinTarget(config, t.platform);
        m = await drv.withTargetBrowser(target, async () => {
          if (!target.isLegacy) await verifyDouyinAccountIdentity(db, target, () => readDouyinPageIdentity(drv));
          return fn({ url: t.url, p, detail: t.detail });
        });
      } else if (isIsolatedTarget(t.platform)) {
        const target = getTarget(config, t.platform);
        m = await drv.withTargetBrowser(target, () => fn({ url: t.url, p, detail: t.detail, targetId: t.platform }));
      } else {
        m = await drv.withDefaultBrowser(() => fn({ url: t.url, p, detail: t.detail, targetId: t.platform }));
      }
    } catch (e) { log(ep.id, t.platform, 'metrics-error', e.message); }
    if (!m) { if (health) health.unread = (health.unread || 0) + 1; lines.push(`${nameOf(t.platform)}：没读到`); continue; }
    saveMetric(day, ep.id, t.platform, m); any = true;
    const prev = prevMetric(ep.id, t.platform, day), d = prev && m.views != null && prev.views != null ? m.views - prev.views : null;
    total += m.views || 0; totalDelta += d || 0;
    const f = (k, v) => v == null ? '' : `｜${k} ${v}`;
    lines.push(`${nameOf(t.platform)}：播放 ${m.views ?? '-'}${d != null ? `（${d >= 0 ? '+' : ''}${d}）` : ''}${f('赞', m.likes)}${f('评', m.comments)}${f('藏', m.favorites)}${f('转', m.shares)}${Object.entries(m.extra || {}).filter(([, v]) => v).map(([k, v]) => f(k, v)).join('')}`);
    await drv.sleep(3000);   // 一个一个来，放慢
  }
  if (!lines.length) return null;
  return `【${ep.episode ? ep.episode + ' 期 ' : ''}${ep.name.split(/[｜|]/)[0]}】${any ? `全平台播放 ${total}${totalDelta ? `（较上次 +${totalDelta}）` : ''}` : ''}\n${lines.join('\n')}`;
}
async function accountMetricsReport() {
  try {
    const { collectTraffic } = await import('./account-collect.mjs');
    const results = await collectTraffic(SKIP_METRICS);
    for (const r of results) console.log(`${r.name}：${r.error ? '采集失败：' + r.error : '已采集 ' + r.count + ' 个作品'}`);
    if (!results.length) console.log('没有启用的可采集账号');
    if (results.some(r => r.error)) throw new Error('部分账号采集失败，请查看流量页');
  } catch (e) { throw Object.assign(e, { quiet: true }); }
}
async function metricsReportInner(list, { accounts = true, followers = true } = {}, health = {}) {
  // 账号作品的每日采集需单独启用；失败不能阻断旧工程日报。
  if (accounts && config.accountTrafficAuto === true) {
    try { await accountMetricsReport(); }
    catch (e) { health.accountError = e.message; console.error('账号作品采集失败：' + e.message); }
  }
  const parts = [];
  for (const ep of list) { const r = await collectMetrics(ep, health).catch((e) => `【${ep.name}】采集出错：${e.message}`); if (r) parts.push(r); }
  await evaluateTrafficAlerts().catch((e) => console.error('流量异常提醒出错：' + e.message));
  // 粉丝：手动 `hub metrics` 时一并采集；守护进程改走每日随机时间调度，不随固定 10 点日报触发
  let flLine = '';
  if (followers) {
    const fl = await collectFollowers(null, SKIP_METRICS).catch((e) => { health.followerError = e.message; return { 出错: e.message }; });   // --skip 的平台粉丝也不采
    flLine = Object.entries(fl).map(([p, r]) => `${NAMES[p] || p} ${r && r.total != null ? r.total.toLocaleString('en-US') : r}`).join('｜');
  }
  await board();
  if (parts.length) await notify(`📊 流量日报 ${today()}\n\n${flLine ? `粉丝：${flLine}\n\n` : ''}${parts.join('\n\n')}${config.board ? `\n\n看板：${config.board.url}` : ''}`);
  else console.log('没有已发布的平台可采集');
}

async function metricsReport(list, opts = {}) {
  try {
    const health = {};
    await metricsReportInner(list, opts, health);
    setMeta('metricsSuccessAt', Date.now());
    const partial = [
      health.unread ? `有 ${health.unread} 个平台没读到流量` : '',
      health.accountError ? '账号作品采集失败：' + health.accountError : '',
      health.followerError ? '粉丝采集失败：' + health.followerError : '',
    ].filter(Boolean).join('；');
    setMeta('metricsError', partial);
  } catch (e) {
    setMeta('metricsError', e.message);
    throw e;
  }
}

async function doctorOneDouyin(target) {
  try {
    const idInfo = await drv.withTargetBrowser(target, () => verifyDouyinAccountIdentity(db, target, () => readDouyinPageIdentity(drv)));
    // 新号首次扫码时期望昵称留空；第一次读到真实昵称后回填，之后发前照它核对（用户 2026-11-30 要求）。
    if (!target.nickname && idInfo.nickname && backfillDouyinNickname(target.accountId, idInfo.nickname)) target.nickname = idInfo.nickname;
    return { ok: true, state: 'ok', nickname: idInfo.nickname || '', uid: idInfo.uid || '', reason: '' };
  } catch (e) {
    const notLogin = /未登录|扫码|过期/.test(e.message);
    return { ok: false, state: notLogin ? 'out' : 'unknown', reason: e.message };
  }
}

async function doctorOneXhs(target) {
  try {
    return await drv.withTargetBrowser(target, () => probeXhsLogin(target.id, { getMetaFn: getMeta, setMetaFn: setMeta }));
  } catch (e) {
    return { ok: false, state: 'unknown', reason: e.message };
  }
}

async function doctorOneIsolatedNonDouyin(target) {
  const base = target.platform || baseOf(target.id);
  try {
    return await drv.withTargetBrowser(target, async () => {
      const res = await probePlatformLogin(base, LOGIN_PAGES[base]);
      let nickname = '';
      if (res.ok && base === 'bilibili') {
        try {
          nickname = await drv.withTab('https://api.bilibili.com/x/web-interface/nav', tab =>
            drv.evaluate(tab, `(()=>{try{const x=JSON.parse((document.querySelector('pre')||document.body).textContent);return x.code===0&&x.data?.isLogin?String(x.data?.uname||''):''}catch{return ''}})()`), { wait: 2500, background: true });
        } catch {}
      }
      return { ...res, nickname };
    });
  } catch (e) {
    return { ok: false, state: 'unknown', reason: e.message };
  }
}

async function doctor(explicitIds = null) {
  const groupOpt = opt('--group');
  const rawOnly = explicitIds || (opt('--only') ? opt('--only').split(',') : (groupOpt ? groupTargetIds(config, groupOpt) : null));
  if (groupOpt && !explicitIds && !opt('--only') && (!rawOnly || !rawOnly.length)) {
    const g = resolveGroup(config, groupOpt);
    console.log(`分组「${g.name}」没有开启的平台，跳过体检`);
    return [];
  }
  const allTargets = ALL_TARGETS();
  let ids;
  if (rawOnly) {
    ids = [];
    for (const item of rawOnly) {
      if (item === 'douyin') ids.push(...douyinTargets(config).map(t => t.id));
      else if (item === 'xhs') ids.push(...xhsTargets(config).map(t => t.id));
      else if (item === 'bilibili') ids.push(...getTargets(config).filter(t => t.platform === 'bilibili').map(t => t.id));
      else if (isDouyinTarget(item)) ids.push(resolveDouyinTarget(config, item).id);
      else if (String(item).includes('@')) ids.push(getTarget(config, item).id);
      else if (LOGIN_PAGES[item]) ids.push(item);
    }
    ids = [...new Set(ids)].filter(canPublish);
  } else {
    ids = allTargets.filter(canPublish);
  }
  if (!ids.length) throw new Error('没有可体检的平台或账号');

  const doctorItems = ids.map(id => ({ id, target: isDouyinTarget(id) ? resolveDouyinTarget(config, id) : getTarget(config, id) }));
  const r = {};

  // 登录态探测不依赖麦田发布助手：直接打开上传页看证据（按 CCBagB 账号分组串行开页，避免并发 new_page 超时和反复重启切换）
  await drv.runByBrowser(doctorItems, async ({ id, target }, groupErr) => {
    if (groupErr) { r[id] = { ok: false, state: 'unknown', reason: groupErr.message }; return; }
    if (isDouyinTarget(id)) r[id] = await doctorOneDouyin(target);
    else if (isXhsTarget(id)) r[id] = await doctorOneXhs(target);
    else if (isIsolatedTarget(id)) r[id] = await doctorOneIsolatedNonDouyin(target);
    else {
      try { r[id] = await drv.withTargetBrowser(target, () => probePlatformLogin(id, LOGIN_PAGES[id])); }
      catch (e) { r[id] = { ok: false, state: 'unknown', reason: e.message }; }
    }
  }, x => x.target);

  const lines = ids.map(id => {
    const res = r[id];
    const siteTag = res?.siteOrigin === XHS_REDNOTE_ORIGIN ? '海外版 rednote' : '';
    const detail = [res?.nickname ? `页面昵称：${res.nickname}` : '', siteTag].filter(Boolean).join(' · ');
    const nick = detail ? `（${detail}）` : '';
    if (res?.state === 'ok') return `${nameOf(id)}：✅ 已登录，账号核对正常${nick}`;
    if (res?.state === 'out') return `${nameOf(id)}：❌ ${res.reason || '未登录'}`;
    return `${nameOf(id)}：⚠️ 没确认登录：${res ? res.reason : '没有结果'}`;
  });
  const bad = ids.filter(id => !(r[id] && r[id].state === 'ok'));
  const day = new Date().toLocaleDateString('zh-CN');
  for (const id of ids) {
    const res = r[id] || {};
    const state = res.state || 'unknown';
    setMeta(`login:${id}`, state);
    const okReason = [
      res.nickname ? `已核对昵称：${res.nickname}` : '',
      res.siteOrigin === XHS_REDNOTE_ORIGIN ? '海外版 rednote' : '',
    ].filter(Boolean).join(' · ');
    setMeta(`loginReason:${id}`, state === 'ok' ? okReason : (res.reason || '没有结果'));
    setMeta(`loginDay:${id}`, day);
    // 「实测昵称」只认这次核实到的；登出或没确认时清空，不拿旧昵称冒充当前登录
    setMeta(`loginNick:${id}`, state === 'ok' ? (res.nickname || '') : '');
  }
  console.log(lines.join('\n'));
  if (!args.includes('--quiet') && (args.includes('--notify') || bad.length)) await notify(`🩺 发布中控体检（${drv.mode === 'plugin' ? '插件方式' : 'CCBagB'}）\n${lines.join('\n')}${bad.length ? helpTip() : ''}`);
  return bad;
}

const douyinCli = () => runDouyinCli({ args, opt, loginPage: LOGIN_PAGES.douyin, shimAccount, doctor });
const groupCli = () => runGroupCli({ args, opt, nameOf, loginPages: LOGIN_PAGES, baseOf, isIsolatedTarget, hasCcbagAccount, shimAccount, doctor });

// NAS 没挂上就试着挂一次（用钥匙串里存的密码），返回是否可读
async function ensureNas() {
  const ok = () => { try { fs.accessSync(config.rootPath); return true; } catch { return false; } };
  if (ok()) return true;
  // 2026-11-14：NAS 掉线重连后，macOS 有时把它挂到「…-1」，原路径就读不到了（封面全挂、NAS 灯变红）。
  // 发现同一个共享挂在带后缀的路径上，先卸掉再按原路径挂回来
  try {
    const vol = config.rootPath.split('/').slice(0, 3).join('/');   // /Volumes/<共享名>
    for (const alt of fs.readdirSync('/Volumes').filter(n => n.startsWith(path.basename(vol) + '-')).map(n => '/Volumes/' + n)) {
      if (fs.existsSync(path.join(alt, path.relative(vol, config.rootPath)))) { console.log(`NAS 挂到了 ${alt}，卸掉重挂`); execFileSync('diskutil', ['unmount', alt], { stdio: 'pipe', timeout: 20000 }); }
    }
  } catch (e) { console.error('处理 NAS 挂载点出错：' + e.message); }
  if (config.nasUrl) { try { execFileSync('osascript', ['-e', `with timeout of 20 seconds\nmount volume "${config.nasUrl}"\nend timeout`], { stdio: 'pipe', timeout: 25000 }); } catch {} }
  return ok();
}

// X 长文模式（作者自用）：需要 config.plugin = 'local' 且本地插件目录里有 tools/x-article-quote.mjs
const articleOn = () => config.plugin === 'local' && !!config.pluginDir && fs.existsSync(path.join(config.pluginDir, 'tools/x-article-quote.mjs'));
// 到点前启动插件仓库里的 tools/x-article-quote.mjs（走日常 Chrome 里插件的开发桥）
const extId = () => config.extensionId || [...crypto.createHash('sha256').update(path.resolve(config.pluginDir)).digest('hex').slice(0, 32)].map(c => String.fromCharCode(97 + parseInt(c, 16))).join('');
function startArticleJob(ep, pj) {
  const x = pj.platforms.x, dir = ep.dir, logf = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'data', `x-article-${ep.id}.log`);
  const textf = path.join(path.dirname(logf), `x-article-${ep.id}.txt`); fs.writeFileSync(textf, x.text || '');
  try { execFileSync('lsof', ['-iTCP:8765', '-sTCP:LISTEN'], { stdio: 'pipe' }); }
  catch { spawn(process.execPath, ['tools/bridge-server.mjs'], { cwd: config.pluginDir, detached: true, stdio: 'ignore' }).unref(); }
  try { execFileSync('open', ['-g', '-a', 'Google Chrome', `chrome-extension://${extId()}/sidepanel.html`], { stdio: 'pipe' }); } catch {}
  const out = fs.openSync(logf, 'a');
  spawn('caffeinate', ['-dims', process.execPath, path.join(config.pluginDir, 'tools/x-article-quote.mjs'), '--draft', x.article, '--video', path.join(dir, pj.video || '成片.mp4'),
    '--text', textf, '--at', pj.schedule, '--prep', '20', '--hub-id', ep.id], { cwd: config.pluginDir, detached: true, stdio: ['ignore', out, out], env: { ...process.env, PUBLISH_HUB: path.resolve(path.dirname(logf), '..') } }).unref();
  log(ep.id, 'x', 'article-job', `启动长文脚本，日志 ${logf}`);
}

// 分发计划：登记一期但不跑，平台状态都是「计划中」。hub run 时照常开跑
function planDir(dir) {
  const pj = loadProject(dir);
  if (getEpisode(pj.id)) return null;
  upsertEpisode({ id: pj.id, episode: pj.episode, name: pj.name, dir, schedule: pj.schedule || null }); saveSnapshot(pj.id, pj);
  for (const id of Object.keys(pj.platforms).filter(canPublish)) {
    const off = DISABLED.has(id);
    setTask(pj.id, id, pj.platforms[id].skip || off ? 'skipped' : 'planned', pj.platforms[id].skip ? String(pj.platforms[id].skip).slice(0, 80) : off ? '已在系统里停用' : '');
  }
  log(pj.id, '', 'plan', dir); return pj.name;
}
// 扫 rootPath 下三层以内的 publish.json：定时在未来、还没登记的，自动进计划
function scanPlans() {
  const out = [], walk = (d, depth) => {
    let ents = []; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    if (ents.some(e => e.name === 'publish.json')) {
      try { const pj = loadProject(d); if (pj.schedule && Date.parse(pj.schedule) > Date.now() && !getEpisode(pj.id)) { const n = planDir(d); if (n) out.push(n); } } catch {}
      return;
    }
    if (depth < 3) for (const e of ents) if (e.isDirectory() && !e.name.startsWith('.') && !e.name.startsWith('_')) walk(path.join(d, e.name), depth + 1);
  };
  walk(config.rootPath, 0); return out;
}

// 常驻：每 5 分钟看一眼。到了定时时间自动取链接；你还没点的平台定时提醒并检查
let reviewRun = null, aiRun = null;   // 正在后台等 Muse 写的复盘、每日总结，各自一次只跑一轮；后来的排在后面，不丢
const startReview = (retryOnly = false) => {
  const p = (reviewRun || Promise.resolve()).then(() => import('./review.mjs'))
    .then(R => R.runDue({ retryOnly, isDone: (k) => !!getMeta(k), markDone: (k) => setMeta(k, Date.now()), send: (t) => notifyAsMuse(t) }))
    .catch((e) => console.error('复盘出错：' + e.message)).finally(() => { if (reviewRun === p) reviewRun = null; });
  reviewRun = p;
};
const startTrafficAi = (retryOnly = false) => {
  const p = (aiRun || Promise.resolve()).then(() => scheduledTrafficAi({ db, cfg: config, retryOnly, send: (t) => notifyAsMuse(t) }))
    .catch((e) => console.error('每日 Muse 流量总结失败：' + e.message)).finally(() => { if (aiRun === p) aiRun = null; });
  aiRun = p;
};
async function daemon() {
  let webSrv = null;
  let mediaSup = null;
  let shuttingDown = false;
  const shutdown = (exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    try { webSrv?.closeAllConnections?.(); webSrv?.close(); } catch {}
    Promise.allSettled([mediaSup?.stop(), drv.close()]).finally(() => process.exit(exitCode));
    setTimeout(() => process.exit(exitCode), 2000).unref();
  };
  process.on('SIGTERM', () => shutdown(0));
  process.on('SIGINT', () => shutdown(0));
  if (!process.env.HUB_NO_WEB && config.web) {
    const { startWeb } = await import('./web.mjs');
    webSrv = startWeb({ retryBind: true, onFatalError: () => shutdown(1) });
  }
  if (!process.env.HUB_NO_MEDIA_HUB) {
    const { startMediaHubSupervisor } = await import('./media-hub-supervisor.mjs');
    mediaSup = await startMediaHubSupervisor(config).catch((e) => { console.error('媒体素材服务拉起出错：' + e.message); return null; });
  }
  // 服务出事推 Discord：单独一个定时器，不跟主循环走，主循环卡住也能报出来
  if (!process.env.HUB_NO_HEALTH_PUSH) {
    const { serviceHealth, pushHealthChanges } = await import('./service-health.mjs');
    const healthTick = () => serviceHealth(config).then(rows => pushHealthChanges(rows)).catch(e => console.error('服务健康推送出错：' + e.message));
    setInterval(healthTick, 5 * 60000).unref();   // 来源：沿用守护主循环每轮 5 分钟
    setTimeout(healthTick, 60000).unref();   // 启动 1 分钟后先看一次，等素材服务拉起
    // 平台号登录快过期：读 CCBagB 各号的登录凭证到期时间，跟服务健康同一个节奏
    const { loginExpiries, pushLoginExpiry, closedLoginKeys, monthStartTick } = await import('./gateway-cards.mjs');
    const expiryTick = () => loginExpiries({ skip: closedLoginKeys(config) }).then(rows => pushLoginExpiry(rows)).catch(e => console.error('登录快过期提醒出错：' + e.message));
    setInterval(expiryTick, 5 * 60000).unref();   // 来源：沿用上面服务健康推送 5 分钟
    setTimeout(expiryTick, 60000).unref();
    // Colab、Flow 本月用量的起点：换月后读一次余额，和上面同一个节奏去看
    const { bridgeConfigOf } = await import('./bridge-client.mjs');
    const spendTick = () => { const c = bridgeConfigOf(config); return monthStartTick(c.colabHomes, { shared: c.sharedAccounts }).catch(e => console.error('换月记余额出错：' + e.message)); };
    setInterval(spendTick, 5 * 60000).unref();   // 来源：沿用守护主循环每轮 5 分钟
    // 中转站上游钱包余额与欠费关键词预警：每 5 分钟并发只读刷新并按迟滞防抖推 Discord
    const { checkAndPushNewapiAlerts } = await import('./newapi-alerts.mjs');
    const newapiAlertTick = () => checkAndPushNewapiAlerts(config).catch(e => console.error('中转站上游钱包预警出错：' + e.message));
    setInterval(newapiAlertTick, 5 * 60000).unref();   // 来源：#1761 摸排方案建议每 5–10 分钟轮询，与服务健康检查同频
    setTimeout(newapiAlertTick, 30000).unref();   // 启动 30 秒后首轮核查，避开启动期并发尖峰
  }
  // 灵感收藏箱：抖音收藏补存视频本体，单独定时器，下载慢也不拖主循环
  if (!process.env.HUB_NO_INSPIRATION) {
    const { douyinVideoTick } = await import('./inspiration.mjs');
    const inspTick = () => douyinVideoTick(config).catch(e => console.error('灵感收藏箱补视频出错：' + e.message));
    setInterval(inspTick, 5 * 60000).unref();   // 来源：沿用守护主循环每轮 5 分钟
  }
  console.log(`发布中控守护进程启动（${drv.mode}）`);
  // 开机后 NAS 往往比守护进程晚挂上：等一等，自己挂一次（密码在钥匙串里），5 分钟还不行再报警
  { let ok = false; for (let i = 0; i < 10 && !(ok = await ensureNas()); i++) await drv.sleep(30000);
    if (ok) console.log('NAS 可读'); else await notify('⚠️ 麦田守护进程启动 5 分钟后仍读不到 NAS（已尝试自动挂载），取链接和封面会失败，请检查 NAS 是否开机'); }
  const MIN = 60000, every = (key, ms) => { const last = +getMeta(key) || 0; if (Date.now() - last < ms) return false; setMeta(key, Date.now()); return true; };
  for (;;) {
    try {
      if (mediaSup) await mediaSup.ensureAlive().catch(e => console.error('媒体素材服务保活出错：' + e.message));
      await syncSalesIfDue().catch(e => console.error('小鹅通销售同步出错：' + e.message));
      if (!(await ensureNas()) && every('nasAlert', 60 * MIN)) await notify('⚠️ 麦田读不到 NAS，已尝试自动挂载但没成功');
      else if (every('scanPlans', 30 * MIN)) { const n = scanPlans(); if (n.length) await notify(`🗓 分发计划新增 ${n.length} 期\n${n.join('\n')}`); }
      // 对标账号：跟自家新作品加密采样同一个间隔（sampleHours），看有没有发新作品、记涨势；不挡主循环
      // 复刻任务回流：发出去的复刻片按第 1/3/7 天把数据写回任务；跟分发计划扫描同一个间隔
      if (every('autoremakeFeedback', 30 * MIN)) import('./autoremake.mjs').then(r => r.syncFeedback()).catch(e => console.error('复刻回流出错：' + e.message));
      if (every('benchmark', (config.sampleHours || 6) * 60 * MIN)) import('./benchmark.mjs').then(b => b.checkAccounts()).catch(e => console.error('对标账号检查出错：' + e.message));
      for (const ep of episodes()) {
        if (Date.now() - Date.parse(ep.created_at) > 14 * 86400e3) continue;
        const tasks = getTasks(ep.id).filter(t => canPublish(t.platform)); if (!tasks.length) continue;
        const sched = ep.schedule ? Date.parse(ep.schedule) : 0;
        // 知识站：到了定时前 ZSZ_LEAD 分钟自动建课；已建的课复查是否真正上线
        const zt = tasks.find(t => t.platform === 'zsz');
        if (SITE && zt && zt.state === 'pending' && sched && Date.now() >= sched - ZSZ_LEAD * MIN && Date.now() < sched + 6 * 60 * MIN && every(`zszrun:${ep.id}`, 20 * MIN)) {
          log(ep.id, 'zsz', 'deferred-run', '定时前自动建课');
          execFileSync('node', [path.join(path.dirname(new URL(import.meta.url).pathname), 'hub.mjs'), 'run', ep.dir, '--only', 'zsz'], { stdio: 'inherit', timeout: 40 * MIN });
        }
        if (SITE && zt && zt.state === 'scheduled' && every(`zszcheck:${ep.id}`, 10 * MIN)) {
          const pj0 = loadProject(ep.dir); const cs = await zszCourses(pj0.platforms.zsz.title).catch(() => []);
          if (cs.length === 1 && cs[0].vis === 'published') { setTask(ep.id, 'zsz', 'published', '已上线', { url: SITE.courseUrl(cs[0]) }); await notify(`✅ ${ep.name}\n知识站：已上线`); }
        }
        const waiting = tasks.filter(t => t.state === 'awaiting_user');
        const unsettled = tasks.filter(t => t.state === 'scheduled' || (t.state === 'published' && !t.url && t.platform !== 'channels'));
        if (waiting.length && every(`remind:${ep.id}`, 20 * MIN)) {
          const changed = await sync(ep, waiting.map(t => t.platform), true).catch(() => false);
          const still = getTasks(ep.id).filter(t => canPublish(t.platform) && t.state === 'awaiting_user');
          if (still.length && !changed) await notify(`⏰ ${ep.name}\n还在等你点发布：${still.map(t => nameOf(t.platform)).join('、')}${sched ? `\n定时时间 ${ep.schedule.replace('T', ' ').slice(0, 16)}` : ''}`);
        }
        if (unsettled.length && (!sched || Date.now() > sched + 5 * MIN) && Date.now() < (sched || Date.parse(ep.created_at)) + 24 * 3600e3 && every(`sync:${ep.id}`, 30 * MIN)) {
          await sync(ep, unsettled.map(t => t.platform), true).catch((e) => console.error('sync 出错：' + e.message));
          const left = getTasks(ep.id).filter(t => canPublish(t.platform) && t.state === 'scheduled');
          if (!left.length && !getMeta(`done:${ep.id}`)) { setMeta(`done:${ep.id}`, 1); await notify(`🎉 ${ep.name}\n全部平台已发布\n${table(ep.id)}`); }
        }
      }
      // 新发的一期头三天加密采样（每 6 小时一次），之后回到每天一次
      for (const ep of episodes()) {
        const pub = Date.parse(ep.schedule || ep.created_at); if (!(Date.now() > pub + 30 * MIN && Date.now() < pub + 72 * 3600e3)) continue;
        if (!getTasks(ep.id).some(t => t.state === 'published') || !every(`sample:${ep.id}`, (config.sampleHours || 6) * 60 * MIN)) continue;
        await collectMetrics(ep).catch((e) => console.error('加密采样出错：' + e.message));
        await evaluateTrafficAlerts().catch((e) => console.error('流量异常提醒出错：' + e.message));
      }
      // 登录保活：定期打开上传页看证据（视频号的扫码登录过期快）。凭证据写状态：看到登录页才算掉线、看到上传控件才算在线，
      // 浏览器打不开或页面证据不足时写「未确认」——绝不能让旧状态一直冒充现在。
      for (const id of config.keepAlive || []) {
        if (DISABLED.has(id) || !canPublish(id)) continue;
        if (!every(`keep:${id}`, (config.keepAliveMinutes || 60) * MIN)) continue;
        const res = await drv.withDefaultBrowser(() => isXhsTarget(id)
          ? probeXhsLogin(id, { getMetaFn: getMeta, setMetaFn: setMeta })
          : probePlatformLogin(id, LOGIN_PAGES[id])).catch(e => ({ ok: false, state: 'unknown', reason: e.message }));
        const was = getMeta(`login:${id}`);
        if (res.state === 'ok' && was !== 'ok') { setMeta(`login:${id}`, 'ok'); setMeta(`loginReason:${id}`, ''); setMeta(`loginSince:${id}`, Date.now()); }
        if (res.state === 'out' && was !== 'out') {
          const since = +getMeta(`loginSince:${id}`) || 0; setMeta(`login:${id}`, 'out');
          // 原因直接挂到平台状态上（系统页那一行动显示），不只留在「最近动态」里
          setMeta(`loginReason:${id}`, since ? `登录过期，这次保持了 ${((Date.now() - since) / 3600e3).toFixed(1)} 小时` : '登录过期，请重新扫码');
          log('', id, 'login-expired', since ? `保持了 ${((Date.now() - since) / 3600e3).toFixed(1)} 小时` : '');
          await notify(`🔑 ${NAMES[id]}登录过期了${since ? `（这次保持了 ${((Date.now() - since) / 3600e3).toFixed(1)} 小时）` : ''}\n发布前请在 CCBagB 里重新扫码：${LOGIN_PAGES[id]}`);
        }
        if (res.state === 'unknown' && was !== 'out' && was !== 'unknown') {
          setMeta(`login:${id}`, 'unknown');
          setMeta(`loginReason:${id}`, res.reason || '这次没读到已登录证据');
          log('', id, 'login-unconfirmed', res.reason || '');
        }
      }
      // X 长文模式：定时前 25 分钟启动长文脚本（每期只启动一次）
      for (const ep of episodes()) {
        const sched = ep.schedule ? Date.parse(ep.schedule) : 0, xt = getTask(ep.id, 'x');
        if (!sched || !xt || xt.state !== 'scheduled' || Date.now() < sched - 25 * MIN || Date.now() > sched + 20 * MIN || getMeta(`xart:${ep.id}`)) continue;
        let pj; try { pj = loadProject(ep.dir); } catch { continue; }
        if (pj.platforms.x && pj.platforms.x.mode === 'article+quote' && articleOn()) { setMeta(`xart:${ep.id}`, Date.now()); startArticleJob(ep, pj); await notify(`🕕 ${ep.name}\nX：启动长文脚本，${new Date(sched).toLocaleTimeString('zh-CN', { hour12: false }).slice(0, 5)} 发长文，再发引用长文的视频帖`); }
      }
      // 每天上午 10 点后采一次发布工程流量（最近 30 天的期数）；账号作品与粉丝采已拆出到下面每日随机时间调度
      if (new Date().getHours() >= 10 && getMeta('metricsDay') !== new Date().toLocaleDateString('zh-CN')) {
        setMeta('metricsDay', new Date().toLocaleDateString('zh-CN'));
        await metricsReport(episodes().filter(e => Date.now() - Date.parse(e.created_at) < 30 * 86400e3), { accounts: false, followers: false }).catch((e) => console.error('流量采集出错：' + e.message));
        // 采完流量：到第 1/3/7 天的期出复盘卡片，周一出周报（每条只发一次）
        // 结论要等 Muse（它在生视频时会排队），不能卡住发布主循环，放后台跑
        startReview();
      }
      // 每日一次随机时间自动采集账号作品、粉丝数并触发 Muse 每日分析（不跟固定钟点跑）
      await runScheduledTrafficCycle({
        cfg: config,
        collectAccounts: () => accountMetricsReport(),
        collectFollowersFn: () => collectFollowers(null, SKIP_METRICS),
        evaluateAlertsFn: () => evaluateTrafficAlerts(),
        syncBoardFn: () => board(),
        // 同上：总结放后台等 Muse，写好了补记排期结果并发到频道
        runAiFn: async () => { startTrafficAi(); return { pending: true }; },
      }).catch((e) => console.error('每日随机采集调度出错：' + e.message));
      // Muse 没出结论的复盘、周报、当天总结：每小时再问一次，出了只补结论（来源：沿用登录保活、NAS 提醒的 60 分钟）
      if (!reviewRun && !aiRun && every('museRetry', 60 * MIN)) { startReview(true); startTrafficAi(true); }
      // 热点选题雷达：每 30 分钟抓一次热榜，早晚到点推一条 Discord
      await trendRadarTick().catch((e) => console.error('热点选题雷达出错：' + e.message));
      // 发布前一晚 20 点后：第二天要发、还没开跑的期，先查一遍登录，掉线的今晚就扫码
      for (const ep of episodes()) {
        const sched = ep.schedule ? Date.parse(ep.schedule) : 0;
        if (!sched || new Date().getHours() < 20 || sched - Date.now() < 6 * 3600e3 || sched - Date.now() > 30 * 3600e3) continue;
        if (!getTasks(ep.id).some(t => t.state === 'planned') || getMeta(`eve:${ep.id}`)) continue;
        setMeta(`eve:${ep.id}`, Date.now());
        const bad = await doctor().catch(() => null);
        if (bad && !bad.length) await notify(`🌙 ${ep.name}\n明天 ${ep.schedule.slice(11, 16)} 发布，${ALL_TARGETS().length} 个平台登录都正常`);
        else if (bad) await notify(`🌙 ${ep.name}\n明天 ${ep.schedule.slice(11, 16)} 发布，今晚先把这些平台登录好：${bad.map(nameOf).join('、')}`);
      }
      // 每天上午体检一次，有平台掉线才通知
      const day = new Date().toLocaleDateString('zh-CN');
      if (new Date().getHours() >= 9 && getMeta('doctorDay') !== day) { setMeta('doctorDay', day); await doctor().catch((e) => console.error('体检出错：' + e.message)); }
      setMeta('daemonOkAt', Date.now());
      setMeta('daemonError', '');
    } catch (e) { setMeta('daemonError', e.message); console.error('守护循环出错：' + e.message); }
    await drv.sleep(5 * MIN);
  }
}

let code = 0;
try {
  if (cmd === 'run') await run();
  else if (cmd === 'submit') await submitOne();
  else if (cmd === 'sync') { const ep = getEpisode(args[1]); if (!ep) throw new Error('没有这一期，先 hub status 看 id'); await sync(ep, opt('--only') ? opt('--only').split(',') : null); }
  else if (cmd === 'doctor') await doctor();
  else if (cmd === 'board') { await drv.ensure(); const r = await boardSync(); console.log(JSON.stringify(r)); }
  else if (cmd === 'trends') {   // hub trends [--muse] [--push]：抓一轮热榜，打印这次会推的内容；--muse 顺带让 Muse 搜一轮海外（打印原文）；加 --push 真发 Discord
    console.log(JSON.stringify(await collectTrends()));
    if (args.includes('--muse')) { const M = await import('./trends-muse.mjs'); M.markMuseTried(); console.log(JSON.stringify(await M.collectMuse())); console.log('--- Muse 原文 ---\n' + (getMeta('trend:raw:muse') || '')); }
    if (args.includes('--push')) console.log(JSON.stringify(await pushDigest())); else console.log(buildDigest()?.text || '没有新的沾边热点');
  }
  else if (cmd === 'review') {   // hub review <id> [天数]：看某一期发布 N 天的复盘并记进经验清单（加 --notify 发 Discord）
    const R = await import('./review.mjs'); const ep = getEpisode(args[1]); if (!ep) throw new Error('没有这一期，先 hub status 看 id');
    const t = (await R.reviewAndLearn(ep, +(args[2] && !args[2].startsWith('--') ? args[2] : R.ageNow(ep)))).text; console.log(t); if (args.includes('--notify')) await notifyAsMuse(t);
  }
  else if (cmd === 'weekly') { const R = await import('./review.mjs'); const w = await R.weeklyWithMuse(); console.log(w.text); if (args.includes('--notify')) await notifyAsMuse(w.text); }
  else if (cmd === 'metrics') { if (opt('--skip')) SKIP_METRICS = opt('--skip').split(','); const id = args[1] && !args[1].startsWith('--') ? args[1] : null; const list = id ? [getEpisode(id)].filter(Boolean) : episodes().filter(e => Date.now() - Date.parse(e.created_at) < 30 * 86400e3); await metricsReport(list, { accounts: !id }); }
  else if (cmd === 'plan') {   // 只登记、不上传：大屏「分发计划」里先看到这一期
    if (args[1] && !args[1].startsWith('--')) { const r = planDir(path.resolve(args[1])); console.log(r ? `已登记计划：${r}` : '这一期已经登记过了'); }
    else { const n = scanPlans(); console.log(`扫描完成，新登记 ${n.length} 期${n.length ? '：' + n.join('、') : ''}`); }
  }
  else if (cmd === 'remake-adopt') {   // 命令行跑过或正在跑的复刻项目登记/同步进 z家「复刻」页（按 project.json 路径区分，同一原片多版本不丢）
    const projectFile = args[1] && !args[1].startsWith('--') ? args[1] : (opt('--project') || '');
    if (!projectFile) throw new Error('用法：node src/hub.mjs remake-adopt <project.json> [--title 标题] [--version 版本名] [--note 说明] [--channel 频道] [--session discord:ID] [--topic 题材] [--group 分组] [--lead bot] [--video 成片.mp4] [--hq 高清.mp4] [--cloud gdrive:...] [--state 状态] [--detail 详情] [--local] [--json]');
    const sourceSession = opt('--session') || process.env.CC_SESSION_KEY || '';
    const sourceChannel = opt('--channel') || '';
    const leadProj = opt('--lead') || process.env.CC_PROJECT || '';
    const outputs = {};
    if (opt('--video')) outputs.final = opt('--video');
    if (opt('--hq')) outputs.hq = opt('--hq');
    if (opt('--cloud')) outputs.cloud_hq = opt('--cloud');
    if (opt('--cover')) outputs.cover = opt('--cover');
    if (opt('--compare')) outputs.compare = opt('--compare');
    if (opt('--qa-sheet')) outputs.qa_sheet = opt('--qa-sheet');
    const payload = {
      action: 'adopt',
      project: path.resolve(projectFile),
      ...(opt('--title') ? { title: opt('--title') } : {}),
      ...(opt('--version') ? { versionLabel: opt('--version') } : {}),
      ...(opt('--note') ? { versionNote: opt('--note') } : {}),
      ...(opt('--topic') ? { topic: opt('--topic') } : {}),
      ...(opt('--group') ? { group: opt('--group') } : {}),
      ...(sourceChannel ? { sourceChannel } : {}),
      ...(sourceSession ? { sourceSession } : {}),
      ...(leadProj ? { lead: { project: leadProj, ...(sourceSession ? { session: sourceSession } : {}), ...(sourceChannel ? { channel: sourceChannel } : {}) } } : {}),
      ...(opt('--state') ? { state: opt('--state') } : {}),
      ...(opt('--detail') ? { detail: opt('--detail') } : {}),
      ...(Object.keys(outputs).length ? { outputs } : {}),
      autoGroup: true,
    };
    const runLocalAdopt = async () => {
      process.env.MAITIAN_NO_RESET_RUNNING = '1';
      const R = await import('./autoremake.mjs');
      await R.refreshBridgeChannels();
      const t = R.adoptTask(payload.project, payload);
      return { ok: true, id: t.id, existed: !!t.existed, state: t.state || '', title: t.title || '', group: t.group || null, groupSource: t.groupSource || '', groupMatched: t.groupMatched || '', sourceChannel: t.sourceChannel || '', sourceSession: t.sourceSession || '' };
    };
    let resObj;
    if (args.includes('--local')) {
      resObj = await runLocalAdopt();
    } else {
      const base = (opt('--url-base') || process.env.MAITIAN_URL || `http://127.0.0.1:${config.web?.port || 8787}`).replace(/\/+$/, '');
      const key = opt('--key') || process.env.MAITIAN_KEY || config.web?.key || '';
      const headers = { 'content-type': 'application/json', ...(key ? { cookie: `mt_key=${key}` } : {}) };
      try {
        // 来源：沿用 remake-create 本机回环接口短超时（8 秒足够同步登记，不通则回退本地写库）
        const r = await fetch(`${base}/api/autoremake`, { method: 'POST', headers, body: JSON.stringify(payload), signal: AbortSignal.timeout(8000) });
        const data = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(data.error || `z家 接口返回 HTTP ${r.status}`);
        resObj = data;
      } catch (e) {
        if (args.includes('--http-only')) throw e;
        resObj = await runLocalAdopt();
      }
    }
    if (args.includes('--json')) console.log(JSON.stringify(resObj, null, 2));
    else console.log(`${resObj.existed ? '已同步复刻任务' : '已登记复刻任务'} #${resObj.id}：${resObj.title || payload.project}｜分组：${resObj.group || '待指定'}｜状态：${resObj.state}`);
  }
  else if (cmd === 'remake-register') {   // 非流水线复刻登记入口：把手工/脚本产出的复刻成片登记进 z家「复刻」页，只展示不发布
    const video = opt('--video') || (args[1] && !args[1].startsWith('--') ? args[1] : '');
    const hqVideo = opt('--hq') || '';
    if (!video && !hqVideo) throw new Error('用法：node src/hub.mjs remake-register --video <成片.mp4> [--url <原片链接> | --source-video <原片.mp4>] [--title 标题] [--name 项目名] [--version 版本名] [--note 说明] [--hq 高清.mp4] [--cloud gdrive:...] [--cover 封面] [--compare 对照图] [--qa-sheet 质检图] [--channel 频道] [--session discord:ID] [--topic 题材] [--group 分组] [--lead bot] [--workdir 目录] [--project project.json] [--local] [--json]');
    const sourceSession = opt('--session') || process.env.CC_SESSION_KEY || '';
    const sourceChannel = opt('--channel') || '';
    const leadProj = opt('--lead') || process.env.CC_PROJECT || '';
    const payload = {
      action: 'register',
      name: opt('--name') || '',
      url: opt('--url') || '',
      sourceVideo: opt('--source-video') || '',
      video: video ? path.resolve(video) : '',
      hqVideo: hqVideo ? path.resolve(hqVideo) : '',
      cloudHq: opt('--cloud') || '',
      cover: opt('--cover') ? path.resolve(opt('--cover')) : '',
      compare: opt('--compare') ? path.resolve(opt('--compare')) : '',
      qaSheet: opt('--qa-sheet') ? path.resolve(opt('--qa-sheet')) : '',
      title: opt('--title') || '',
      versionLabel: opt('--version') || '',
      versionNote: opt('--note') || '',
      why: opt('--why') || '',
      platform: opt('--platform') || null,
      postId: opt('--post-id') || null,
      topic: opt('--topic') || '',
      group: opt('--group') || '',
      sourceChannel,
      sourceSession,
      ...(leadProj ? { lead: { project: leadProj, ...(sourceSession ? { session: sourceSession } : {}), ...(sourceChannel ? { channel: sourceChannel } : {}) } } : {}),
      workdir: opt('--workdir') ? path.resolve(opt('--workdir')) : '',
      projectFile: opt('--project') ? path.resolve(opt('--project')) : '',
      state: opt('--state') || '',
      detail: opt('--detail') || '',
    };
    const runLocalReg = async () => {
      process.env.MAITIAN_NO_RESET_RUNNING = '1';
      const R = await import('./autoremake.mjs');
      await R.refreshBridgeChannels();
      const t = R.registerRemake(payload);
      return { ok: true, id: t.id, existed: !!t.existed, state: t.state || '', title: t.title || '', group: t.group || null, groupSource: t.groupSource || '', groupMatched: t.groupMatched || '', sourceChannel: t.sourceChannel || '', sourceSession: t.sourceSession || '' };
    };
    let resObj;
    if (args.includes('--local')) {
      resObj = await runLocalReg();
    } else {
      const base = (opt('--url-base') || process.env.MAITIAN_URL || `http://127.0.0.1:${config.web?.port || 8787}`).replace(/\/+$/, '');
      const key = opt('--key') || process.env.MAITIAN_KEY || config.web?.key || '';
      const headers = { 'content-type': 'application/json', ...(key ? { cookie: `mt_key=${key}` } : {}) };
      try {
        // 来源：沿用 remake-adopt 本机回环接口短超时（8 秒）
        const r = await fetch(`${base}/api/autoremake`, { method: 'POST', headers, body: JSON.stringify(payload), signal: AbortSignal.timeout(8000) });
        const data = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(data.error || `z家 接口返回 HTTP ${r.status}`);
        resObj = data;
      } catch (e) {
        if (args.includes('--http-only')) throw e;
        resObj = await runLocalReg();
      }
    }
    if (args.includes('--json')) console.log(JSON.stringify(resObj, null, 2));
    else console.log(`${resObj.existed ? '已更新非流水线复刻' : '已登记非流水线复刻'} #${resObj.id}：${resObj.title || payload.name}｜来源：${resObj.sourceChannel || '未标注频道'}｜分组：${resObj.group || '待指定'}`);
  }
  else if (cmd === 'remake-create') {   // 机器人在频道里发起自动复刻任务：默认自动带当前频道 CC_SESSION_KEY 与负责 bot CC_PROJECT，按频道/题材自动填目标分组
    const url = args[1] && !args[1].startsWith('--') ? args[1] : (opt('--url') || '');
    if (!url) throw new Error('用法：node src/hub.mjs remake-create <视频链接> [--title 标题] [--version 版本名] [--note 说明] [--channel 频道] [--session discord:ID] [--topic 题材] [--group 分组] [--lead bot] [--why 说明] [--new-version] [--no-run] [--local] [--json]');
    const sourceSession = opt('--session') || process.env.CC_SESSION_KEY || '';
    const sourceChannel = opt('--channel') || '';
    const leadProj = opt('--lead') || process.env.CC_PROJECT || '';
    const payload = {
      action: 'create',
      url,
      title: opt('--title') || '',
      versionLabel: opt('--version') || '',
      versionNote: opt('--note') || '',
      platform: opt('--platform') || null,
      postId: opt('--post-id') || null,
      why: opt('--why') || '',
      topic: opt('--topic') || '',
      group: opt('--group') || '',
      sourceChannel,
      sourceSession,
      ...(leadProj ? { lead: { project: leadProj, ...(sourceSession ? { session: sourceSession } : {}), ...(sourceChannel ? { channel: sourceChannel } : {}) } } : {}),
      newVersion: args.includes('--new-version'),
      noRun: args.includes('--no-run'),
    };
    let resObj;
    if (args.includes('--local')) {
      process.env.MAITIAN_NO_RESET_RUNNING = '1';
      const R = await import('./autoremake.mjs');
      await R.refreshBridgeChannels();
      const t = R.createTask(payload, { noRun: payload.noRun, newVersion: payload.newVersion });
      if (!payload.noRun && t.job) await t.job;
      resObj = { ok: true, id: t.id, existed: !!t.existed, state: t.state || '', group: t.group || null, groupSource: t.groupSource || '', groupMatched: t.groupMatched || '', sourceChannel: t.sourceChannel || '', sourceSession: t.sourceSession || '' };
    } else {
      const base = (opt('--url-base') || process.env.MAITIAN_URL || `http://127.0.0.1:${config.web?.port || 8787}`).replace(/\/+$/, '');
      const key = opt('--key') || process.env.MAITIAN_KEY || config.web?.key || '';
      const headers = { 'content-type': 'application/json', ...(key ? { cookie: `mt_key=${key}` } : {}) };
      // 来源：沿用本机回环管理接口短超时（15 秒足够建单和启动子进程）
      const r = await fetch(`${base}/api/autoremake`, { method: 'POST', headers, body: JSON.stringify(payload), signal: AbortSignal.timeout(15000) });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(data.error || `z家 接口返回 HTTP ${r.status}`);
      resObj = data;
    }
    if (args.includes('--json')) {
      console.log(JSON.stringify(resObj, null, 2));
    } else {
      const grpName = resObj.group ? ((activeGroups(config).find(g => g.id === resObj.group)?.name || resObj.group) + ` (${resObj.group})`) : '待指定';
      const srcLabel = resObj.sourceChannel || resObj.sourceSession || '未标注频道';
      console.log(`${resObj.existed ? '已存在复刻任务' : '已建复刻任务'} #${resObj.id}｜来源：${srcLabel}｜目标分组：${grpName}${resObj.groupSource ? ` [${resObj.groupSource}]` : ''}｜状态：${resObj.state || 'running'}`);
    }
  }
  else if (cmd === 'adopt') {   // 把已经发过的一期登记进来（不上传），按标题去各平台取链接
    const dir = path.resolve(args[1] || ''), pj = loadProject(dir), ep = { id: pj.id, episode: pj.episode, name: pj.name, dir, schedule: pj.schedule || null };
    upsertEpisode(ep); saveSnapshot(ep.id, pj); for (const id of Object.keys(pj.platforms).filter(canPublish)) if (!getTask(ep.id, id)) setTask(ep.id, id, DISABLED.has(id) ? 'skipped' : 'pending', DISABLED.has(id) ? '已在系统里停用' : '登记的往期');
    await sync(getEpisode(ep.id)); console.log(table(ep.id));
  }
  else if (cmd === 'douyin') await douyinCli();
  else if (cmd === 'group') await groupCli();
  else if (cmd === 'preflight') {   // 发布前成片体检，--fix 转合规版
    const ep = args[1] && getEpisode(args[1]), dir = ep ? ep.dir : path.resolve(args[1] || '');
    if (!fs.existsSync(path.join(dir, 'publish.json'))) throw Object.assign(new Error(`${dir} 里没有 publish.json`), { quiet: true });
    if (args.includes('--fix')) {
      const r = await fixProject(dir);
      for (const c of r.changed) console.log(`${c.id} 改用 ${c.video}`);
      console.log(preflightText(r.after));
      if (!r.after.ok) code = 1;
    } else {
      const r = await checkProject(dir);
      console.log(preflightText(r));
      if (!r.ok) code = 1;
    }
  }
  else if (cmd === 'validate') {
    const dir = path.resolve(args[1] || '');
    if (!fs.existsSync(path.join(dir, 'publish.json'))) throw Object.assign(new Error(`${dir} 里没有 publish.json`), { quiet: true });
    const v = await validateProject(dir);
    console.log(v.text);
    if (!v.ok) code = 1;
  }
  else if (cmd === 'login') {
    // --only bilibili,channels,douyin@jieguang,xhs@hao2 或 --group hao2 [--force]：按平台/账号/分组打开登录页
    const force = args.includes('--force');
    const groupOpt = opt('--group');
    const only = opt('--only') ? opt('--only').split(',') : (groupOpt ? groupTargetIds(config, groupOpt) : null);
    if (groupOpt && !only.length) throw new Error(`分组「${resolveGroup(config, groupOpt).name}」没有开启的平台`);
    const loginIds = SITE?.salesOnly && !DISABLED.has('zsz') ? [...ALL(), 'zsz'] : ALL();
    const douyinOnly = only ? only.filter(id => isDouyinTarget(id)) : [];
    const isoOtherOnly = only ? only.filter(id => !isDouyinTarget(id) && (isIsolatedTarget(id) || hasCcbagAccount(id))) : [];
    const baseOnly = only ? only.filter(id => !isDouyinTarget(id) && !isIsolatedTarget(id) && !hasCcbagAccount(id)) : null;
    const ids = baseOnly ? loginIds.filter(id => baseOnly.includes(id)) : (only ? [] : loginIds.filter(id => (id !== 'douyin' || !(config.douyinAccounts?.length)) && !hasCcbagAccount(id)));
    const allIsoOther = only ? isoOtherOnly : getTargets(config).filter(t => !isDouyinTarget(t.id) && (isIsolatedTarget(t.id) || hasCcbagAccount(t.id)) && ALL().includes(baseOf(t.id))).map(t => t.id);
    if (!ids.length && !douyinOnly.length && !allIsoOther.length) throw new Error('没有可打开的平台（都被停用了？）');
    if (ids.length) {
      const p = pluginInfo(), needStore = ids.some(canPublish) && p.source !== 'local' && !p.dir;
      await drv.openDefaultLogin([...(needStore ? [STORE_URL] : []), ...ids.map(i => loginPageFor(i))], { force });
      if (needStore) console.log(`第一步：在专用 Chrome 里的应用商店页面点「添加至 Chrome」，装上麦田发布助手（之后 Chrome 会自动更新它）`);
      console.log(`CCBagB 已打开 ${ids.length} 个平台页面，登录完运行 hub doctor 检查`);
    }
    const dyToOpen = only ? douyinOnly.map(id => resolveDouyinTarget(config, id)) : (config.douyinAccounts?.length ? douyinTargets(config) : []);
    for (const target of dyToOpen) {
      await drv.openTargetLogin(target, [LOGIN_PAGES.douyin], { force });
      console.log(`${target.name}：已在 CCBagB「${shimAccount(target)}」号里打开登录页，扫码登录后运行 hub douyin doctor ${target.accountId}`);
    }
    for (const id of allIsoOther) {
      const target = getTarget(config, id);
      await drv.openTargetLogin(target, [loginPageFor(id)], { force });
      console.log(`${target.name}：已在 CCBagB「${shimAccount(target)}」号里打开登录页，扫码登录后运行 hub doctor --only ${target.id}`);
    }
  }
  else if (cmd === 'metrics-accounts') { SKIP_METRICS = (opt('--skip') || '').split(','); await accountMetricsReport(); }
  else if (cmd === 'traffic-analyze') {
    const res = await runDailyTrafficAi({ db, cfg: config, force: args.includes('--force') });
    if (args.includes('--json')) console.log(JSON.stringify(res, null, 2));
    else if (!res.ok) throw Object.assign(new Error(res.error || 'Muse 总结失败'), { quiet: true });
    else console.log(`${res.skipped ? '今日已有 Muse 总结' : '已生成今日 Muse 总结'}（${res.day}）：${res.report?.headline || ''}`);
  }
  else if (cmd === 'traffic-schedule') {
    const view = trafficScheduleView({ cfg: config });
    if (args.includes('--json')) console.log(JSON.stringify(view, null, 2));
    else {
      console.log(`账号自动采集：${view.enabled ? '已开启' : '未开启'}｜${view.frequency}｜随机窗口 ${view.window}`);
      for (const d of view.days) console.log(`${d.day}  ${d.time}  ${d.done ? `已完成（${d.doneAt}）` : '待执行'}`);
    }
  }
  else if (cmd === 'metrics-login') {
    const { currentAccountTargets } = await import('./account-collect.mjs');
    const target = currentAccountTargets().find(t => t.id === args[1] && ['bilibili', 'douyin', 'xhs'].includes(t.platform));
    if (!target) throw Object.assign(new Error('请选择已启用的 B站、抖音或小红书账号'), { quiet: true });
    try {
      const url = target.platform === 'xhs' ? xhsUrlsForOrigin(getXhsSiteOrigin(target.id, getMeta)).home : '';
      await drv.openTrafficLogin(target, { force: args.includes('--force'), url });
    }
    catch (e) { throw Object.assign(e, { quiet: true }); }
    console.log(`${target.name}：已在 CCBagB「${shimAccount(target)}」号里打开登录页，请在 CCBagB 登录，随后运行 hub metrics-accounts`);
  }
  else if (cmd === 'followers') {
    const groupOpt = opt('--group');
    const only = opt('--only') ? opt('--only').split(',') : (groupOpt ? groupTargetIds(config, groupOpt) : null);
    if (groupOpt && !opt('--only') && (!only || !only.length)) {
      console.log(`分组「${resolveGroup(config, groupOpt).name}」没有开启的平台，跳过粉丝采集`);
    } else {
      await drv.ensure();
      console.log(JSON.stringify(await collectFollowers(only, opt('--skip') ? opt('--skip').split(',') : []), null, 1));
    }
  }
  else if (cmd === 'audience') {
    const { collectAccountAudience } = await import('./account-audience.mjs');
    const only = opt('--only') ? opt('--only').split(',') : null;
    const skip = opt('--skip') ? opt('--skip').split(',') : [];
    const results = await collectAccountAudience({ only, skip, conn: db });
    if (args.includes('--json')) console.log(JSON.stringify(results, null, 2));
    else for (const r of results) console.log(`${r.name}：${r.status}${r.sampleSize != null ? `（粉丝 ${r.sampleSize}）` : ''}${r.reason ? ` - ${r.reason}` : ''}`);
  }
  else if (cmd === 'daemon') await daemon();
  else if (cmd === 'web') { const { startWeb } = await import('./web.mjs'); startWeb(); await new Promise(() => {}); }
  else if (cmd === 'status') {
    const list = args[1] && !args[1].startsWith('--') ? [getEpisode(args[1])].filter(Boolean) : episodes().slice(0, 5);
    if (!list.length) console.log('还没有记录');
    for (const e of list) { console.log(`\n【${e.id}】${e.name}  定时 ${e.schedule || '立即'}\n${table(e.id)}`); if (args.includes('--logs')) console.log(recentLogs(e.id).map(l => `  ${l.ts.slice(11, 19)} ${l.platform} ${l.action} ${l.result}`).join('\n')); }
  } else if (cmd === 'mark') { setTask(args[1], args[2], args[3], (args[4] && !args[4].startsWith('--') ? args[4] : '人工标记'), { url: opt('--url') || undefined }); log(args[1], args[2], 'mark', args[3]); console.log(table(args[1])); }
  else if (cmd === 'notify-test') await notify('发布中控已接通 ✅');
  else console.log('用法：hub login [--only a,b] | doctor [--only a,b] [--quiet] | douyin <list|add|update|remove|import-ccbag|login|doctor> | validate <工程目录> | run <工程目录> [--only a,b] [--douyin 账号] [--force] | status [id] [--logs] | sync <id> | followers [--skip xhs] | metrics [id] [--skip xhs] | metrics-accounts [--skip a,b] | metrics-login <bilibili|douyin[@账号]> | mark <id> <平台> <状态> | submit <id> <instagram|threads|youtube|x> | daemon');
} catch (e) { console.error('出错：' + e.message); if (!e.quiet) await notify(`❌ 发布中控出错：${e.message.slice(0, 300)}${helpTip()}`); code = 1; }
await drv.close(); db.close(); process.exit(code);
