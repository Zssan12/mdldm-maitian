// 发布大屏总览、期数详情、预检、封面/截图、复盘与动作执行路由
import fs from 'node:fs';
import path from 'node:path';
import { db, NAMES, episodes, getEpisode, getMeta } from './db.mjs';
import { config, CFG } from './feishu.mjs';
import { computeTrafficAnalytics } from './traffic-analytics.mjs';
import { getTrafficAiView } from './traffic-ai.mjs';
import { trafficScheduleView } from './traffic-schedule.mjs';
import { SITE, matchesSiteData } from './site.mjs';
import { learnOn, learnUrl } from './learn.mjs';
import { buildSalesSummary, salesDateRange } from './sales.mjs';
import { reviewAndLearn, ageNow } from './review.mjs';
import { notifyAsMuse } from './muse-review.mjs';
import { getTargets } from './targets.mjs';
import { buildGroupViews, groupsOf, groupTargetIds } from './groups.mjs';
import { collectMuseAccountsStatus } from './muse-status.mjs';
import { checkProject } from './preflight.mjs';
import { send, readJson } from './http-utils.mjs';
import {
  ROOT_DIR,
  nameOf,
  validActionTarget,
  loginSwitchConflict,
  platformList,
  accessUrls,
  episodeView,
  feed,
  chromeUp,
  thumb,
  spawnHubAction,
  readEpisodeProject,
} from './web-views.mjs';

const reviewing = new Set();   // 正在等 Muse 写结论的期

export async function handlePublishRoutes(req, res, u, ctx) {
  if (u.pathname === '/api/overview') {
    const salesOnly = !!SITE?.salesOnly, salesNow = Date.now(), range = salesOnly && salesDateRange(salesNow);
    const readable = matchesSiteData(getMeta('siteShopName'));
    const siteDays = !readable ? [] : salesOnly
      ? db.prepare('SELECT * FROM site_daily WHERE day>=? AND day<=? ORDER BY day').all(range.start, range.today)
      : db.prepare('SELECT * FROM site_daily ORDER BY day').all();
    const sales = salesOnly ? buildSalesSummary({
      days: siteDays, now: salesNow,
      orders: readable ? db.prepare('SELECT id,title,amount,status,time,kind FROM site_orders ORDER BY time DESC,id DESC LIMIT 10').all() : [],
      syncedAt: readable && getMeta('siteLiveSyncedAt'), ordersSyncedAt: readable && getMeta('siteOrdersSyncedAt'),
      error: getMeta('siteError'), ordersError: getMeta('siteOrdersError'),
    }) : null;
    const episodeRows = episodes().sort((a, b) => (b.episode || 0) - (a.episode || 0)).map(e => episodeView(e));
    const platHealth = platformList();
    const followerRows = db.prepare("SELECT day, platform, total, gain, loss, source FROM followers WHERE day >= date('now','localtime','-40 day') ORDER BY day").all();
    const accountVideos = db.prepare('SELECT platform, views FROM account_videos WHERE active=1').all();
    const accountStatuses = db.prepare('SELECT platform AS id, synced_at AS syncedAt, count, error FROM account_traffic_state').all();
    const gv = buildGroupViews(config, { platformHealth: platHealth, followers: followerRows, accountStatuses, accountVideos });
    let liveCfg = config;
    try { liveCfg = JSON.parse(fs.readFileSync(CFG, 'utf8')); } catch {}
    const ta = computeTrafficAnalytics(db, liveCfg);
    const trafficAnalytics = {
      summary: ta.summary,
      insights: ta.insights,
      ai: getTrafficAiView(db),
      schedule: trafficScheduleView({ cfg: liveCfg }),
    };
    const [chromeIsUp, muse] = await Promise.all([
      chromeUp(),
      config.muse?.enabled === false ? null : collectMuseAccountsStatus(config).catch(() => null),
    ]);
    send(res, 200, {
      name: config.name || 'z家', siteOn: !!SITE, siteSalesOnly: salesOnly,
      siteSyncedAt: SITE ? getMeta('siteSyncedAt') : '', siteError: SITE ? getMeta('siteError') : '',
      learn: learnOn(config) ? learnUrl('maitian-board') : '', siteName: SITE ? SITE.name : '',
      siteLogo: !!(SITE && config.site.logo), board: config.board && config.board.url, driver: config.driver,
      episodes: episodeRows, actions: ctx.actions.slice(-8).reverse(),
      groups: gv.groups, ungroupedTargets: gv.ungrouped, accessUrls: accessUrls(ctx.W), muse,
      trafficAnalytics,
      site: {
        days: siteDays,
        channels: readable && !salesOnly ? db.prepare('SELECT * FROM site_channels ORDER BY revenue DESC').all() : [],
        campaigns: readable && !salesOnly ? db.prepare('SELECT * FROM site_campaigns ORDER BY reg DESC').all() : [],
        campaignsOn: SITE && !salesOnly && getMeta('siteCampaigns') === 'on',
        ...(sales && { sales }),
      },
      metrics: db.prepare('SELECT day, episode_id, platform, views, likes, comments, favorites, shares FROM metrics ORDER BY day').all(),
      followers: followerRows,
      samples: db.prepare('SELECT ts, episode_id, platform, views FROM samples ORDER BY ts').all(),
      feed: feed(),
      health: { nas: fs.existsSync(config.rootPath), chrome: chromeIsUp, metricsDay: getMeta('metricsDay') || '', doctorDay: getMeta('doctorDay') || '', platforms: platHealth },
      now: new Date().toISOString(),
    });
    return true;
  }

  if (u.pathname === '/site-logo') {
    const f = SITE && config.site.logo && path.resolve(ROOT_DIR, config.site.logo);
    if (f && fs.existsSync(f)) send(res, 200, fs.readFileSync(f), /\.svg$/.test(f) ? 'image/svg+xml' : /\.jpe?g$/.test(f) ? 'image/jpeg' : 'image/png', { 'cache-control': 'max-age=3600' });
    else send(res, 404, '');
    return true;
  }

  if (u.pathname === '/api/episode') {
    const ep = getEpisode(u.searchParams.get('id'));
    send(res, ep ? 200 : 404, ep ? episodeView(ep, true) : { error: '没有这一期' });
    return true;
  }

  if (u.pathname === '/api/preflight') {
    const ep = getEpisode(u.searchParams.get('id'));
    if (!ep) { send(res, 404, { error: '没有这一期' }); return true; }
    if (!readEpisodeProject(ep.dir)) { send(res, 200, { ok: true, platforms: [], videos: {}, fixable: [], note: '读不到工程目录' }); return true; }
    try { send(res, 200, await checkProject(ep.dir)); }
    catch (e) { send(res, 200, { ok: false, platforms: [], videos: {}, fixable: [], note: '体检没跑成：' + e.message }); }
    return true;
  }

  if (u.pathname === '/cover' || u.pathname === '/shot') {
    const ep = getEpisode(u.searchParams.get('id'));
    if (!ep) { send(res, 404, ''); return true; }
    let f;
    if (u.pathname === '/shot') {
      f = path.join(ep.dir, '发布档案', `${(u.searchParams.get('p') || '').replace(/[^a-zA-Z0-9_@-]/g, '')}.jpg`);
    } else {
      const pj = readEpisodeProject(ep.dir) || {};
      const rel = (pj.covers || {})[u.searchParams.get('k') || '4x3'] || Object.values(pj.covers || {})[0];
      f = rel && path.join(ep.dir, rel);
    }
    if (!f || !f.startsWith(ep.dir) || !fs.existsSync(f)) { send(res, 404, ''); return true; }
    if (!u.searchParams.get('full') && !/\.svg$/.test(f)) {
      const t = thumb(f, Math.min(1600, +u.searchParams.get('w') || 720));
      if (t) { send(res, 200, fs.readFileSync(t), 'image/jpeg', { 'cache-control': 'max-age=3600' }); return true; }
    }
    send(res, 200, fs.readFileSync(f), /\.png$/.test(f) ? 'image/png' : /\.svg$/.test(f) ? 'image/svg+xml' : 'image/jpeg', { 'cache-control': 'max-age=300' });
    return true;
  }

  if (u.pathname === '/api/review' && req.method === 'POST') {
    const a = await readJson(req), ep = a.id && getEpisode(a.id);
    if (!ep) { send(res, 404, { error: '没有这一期' }); return true; }
    // 结论要等 Muse，可能排队：先回网页，写好了由 Muse 发到频道
    if (reviewing.has(ep.id)) { send(res, 409, { error: '这一期正在等 Muse 写复盘' }); return true; }
    reviewing.add(ep.id);
    reviewAndLearn(ep, ageNow(ep)).then(out => notifyAsMuse(out.text)).catch(e => console.error('一键复盘出错：' + e.message)).finally(() => reviewing.delete(ep.id));
    send(res, 200, { ok: true, pending: true });
    return true;
  }

  if (u.pathname === '/api/action' && req.method === 'POST') {
    let a;
    try { a = await readJson(req, { strict: true }); }
    catch { send(res, 400, { error: '请求格式不对' }); return true; }
    const validGroup = a.group && groupsOf(config).some(g => g.enabled && !g.removed && g.id === a.group) ? a.group : null;
    const map = {
      sync: ['sync', a.id], metrics: a.id ? ['metrics', a.id] : ['metrics'],
      doctor: ['doctor', ...(a.platform && validActionTarget(a.platform) ? ['--only', a.platform, '--quiet'] : validGroup ? ['--group', validGroup, '--quiet'] : ['--notify'])],
      board: ['board'], followers: ['followers'],
      login: ['login', ...(a.platform && validActionTarget(a.platform) ? ['--only', a.platform] : validGroup ? ['--group', validGroup] : []), ...(a.force ? ['--force'] : [])],
      mark: ['mark', a.id, a.platform, a.state, a.note || '在z家里标记', ...(a.url ? ['--url', a.url] : [])],
      'preflight-fix': ['preflight', a.id, '--fix'],
    };
    const argv = map[a.type];
    if (!argv || argv.some(x => x === undefined || x === null || x === '')) { send(res, 400, { error: '不支持的操作' }); return true; }
    if (a.type === 'preflight-fix' && !getEpisode(a.id)) { send(res, 404, { error: '没有这一期' }); return true; }
    if (a.type === 'mark' && (a.state !== 'published' || !getEpisode(a.id) || (!NAMES[a.platform] && !validActionTarget(a.platform)))) { send(res, 400, { error: '状态不对' }); return true; }
    if (a.type === 'login' && !a.force) {
      const targetIds = a.platform && validActionTarget(a.platform) ? [a.platform] : validGroup ? groupTargetIds(config, validGroup) : getTargets(config).map(t => t.id);
      const conflict = loginSwitchConflict(targetIds, ctx.actions);
      if (conflict) { send(res, 409, conflict); return true; }
    }
    if (ctx.actions.some(x => !x.done && x.type !== 'mark') && !['mark', 'login'].includes(a.type)) {
      send(res, 409, { error: '上一个操作还在跑，等它结束' });
      return true;
    }
    const labelSuffix = a.platform ? ` · ${nameOf(a.platform)}` : validGroup ? ` · 分组 ${validGroup}` : '';
    const rec = {
      type: a.type, platform: a.platform && validActionTarget(a.platform) ? a.platform : '', group: validGroup || '',
      label: { sync: '取链接', metrics: '采流量', doctor: '体检', board: `同步${SITE ? SITE.name : '知识站'}数据`, followers: '采粉丝', mark: '标记状态', login: '打开登录页', retry: '重跑平台', 'preflight-fix': '转合规版' }[a.type] + labelSuffix,
      startedAt: new Date().toISOString(), done: false, ok: null, tail: '',
    };
    spawnHubAction(ctx.actions, rec, argv);
    send(res, 200, { ok: true });
    return true;
  }

  return false;
}
