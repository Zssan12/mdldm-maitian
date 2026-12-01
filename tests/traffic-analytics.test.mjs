import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

const dir = await mkdtemp(path.join(os.tmpdir(), 'maitian-ta-'));
const configFile = path.join(dir, 'config.json');
const dbFile = path.join(dir, 'test.db');
const lessonsFile = path.join(dir, 'review-lessons.md');
process.env.MAITIAN_CONFIG = configFile;
process.env.MAITIAN_DB = dbFile;
process.env.MAITIAN_LESSONS = lessonsFile;

const cfg = {
  rootPath: dir,
  accountTrafficAuto: true,
  web: { port: 0, key: 'ta-key' },
  disabled: ['channels', 'instagram', 'threads', 'x', 'youtube'],
  douyinAccounts: [
    { id: 'jieguang', name: '借光', enabled: true },
    { id: 'hao2', name: '号2', enabled: true },
  ],
  xhsAccounts: [
    { id: 'default', name: '默认账号', enabled: true },
    { id: 'hao2', name: '号2', enabled: true },
  ],
  bilibiliAccounts: [
    { id: 'default', name: '默认账号', enabled: true },
    { id: 'hao2', name: '号2', enabled: true },
  ],
  groups: [
    {
      id: 'jieguang',
      name: '借光组',
      topic: '历史人文',
      enabled: true,
      accounts: { douyin: 'jieguang', xhs: 'default', bilibili: 'default' },
      disabledPlatforms: ['xhs', 'bilibili'],
    },
    {
      id: 'hao2',
      name: '小羽毛',
      topic: '宠物萌宠',
      enabled: true,
      accounts: { douyin: 'hao2', xhs: 'hao2', bilibili: 'hao2' },
    },
  ],
};
await writeFile(configFile, JSON.stringify(cfg));

const { db, getMeta, setMeta, upsertEpisode } = await import('../src/db.mjs');
const { saveAccountVideos } = await import('../src/account-traffic.mjs');
await import('../src/followers.mjs');
const { computeTrafficAnalytics, formatAnalyticsForAi } = await import('../src/traffic-analytics.mjs');
const { parseTrafficAiResponse, runDailyTrafficAi, getTrafficAiView } = await import('../src/traffic-ai.mjs');
const { ensureTrafficSchedule, dueTrafficSchedule, runScheduledTrafficCycle, trafficScheduleView } = await import('../src/traffic-schedule.mjs');
const { saveLesson } = await import('../src/review.mjs');
const { startWeb } = await import('../src/web.mjs');

test.after(async () => {
  db.close();
  await rm(dir, { recursive: true, force: true });
});

function seedTrafficData() {
  db.exec('DELETE FROM account_videos; DELETE FROM account_traffic_daily; DELETE FROM account_traffic_state; DELETE FROM followers; DELETE FROM traffic_ai_reports; DELETE FROM meta;');
  const nowIso = '2026-12-01T08:00:00.000Z';
  // douyin@jieguang: 6 mature videos where recent 2 dropped vs earlier 4, plus 1 hit and 1 outlier low
  saveAccountVideos(db, 'douyin@jieguang', [
    { id: 'jg1', title: '爆款<历史>故事', url: 'https://www.douyin.com/video/1', publishedAt: '2026-11-20T08:00:00Z', views: 3000, likes: 300, comments: 20, favorites: 50, shares: 10 },
    { id: 'jg2', title: '中位视频A', url: 'https://www.douyin.com/video/2', publishedAt: '2026-11-21T08:00:00Z', views: 800, likes: 40, comments: 2, favorites: 5, shares: 1 },
    { id: 'jg3', title: '中位视频B', url: 'https://www.douyin.com/video/3', publishedAt: '2026-11-22T08:00:00Z', views: 700, likes: 35, comments: 1, favorites: 4, shares: 0 },
    { id: 'jg4', title: '中位视频C', url: 'https://www.douyin.com/video/4', publishedAt: '2026-11-23T08:00:00Z', views: 600, likes: 25, comments: 1, favorites: 3, shares: 0 },
    { id: 'jg5', title: '近期掉量视频D', url: 'https://www.douyin.com/video/5', publishedAt: '2026-11-27T08:00:00Z', views: 120, likes: 3, comments: 0, favorites: 0, shares: 0 },
    { id: 'jg6', title: '近期掉量视频E', url: 'https://www.douyin.com/video/6', publishedAt: '2026-11-28T08:00:00Z', views: 100, likes: 2, comments: 0, favorites: 0, shares: 0 },
    { id: 'jg7', title: '刚发冷启动新片', url: 'https://www.douyin.com/video/7', publishedAt: '2026-12-01T07:00:00Z', views: 15, likes: 1, comments: 0, favorites: 0, shares: 0 },
  ], nowIso);

  saveAccountVideos(db, 'douyin@hao2', [
    { id: 'h2_1', title: '小黑猫爆款', url: 'https://www.douyin.com/video/21', publishedAt: '2026-11-29T08:00:00Z', views: 1800, likes: 240, comments: 10, favorites: 30, shares: 20 },
  ], nowIso);

  saveAccountVideos(db, 'xhs@hao2', [
    { id: 'xh1', title: '小红书高互动', url: 'https://www.xiaohongshu.com/explore/1', publishedAt: '2026-11-29T08:00:00Z', views: 500, likes: 100, comments: 5, favorites: 25, shares: 2 },
  ], nowIso);

  db.prepare(`INSERT OR REPLACE INTO account_traffic_daily (day, platform, views, videos, collected_at) VALUES
    ('2026-11-29', 'douyin@jieguang', 4800, 6, ?),
    ('2026-11-30', 'douyin@jieguang', 5300, 6, ?),
    ('2026-12-01', 'douyin@jieguang', 5335, 7, ?)`).run(nowIso, nowIso, nowIso);

  db.prepare(`INSERT INTO followers (day, platform, total, gain, loss, source, collected_at) VALUES
    ('2026-11-29', 'douyin@jieguang', 100, null, null, 'live', ?),
    ('2026-12-01', 'douyin@jieguang', 112, null, null, 'live', ?),
    ('2026-11-24', 'xhs@hao2', 20, null, null, 'backfill', ?),
    ('2026-12-01', 'xhs@hao2', 45, null, null, 'live', ?)`).run(nowIso, nowIso, nowIso, nowIso);
}

test('纯代码统计层能算出涨粉、爆款与垫底（排除刚发新片）、掉量异常并支持分组过滤', () => {
  seedTrafficData();
  const now = Date.parse('2026-12-01T08:00:00Z');
  const all = computeTrafficAnalytics(db, cfg, { now });

  assert.equal(all.summary.accountCount, 4);
  assert.equal(all.summary.videoCount, 9);
  assert.equal(all.summary.viewsTotal, 7635);
  assert.equal(all.summary.followersTotal, 157);
  assert.equal(all.summary.followersGainTotal, 37);

  // 爆款第一条是 jg1 (3000 播)
  assert.equal(all.topVideos[0].id, 'jg1');
  assert.ok(all.topVideos[0].medianRatio > 4);

  // 垫底第一条是 jg6 (100 播)，且刚发不到 24h 的 jg7 (15 播) 不被误判为垫底
  assert.equal(all.bottomVideos[0].id, 'jg6');
  assert.ok(all.bottomVideos.every(v => v.id !== 'jg7'));

  // 掉量检出：recent_drop、daily_stall、low_video、以及未采集账号 bilibili@hao2
  assert.ok(all.drops.some(d => d.type === 'recent_drop' && d.targetId === 'douyin@jieguang'));
  assert.ok(all.drops.some(d => d.type === 'daily_stall' && d.targetId === 'douyin@jieguang'));
  assert.ok(all.drops.some(d => d.type === 'low_video' && d.videoId === 'jg6'));
  assert.ok(all.drops.some(d => d.type === 'collect_error' && d.targetId === 'bilibili@hao2'));

  // insights 动态标题已 HTML 转义，不含裸 <历史>
  assert.ok(all.insights.some(i => i.text.includes('&lt;历史&gt;')));
  assert.ok(!all.insights.some(i => i.text.includes('<历史>')));

  // 图表数据集：enriched videos (含 isDrop)、followerSeries、dailySeries、thresholds
  assert.equal(all.videos.length, 9);
  assert.equal(all.videos.find(v => v.id === 'jg6')?.isDrop, true);
  assert.equal(all.videos.find(v => v.id === 'jg7')?.isMature, false);
  assert.equal(all.videos.find(v => v.id === 'jg7')?.isDrop, false);
  assert.ok(all.followerSeries.some(s => s.id === 'douyin@jieguang' && s.pts.length === 2));
  assert.ok(all.dailySeries.some(s => s.id === 'douyin@jieguang' && s.pts.length === 3));
  assert.equal(all.thresholds.minRateViews, 50);

  // 分组筛选：小羽毛组不含 douyin@jieguang
  const hao2 = computeTrafficAnalytics(db, cfg, { groupId: 'hao2', now });
  assert.equal(hao2.accounts.length, 3);
  assert.ok(hao2.accounts.every(a => a.groupId === 'hao2'));
  assert.equal(hao2.summary.viewsTotal, 2300);
  assert.equal(hao2.videos.length, 2);
  assert.ok(hao2.followerSeries.every(s => s.id === 'xhs@hao2'));

  const aiCtx = formatAnalyticsForAi(all);
  assert.match(aiCtx, /爆款<历史>故事/);
  assert.match(aiCtx, /尾部垫底作品/);
});

test('Muse 每日总结能解析 JSON/Markdown、只跑一次、失败不丢旧报告且与单期经验清单共存', async () => {
  seedTrafficData();
  let calls = 0;
  const fakeAsk = async (prompt) => {
    calls++;
    assert.match(prompt, /douyin@jieguang/);
    assert.match(prompt, /尾部垫底作品/);
    return '```json\n' + JSON.stringify({
      headline: '宠物号高互动领跑，借光近期掉量需回调强故事钩子',
      diagnosis: '借光组累计播放最高但近期两期均值下滑；小羽毛抖音单条互动超 16%，可加大更新密度。',
      suggestions: [
        { title: '借光恢复强冲突开头', target: '借光组', action: '下条前 3 秒回归历史人物强冲突事件', reason: '早期强冲突作品达 3000 播，近期仅 100-120' },
        { title: '小羽毛加更短萌宠', target: '小羽毛', action: '围绕黑猫拟人反差再拍 2 条同系列', reason: '单条互动率 16.7%，远高于均值' },
        { title: '补齐 B 站登录采集', target: 'B站·号2', action: '先重登账号再同步，纳入统一对比', reason: '目前无可用数据' },
      ],
      watchouts: ['抖音粉丝历史仅 2 天，暂不按 7 天涨幅下结论'],
    }) + '\n```';
  };

  const now = Date.parse('2026-12-01T08:00:00Z');
  const r1 = await runDailyTrafficAi({ db, cfg, now, ask: fakeAsk, lessonsPath: lessonsFile });
  assert.equal(r1.ok, true);
  assert.equal(r1.skipped, false);
  assert.equal(calls, 1);
  assert.equal(r1.report.suggestions.length, 3);

  // 同一天不重复调用 Muse
  const r2 = await runDailyTrafficAi({ db, cfg, now, ask: fakeAsk, lessonsPath: lessonsFile });
  assert.equal(r2.ok, true);
  assert.equal(r2.skipped, true);
  assert.equal(calls, 1);

  // 失败时保留上次成功结论并记录 lastError
  const rFail = await runDailyTrafficAi({
    db,
    cfg,
    force: true,
    now,
    ask: async () => { throw new Error('MuseBridge timeout'); },
    lessonsPath: lessonsFile,
  });
  assert.equal(rFail.ok, false);
  const viewAfterFail = getTrafficAiView(db);
  assert.equal(viewAfterFail.latest.suggestions.length, 3);
  assert.match(viewAfterFail.lastError, /MuseBridge timeout/);

  // 写入单期复盘经验后，每日流量总结条目仍然保留在 review-lessons.md 里
  upsertEpisode({ id: 'ep1', episode: 1, name: '测试期', dir, schedule: '2026-11-30T10:00:00+08:00' });
  saveLesson({ ep: { id: 'ep1', episode: 1, nick: '测试期' } }, { head: '第 1 期', good: ['好'], bad: ['差'], next: ['继续'] });
  const md = await readFile(lessonsFile, 'utf8');
  assert.match(md, /<!-- ep:ep1 -->/);
  assert.match(md, /<!-- traffic-daily:2026-12-01 -->/);

  // Markdown 回退解析也能兜住非 JSON 回复
  const mdParsed = parseTrafficAiResponse('## 今日结论\n1. 先优化标题\n2. 加强互动\n3. 补齐采集');
  assert.equal(mdParsed.suggestions.length, 3);
});

test('每日随机排期连看 7 天时间不固定不重复，到点后每天只触发 1 次（含账号+粉丝+AI）', async () => {
  db.exec('DELETE FROM meta;');
  const startDay = new Date(2026, 11, 1, 8, 30).getTime(); // 2026-12-01 08:30 local
  const store = ensureTrafficSchedule({ now: startDay, horizonDays: 7, getFn: getMeta, setFn: setMeta });
  const days = Object.values(store).sort((a, b) => a.day.localeCompare(b.day));
  assert.equal(days.length, 7);
  for (let i = 0; i < days.length; i++) {
    assert.ok(days[i].minute >= 9 * 60 && days[i].minute < 21 * 60, `day ${days[i].day} out of window: ${days[i].time}`);
    if (i > 0) assert.notEqual(days[i].minute, days[i - 1].minute, 'consecutive days must not share the exact same minute');
  }
  // 连续多天应有分布差异（并非固定同一分钟）
  assert.ok(new Set(days.map(d => d.time)).size >= 3);

  const todaySlot = store['2026-12-01'];
  const beforeMs = new Date(2026, 11, 1, Math.floor((todaySlot.minute - 1) / 60), (todaySlot.minute - 1) % 60).getTime();
  assert.equal(dueTrafficSchedule({ now: beforeMs, getFn: getMeta, setFn: setMeta }), null);

  const atMs = new Date(2026, 11, 1, Math.floor(todaySlot.minute / 60), todaySlot.minute % 60).getTime();
  let accCalls = 0, flCalls = 0, aiCalls = 0;
  const ran = await runScheduledTrafficCycle({
    now: atMs,
    cfg,
    getFn: getMeta,
    setFn: setMeta,
    collectAccounts: async () => { accCalls++; },
    collectFollowersFn: async () => { flCalls++; },
    evaluateAlertsFn: async () => {},
    syncBoardFn: async () => {},
    runAiFn: async () => { aiCalls++; return { ok: true }; },
  });
  assert.ok(ran);
  assert.equal(ran.accountsOk, true);
  assert.equal(ran.followersOk, true);
  assert.equal(ran.aiOk, true);
  assert.equal(accCalls, 1);
  assert.equal(flCalls, 1);
  assert.equal(aiCalls, 1);

  // 同一天 5 分钟后再巡检绝不重复执行
  const laterMs = atMs + 5 * 60000;
  const ran2 = await runScheduledTrafficCycle({
    now: laterMs,
    cfg,
    getFn: getMeta,
    setFn: setMeta,
    collectAccounts: async () => { accCalls++; },
    collectFollowersFn: async () => { flCalls++; },
    runAiFn: async () => { aiCalls++; return { ok: true }; },
  });
  assert.equal(ran2, null);
  assert.equal(accCalls, 1);
  assert.equal(flCalls, 1);
  assert.equal(aiCalls, 1);

  const schedView = trafficScheduleView({ now: atMs, cfg, getFn: getMeta, setFn: setMeta });
  assert.equal(schedView.enabled, true);
  assert.equal(schedView.todayDone, true);
  assert.equal(schedView.days.length, 7);
});

test('Web API 与大屏/流量页前端渲染正常输出统计、Muse 3 条建议和随机排期', async (t) => {
  seedTrafficData();
  await runDailyTrafficAi({
    db,
    cfg,
    now: Date.parse('2026-12-01T08:00:00Z'),
    ask: async () => JSON.stringify({
      headline: '宠物号高互动领跑，借光需恢复故事钩子',
      diagnosis: '借光总播放高但近期下滑；小羽毛互动优秀。',
      suggestions: [
        { title: '补强前3秒钩子', target: '借光组', action: '回到历史强冲突开场', reason: '早期达 3000 播' },
        { title: '黑猫系列加更', target: '小羽毛', action: '多拍日常反差', reason: '互动 16.7%' },
        { title: '登录 B 站子号', target: 'B站·号2', action: '补登并采集', reason: '暂无数据' },
      ],
      watchouts: ['抖音粉丝历史不足 7 天'],
    }),
    lessonsPath: lessonsFile,
  });

  const srv = startWeb();
  t.after(() => srv.close());
  await once(srv, 'listening');
  const base = `http://127.0.0.1:${srv.address().port}`;
  const headers = { cookie: 'mt_key=ta-key' };

  const ov = await fetch(`${base}/api/overview`, { headers }).then(r => r.json());
  assert.ok(ov.trafficAnalytics);
  assert.ok(ov.trafficAnalytics.insights.length >= 2);
  assert.equal(ov.trafficAnalytics.ai.latest.suggestions.length, 3);
  assert.equal(ov.trafficAnalytics.schedule.enabled, true);

  const tr = await fetch(`${base}/api/account-traffic?group=hao2`, { headers }).then(r => r.json());
  assert.equal(tr.analytics.groupId, 'hao2');
  assert.equal(tr.analytics.accounts.length, 3);
  assert.equal(tr.ai.latest.suggestions.length, 3);
  assert.equal(tr.schedule.days.length, 7);

  // 验证 board.html 在 0 发布工程时展示 Muse + 账号统计结论
  const boardHtml = await readFile(new URL('../src/web/board.html', import.meta.url), 'utf8');
  const boardHelpers = boardHtml.slice(boardHtml.indexOf('const epAt ='), boardHtml.indexOf('function heroHTML('));
  const esc = v => String(v ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
  const boardSandbox = {
    O: ov, F: {}, PL: ['douyin@jieguang'], FANP: ['douyin@jieguang'], PN: { 'douyin@jieguang': '抖音 · 借光' },
    Date, esc, fmt: n => n == null ? '–' : String(Math.round(n)), kfmt: n => String(n), sgn: n => String(n),
    pad: n => String(n).padStart(2, '0'), pct: () => '0%', M: () => null, inter: () => 0,
    dayStr: d => d.toISOString().slice(0, 10),
    daysBack: () => ['2026-11-29', '2026-11-30', '2026-12-01'],
  };
  const bApi = vm.runInNewContext(boardHelpers + '; ({ insights })', boardSandbox);
  const insHtml = bApi.insights(null, null);
  assert.match(insHtml, /Muse/);
  assert.match(insHtml, /宠物号高互动领跑/);
  assert.match(insHtml, /涨粉|爆款/);

  // 验证 pages.html 流量页展示 Muse 建议、头尾榜、掉量检查和排期
  const pagesHtml = await readFile(new URL('../src/web/pages.html', import.meta.url), 'utf8');
  const pagesScript = pagesHtml.match(/<script>([\s\S]*?)<\/script>/)[1].replace(/\nload\(\);[^\n]*$/m, '');
  const pSandbox = {
    document: { addEventListener() {} }, addEventListener() {},
    esc, sum: (rows, k) => rows.reduce((n, r) => n + (r[k] || 0), 0), when: s => s || '',
    fmt: n => n == null ? '–' : String(n), safeUrl: u => /^https:\/\//.test(u) ? esc(u) : '',
    logo: () => '', PL: [], PN: {}, pct: () => '–',
  };
  vm.createContext(pSandbox);
  vm.runInContext(pagesScript, pSandbox);
  const trAll = await fetch(`${base}/api/account-traffic`, { headers }).then(r => r.json());
  pSandbox.__trAll = trAll;
  vm.runInContext('O={episodes:[],actions:[]}; accountTraffic=__trAll;', pSandbox);
  const trafficHtml = vm.runInContext('vTraffic()', pSandbox);
  assert.match(trafficHtml, /Muse 每日总结/);
  assert.match(trafficHtml, /补强前3秒钩子/);
  assert.match(trafficHtml, /爆款 \/ 高表现作品/);
  assert.match(trafficHtml, /垫底 \/ 需复盘作品/);
  assert.match(trafficHtml, /掉量与异常检查/);
  assert.match(trafficHtml, /自动采集：<b>已开启<\/b>/);
  assert.match(trafficHtml, /账号横向对比/);
  assert.match(trafficHtml, /作品播放 × 互动四象限/);
  assert.match(trafficHtml, /作品起量与掉量走势/);
  assert.match(trafficHtml, /粉丝与累计播放走势/);
  assert.match(trafficHtml, /<svg class="ta-svg"/);
  assert.match(trafficHtml, /ta-collapse/);
  // 切换柱图维度、散点极小样本开关、全部对比、累计播放走势 tab 均可正常渲染
  vm.runInContext("taBarMetric='engagementRate'; taScatterHideTiny=false; taTrendAccount='all'; taGrowthTab='views';", pSandbox);
  const switchedHtml = vm.runInContext('vTraffic()', pSandbox);
  assert.match(switchedHtml, /各号中位数 100%/);
  assert.match(switchedHtml, /已含 &lt;50 播样本/);
});

test('作品留存指标落库保留老片历史、不造假缺失字段、接入钩子vs中段诊断及前端图表渲染', async () => {
  db.exec('DELETE FROM account_videos; DELETE FROM account_traffic_daily; DELETE FROM account_traffic_state; DELETE FROM followers; DELETE FROM traffic_ai_reports; DELETE FROM meta;');
  const t1 = '2026-11-30T08:00:00.000Z';
  const t2 = '2026-12-01T08:00:00.000Z';
  // 初次写入：1 条完整留存（开头留人但中段流失），1 条高 2s 跳出，1 条缺失留存字段（不造假）
  saveAccountVideos(db, 'douyin@jieguang', [
    {
      id: 'ret1', title: '霍去病开头稳中段掉', url: 'https://www.douyin.com/video/101', publishedAt: '2026-11-20T08:00:00Z',
      views: 990, likes: 40, comments: 4, favorites: 3, shares: 0,
      bounceRate2s: 0.3218, completionRate5s: 0.4024, completionRate: 0.059, avgViewSec: 11.19, durationSec: 37.3,
    },
    {
      id: 'ret2', title: '李白前2秒跳出高', url: 'https://www.douyin.com/video/102', publishedAt: '2026-11-29T08:00:00Z',
      views: 301, likes: 2, comments: 0, favorites: 0, shares: 0,
      bounceRate2s: 0.4689, completionRate5s: 0.3503, completionRate: 0.0227, avgViewSec: 7.0, durationSec: 68.6,
    },
    {
      id: 'ret3', title: '缺留存字段作品', url: 'https://www.douyin.com/video/103', publishedAt: '2026-12-01T06:00:00Z',
      views: 120, likes: 3, comments: 0, favorites: 0, shares: 0,
    },
  ], t1);

  // 次日仅刷新基础播放（或老片跳过留存未带 ret1 的留存字段），原 ret1 留存与采集时间必须保留、ret3 仍保持 null
  saveAccountVideos(db, 'douyin@jieguang', [
    { id: 'ret1', title: '霍去病开头稳中段掉', url: 'https://www.douyin.com/video/101', publishedAt: '2026-11-20T08:00:00Z', views: 1020, likes: 42, comments: 4, favorites: 3, shares: 0 },
    { id: 'ret2', title: '李白前2秒跳出高', url: 'https://www.douyin.com/video/102', publishedAt: '2026-11-29T08:00:00Z', views: 320, likes: 3, comments: 0, favorites: 0, shares: 0, bounceRate2s: 0.45, completionRate5s: 0.36, completionRate: 0.025, avgViewSec: 7.2, durationSec: 68.6 },
    { id: 'ret3', title: '缺留存字段作品', url: 'https://www.douyin.com/video/103', publishedAt: '2026-12-01T06:00:00Z', views: 130, likes: 3, comments: 0, favorites: 0, shares: 0 },
  ], t2);

  saveAccountVideos(db, 'xhs@hao2', [
    { id: 'xhs1', title: '小红书无留存', url: 'https://www.xiaohongshu.com/explore/99', publishedAt: '2026-11-30T08:00:00Z', views: 500, likes: 50, comments: 5, favorites: 10, shares: 1 },
  ], t2);

  const analytics = computeTrafficAnalytics(db, cfg, { now: Date.parse(t2) });
  assert.equal(analytics.summary.retentionVideoCount, 2);
  const ret1 = analytics.videos.find(v => v.id === 'ret1');
  const ret2 = analytics.videos.find(v => v.id === 'ret2');
  const ret3 = analytics.videos.find(v => v.id === 'ret3');
  const xhs1 = analytics.videos.find(v => v.id === 'xhs1');
  assert.ok(Math.abs(ret1.bounceRate2s - 0.3218) < 1e-6);
  assert.equal(ret1.retentionCollectedAt, t1);
  assert.equal(ret1.retentionDiagnosis.label, '开头留人·中段流失');
  assert.equal(ret2.retentionDiagnosis.label, '开头与中段双弱');
  assert.equal(ret3.bounceRate2s, null);
  assert.equal(ret3.retentionCollectedAt, null);
  assert.equal(xhs1.bounceRate2s, null);

  assert.ok(analytics.insights.some(i => i.tag === '留存' && i.text.includes('2s跳出')));
  const aiCtx = formatAnalyticsForAi(analytics);
  assert.match(aiCtx, /作品留存诊断：开头钩子（2s跳出）vs 中段节奏（完播\/均播）/);
  assert.match(aiCtx, /2s跳出 32\.2%/);
  assert.match(aiCtx, /留存：暂无/);

  // 验证前端 pages.html 留存矩阵与漏斗对比视图均可正常渲染
  const pagesHtml = await readFile(new URL('../src/web/pages.html', import.meta.url), 'utf8');
  const pagesScript = pagesHtml.match(/<script>([\s\S]*?)<\/script>/)[1].replace(/\nload\(\);[^\n]*$/m, '');
  const esc = v => String(v ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
  const pSandbox = {
    document: { addEventListener() {} }, addEventListener() {},
    esc, sum: (rows, k) => rows.reduce((n, r) => n + (r[k] || 0), 0), when: s => s || '',
    fmt: n => n == null ? '–' : String(n), safeUrl: u => /^https:\/\//.test(u) ? esc(u) : '',
    logo: () => '', PL: [], PN: {}, pct: () => '–',
  };
  vm.createContext(pSandbox);
  vm.runInContext(pagesScript, pSandbox);
  pSandbox.__tr = {
    videos: analytics.videos,
    accounts: analytics.accounts.map(a => ({ id: a.id, platform: a.platform, name: a.name })),
    statuses: analytics.accounts.map(a => ({ id: a.id, syncedAt: t2, count: a.videoCount, error: '' })),
    history: [], groups: [], direct: true, analytics, ai: null, schedule: null,
  };
  vm.runInContext('O={episodes:[],actions:[]}; accountTraffic=__tr;', pSandbox);
  const matrixHtml = vm.runInContext('vTraffic()', pSandbox);
  assert.match(matrixHtml, /作品留存与钩子诊断/);
  assert.match(matrixHtml, /钩子强 · 节奏稳/);
  assert.match(matrixHtml, /开头留人 · 改中段节奏/);

  vm.runInContext("taRetentionMode='bars'; taBarMetric='completionRate';", pSandbox);
  const barsHtml = vm.runInContext('vTraffic()', pSandbox);
  assert.match(barsHtml, /ta-ret-bars/);
  assert.match(barsHtml, /霍去病开头稳中段掉/);
});
