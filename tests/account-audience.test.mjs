import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

const dir = await mkdtemp(path.join(os.tmpdir(), 'maitian-aud-'));
const configFile = path.join(dir, 'config.json');
const dbFile = path.join(dir, 'test.db');
const lessonsFile = path.join(dir, 'review-lessons.md');
process.env.MAITIAN_CONFIG = configFile;
process.env.MAITIAN_DB = dbFile;
process.env.MAITIAN_LESSONS = lessonsFile;

const cfg = {
  rootPath: dir,
  accountTrafficAuto: true,
  web: { port: 0, key: 'aud-key' },
  disabled: ['channels', 'instagram', 'threads', 'x', 'youtube'],
  douyinAccounts: [
    { id: 'hao4', name: '小商品带货', enabled: true },
    { id: 'jieguang', name: '借光', enabled: true },
  ],
  xhsAccounts: [
    { id: 'hao2', name: '号2', enabled: true },
  ],
  bilibiliAccounts: [
    { id: 'hao2', name: '号2', enabled: true },
  ],
  groups: [
    { id: 'hao4', name: '小商品带货组', topic: '日用百货好物', enabled: true, accounts: { douyin: 'hao4' } },
    { id: 'jieguang', name: '借光组', topic: '历史人文', enabled: true, accounts: { douyin: 'jieguang' } },
  ],
};
await writeFile(configFile, JSON.stringify(cfg));

const { db } = await import('../src/db.mjs');
const { saveAccountVideos } = await import('../src/account-traffic.mjs');
await import('../src/followers.mjs');
const {
  DOUYIN_PORTRAIT_MIN_FANS,
  parseDouyinAudienceSummary,
  parseXhsFansPageText,
  parseBilibiliFanPortrait,
  saveAccountAudience,
  getAccountAudienceView,
  formatAudienceForAi,
} = await import('../src/account-audience.mjs');
const {
  computeTrafficAnalytics,
  formatAnalyticsForAi,
  getAudienceAnalysisSummary,
} = await import('../src/traffic-analytics.mjs');
const { runDailyTrafficAi } = await import('../src/traffic-ai.mjs');
const { reviewAndLearn, weeklyWithMuse } = await import('../src/review.mjs');
const { startWeb } = await import('../src/web.mjs');

test.after(async () => {
  db.close();
  await rm(dir, { recursive: true, force: true });
});

test('抖音、小红书、B站受众画像解析准确区分可用、未达门槛、暂无与未登录错误且绝不编造', () => {
  const dyAvail = parseDouyinAudienceSummary({
    status_code: 0,
    fans_cnt_sum: 1009,
    has_fans_manage_permission: true,
    gender_distribution: [{ count: 33, label: 'male' }, { count: 67, label: 'female' }],
    age_distribution: [
      { count: 14, label: '<23' },
      { count: 16, label: '24-30' },
      { count: 45, label: '31-40' },
      { count: 4, label: '41-50' },
      { count: 21, label: '>50' },
    ],
    city_distribution: [{ count: 15, label: '广东' }, { count: 8, label: '广西' }],
    active_time_range: [{ count: 1, label: '21-22' }, { count: 3, label: '22-23' }],
    active_levels: [{ count: 60, label: '重度' }, { count: 15, label: '低活' }],
    device_brand_distribution: [{ count: 20, label: '苹果' }],
    fans_interest_distribution: [{ count: 28, label: '随拍' }, { count: 19, label: '二次元' }],
    fans_portrait: { like_item_keyword: [{ name: '终极笔记张起灵', value: 50 }] },
  });
  assert.equal(dyAvail.status, 'available');
  assert.equal(dyAvail.sampleSize, 1009);
  assert.deepEqual(dyAvail.gender, [{ key: 'female', label: '女', pct: 67 }, { key: 'male', label: '男', pct: 33 }]);
  assert.equal(dyAvail.age[2].label, '31-40');
  assert.equal(dyAvail.age[2].pct, 45);
  assert.equal(dyAvail.activeHours[0].label, '22-23');
  assert.equal(dyAvail.activeHours[0].isPct, false);
  assert.equal(dyAvail.extra.keywords[0].label, '终极笔记张起灵');

  const dyBelow = parseDouyinAudienceSummary({
    status_code: 0,
    fans_cnt_sum: 6,
    has_fans_manage_permission: false,
    gender_distribution: null,
    age_distribution: null,
    city_distribution: null,
    active_time_range: null,
    fans_interest_distribution: null,
  });
  assert.equal(dyBelow.status, 'below_threshold');
  assert.equal(dyBelow.thresholdMin, DOUYIN_PORTRAIT_MIN_FANS);
  assert.equal(dyBelow.sampleSize, 6);
  assert.equal(dyBelow.gender.length, 0);
  assert.match(dyBelow.reason, /300/);

  const dyAuthErr = parseDouyinAudienceSummary({ status_code: 8 });
  assert.equal(dyAuthErr.status, 'error');

  // 刚过门槛但平台返回全 0 占位分布时（实测 douyin@hao2），不把全 0 当有效占比，仅保留有值的活跃时段与关键词
  const dyZeroAge = parseDouyinAudienceSummary({
    status_code: 0,
    fans_cnt_sum: 547,
    has_fans_manage_permission: true,
    gender_distribution: null,
    age_distribution: [{ count: 0, label: '<23' }, { count: 0, label: '24-30' }],
    active_time_range: [{ count: 3, label: '12-13' }],
    active_levels: [{ count: 0, label: '低活' }],
    fans_portrait: { like_item_keyword: [{ name: '御姐', value: 16 }] },
  });
  assert.equal(dyZeroAge.status, 'available');
  assert.equal(dyZeroAge.age.length, 0);
  assert.equal(dyZeroAge.extra.activeLevels.length, 0);
  assert.equal(dyZeroAge.activeHours.length, 1);
  assert.equal(dyZeroAge.extra.keywords[0].label, '御姐');

  const xhsUnavail = parseXhsFansPageText(`
    创作服务平台
    总粉丝数
    77
    粉丝画像
    性别分布
    暂无数据
    年龄分布
    暂无数据
    兴趣分布
    暂无数据
    地域分布
    暂无数据
    完整地域数据，请去小红书APP-创作中心查看
    粉丝来源
    搜索 75%
    首页推荐 25%
  `);
  assert.equal(xhsUnavail.status, 'unavailable');
  assert.equal(xhsUnavail.sampleSize, 77);
  assert.equal(xhsUnavail.gender.length, 0);
  assert.deepEqual(xhsUnavail.extra.sources, [{ label: '搜索', pct: 75 }, { label: '首页推荐', pct: 25 }]);

  const xhsAvail = parseXhsFansPageText(`
    总粉丝数
    520
    粉丝画像
    性别分布
    女 82.5%
    男 17.5%
    年龄分布
    18-24 44%
    25-34 36%
    兴趣分布
    暂无数据
    地域分布
    广东 18%
    粉丝来源
    首页推荐 60%
  `);
  assert.equal(xhsAvail.status, 'available');
  assert.equal(xhsAvail.gender[0].label, '女');
  assert.equal(xhsAvail.gender[0].pct, 82.5);
  assert.equal(xhsAvail.age[0].label, '18-24');

  const biliEmpty = parseBilibiliFanPortrait({ code: 0, message: 'OK', data: null }, { followers: 0 });
  assert.equal(biliEmpty.status, 'unavailable');
  assert.equal(biliEmpty.sampleSize, 0);

  const biliAvail = parseBilibiliFanPortrait({ code: 0, data: { sex_map: { male: 0.65, female: 0.35 }, age_map: { '18-24': 0.5, '25-30': 0.3 } } }, { followers: 1200 });
  assert.equal(biliAvail.status, 'available');
  assert.deepEqual(biliAvail.gender, [{ key: 'male', label: '男', pct: 65 }, { key: 'female', label: '女', pct: 35 }]);
});

test('受众画像落库保护同日已有有效快照不被临时错误覆盖，并完整联动分析摘要、接口与前端图表', async (t) => {
  db.exec('DELETE FROM account_audience_snapshots; DELETE FROM account_videos; DELETE FROM followers;');
  const nowIso = '2026-12-01T08:00:00.000Z';

  saveAccountVideos(db, 'douyin@hao4', [
    { id: 'h4_1', title: '好物带货样本', url: 'https://www.douyin.com/video/401', publishedAt: '2026-11-28T08:00:00Z', views: 520, likes: 30, comments: 3, favorites: 5, shares: 1 },
  ], nowIso);

  saveAccountAudience(db, 'douyin@hao4', parseDouyinAudienceSummary({
    status_code: 0,
    fans_cnt_sum: 1009,
    has_fans_manage_permission: true,
    gender_distribution: [{ count: 33, label: 'male' }, { count: 67, label: 'female' }],
    age_distribution: [{ count: 14, label: '<23' }, { count: 16, label: '24-30' }, { count: 45, label: '31-40' }, { count: 4, label: '41-50' }, { count: 21, label: '>50' }],
    city_distribution: [{ count: 15, label: '广东' }, { count: 8, label: '广西' }],
    active_time_range: [{ count: 3, label: '22-23' }, { count: 2, label: '20-21' }],
    active_levels: [{ count: 60, label: '重度' }],
    fans_interest_distribution: [{ count: 28, label: '随拍' }],
  }), nowIso);

  // 当天稍后若遇到临时性错误，不得覆盖当天既有有效快照
  const overwriteRes = saveAccountAudience(db, 'douyin@hao4', { status: 'error', reason: '网络超时' }, '2026-12-01T09:00:00.000Z');
  assert.equal(overwriteRes.skippedOverwrite, true);

  saveAccountAudience(db, 'douyin@jieguang', parseDouyinAudienceSummary({
    status_code: 0,
    fans_cnt_sum: 6,
    has_fans_manage_permission: false,
    gender_distribution: null,
  }), nowIso);

  saveAccountAudience(db, 'xhs@hao2', parseXhsFansPageText('总粉丝数\n77\n粉丝画像\n性别分布\n暂无数据\n粉丝来源\n搜索 75%\n首页推荐 25%'), nowIso);

  const view = getAccountAudienceView(db, ['douyin@hao4', 'douyin@jieguang', 'xhs@hao2', 'bilibili@hao2']);
  assert.equal(view.availableCount, 1);
  assert.equal(view.belowThresholdCount, 1);
  assert.equal(view.unavailableCount, 1);
  assert.equal(view.notCollectedCount, 1);

  const aiSummary = getAudienceAnalysisSummary(db, cfg);
  assert.match(aiSummary.text, /受众与粉丝画像/);
  assert.match(aiSummary.text, /女 67\.0% \/ 男 33\.0%/);
  assert.match(aiSummary.text, /31-40 45\.0%/);
  assert.match(aiSummary.text, /未达门槛/);
  assert.match(aiSummary.text, /搜索 75\.0%/);

  const analytics = computeTrafficAnalytics(db, cfg, { now: Date.parse(nowIso) });
  assert.equal(analytics.audience.availableCount, 1);
  assert.ok(analytics.insights.some(i => i.tag === '受众' && i.text.includes('女 67%')));
  const aiCtx = formatAnalyticsForAi(analytics);
  assert.match(aiCtx, /受众与粉丝画像/);
  assert.equal(formatAudienceForAi({ accounts: [] }), '');

  const srv = startWeb();
  t.after(() => srv.close());
  await once(srv, 'listening');
  const base = `http://127.0.0.1:${srv.address().port}`;
  const headers = { cookie: 'mt_key=aud-key' };
  const tr = await fetch(`${base}/api/account-traffic`, { headers }).then(r => r.json());
  assert.equal(tr.analytics.audience.availableCount, 1);

  // 验证前端 pages.html 渲染出受众画像卡片（含性别、年龄柱图及切号展示未达门槛/粉丝来源）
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
  pSandbox.__tr = tr;
  vm.runInContext('O={episodes:[],actions:[]}; accountTraffic=__tr;', pSandbox);

  const htmlDefault = vm.runInContext('vTraffic()', pSandbox);
  assert.match(htmlDefault, /受众与粉丝画像/);
  assert.match(htmlDefault, /性别比例/);
  assert.match(htmlDefault, /年龄分布柱状图/);
  assert.match(htmlDefault, /67\.0%/);
  assert.match(htmlDefault, /广东/);
  assert.match(htmlDefault, /22-23点/);

  vm.runInContext("taAudienceAccount='douyin@jieguang';", pSandbox);
  const htmlBelow = vm.runInContext('vTraffic()', pSandbox);
  assert.match(htmlBelow, /未达门槛/);
  assert.match(htmlBelow, /300/);

  vm.runInContext("taAudienceAccount='xhs@hao2';", pSandbox);
  const htmlXhs = vm.runInContext('vTraffic()', pSandbox);
  assert.match(htmlXhs, /暂无数据/);
  assert.match(htmlXhs, /搜索/);
});

test('Muse 每日总结、单期复盘与周报联动受众画像并通过 askChecked 数字核对', async () => {
  db.exec('DELETE FROM account_audience_snapshots; DELETE FROM account_videos; DELETE FROM followers; DELETE FROM traffic_ai_reports; DELETE FROM episodes; DELETE FROM tasks; DELETE FROM metrics;');
  const nowMs = Date.parse('2026-12-01T08:00:00.000Z');
  const nowIso = new Date(nowMs).toISOString();

  saveAccountVideos(db, 'douyin@hao4', [
    { id: 'h4_1', title: '厨房收纳好物', url: 'https://www.douyin.com/video/401', publishedAt: '2026-11-28T08:00:00Z', views: 520, likes: 30, comments: 3, favorites: 5, shares: 1 },
  ], nowIso);

  saveAccountAudience(db, 'douyin@hao4', parseDouyinAudienceSummary({
    status_code: 0,
    fans_cnt_sum: 1009,
    has_fans_manage_permission: true,
    gender_distribution: [{ count: 33.4, label: 'male' }, { count: 66.6, label: 'female' }],
    age_distribution: [{ count: 14, label: '<23' }, { count: 16, label: '24-30' }, { count: 45, label: '31-40' }, { count: 4, label: '41-50' }, { count: 21, label: '>50' }],
    city_distribution: [{ count: 15, label: '广东' }, { count: 8, label: '广西' }],
    active_time_range: [{ count: 3, label: '22-23' }, { count: 2, label: '20-21' }],
    fans_interest_distribution: [{ count: 28, label: '居家' }],
  }), nowIso);

  saveAccountAudience(db, 'douyin@jieguang', parseDouyinAudienceSummary({
    status_code: 0,
    fans_cnt_sum: 6,
    has_fans_manage_permission: false,
  }), nowIso);

  // 1. 每日总结：prompt 含受众分析引导与画像数据，四舍五入百分比（67% / 33% / 45%）通过 askChecked
  const aiPrompts = [];
  const resDailyOk = await runDailyTrafficAi({
    db,
    cfg,
    force: true,
    now: nowMs,
    lessonsPath: lessonsFile,
    ask: async (prompt) => {
      aiPrompts.push(prompt);
      return JSON.stringify({
        headline: '小商品带货女性粉占 67%，晚间 22-23 点发居家好物更精准',
        diagnosis: 'douyin@hao4 样本 1009 粉，女性 67%、男性 33%，31-40 岁主力占 45%，广东 15%；借光仅 6 粉未达 300 粉门槛。',
        suggestions: [
          { title: '聚焦31-40岁居家选品', target: '抖音 · 小商品带货', action: '选品继续围绕厨房与居家实用好物，22-23 点发布', reason: '女粉 66.6%、31-40 岁占 45%' },
          { title: '补齐受众短板', target: '抖音 · 借光', action: '先稳住基础播放再看画像', reason: '目前仅 6 粉未达门槛' },
          { title: '观察小红书来源', target: '小红书 · 号2', action: '暂不强推画像结论', reason: '暂无画像数据' },
        ],
        watchouts: ['借光受众画像未达 300 粉门槛'],
      });
    },
  });
  assert.equal(resDailyOk.ok, true);
  assert.match(aiPrompts[0], /受众标签准不准/);
  assert.match(aiPrompts[0], /女 66\.6% \/ 男 33\.4%/);

  // 编造数据里不存在的百分比（88%）应被 askChecked 拦截并重问，仍错则报错
  const resDailyBad = await runDailyTrafficAi({
    db,
    cfg,
    force: true,
    now: nowMs,
    lessonsPath: lessonsFile,
    ask: async () => JSON.stringify({
      headline: '女性粉高达 88%',
      diagnosis: '女粉占 88%。',
      suggestions: [{ title: '调选品', target: '全矩阵', action: '调整', reason: '女性 88%' }],
      watchouts: [],
    }),
  });
  assert.equal(resDailyBad.ok, false);
  assert.match(resDailyBad.error, /88/);

  // 2. 单期复盘（review.mjs）：注入对应账号受众摘要并过数字核对
  const epPub = new Date(nowMs - 3 * 864e5).toISOString();
  const epDay = new Date(nowMs + 8 * 3600e3).toISOString().slice(0, 10);
  db.prepare('INSERT INTO episodes (id, episode, name, dir, schedule, created_at) VALUES (?,?,?,?,?,?)')
    .run('ep_aud', 9, '厨房收纳｜第9期', dir, epPub, epPub);
  db.prepare('INSERT INTO tasks (episode_id, platform, state, detail, url, updated_at) VALUES (?,?,?,?,?,?)')
    .run('ep_aud', 'douyin@hao4', 'published', '', 'https://www.douyin.com/video/401', epPub);
  db.prepare('INSERT INTO metrics (episode_id, platform, day, views, likes, comments, favorites, shares) VALUES (?,?,?,?,?,?,?,?)')
    .run('ep_aud', 'douyin@hao4', epDay, 520, 30, 3, 5, 1);

  const epRow = db.prepare('SELECT * FROM episodes WHERE id=?').get('ep_aud');
  const epPrompts = [];
  const epOut = await reviewAndLearn(epRow, 3, {
    cfg,
    ask: async (p) => {
      epPrompts.push(p);
      return JSON.stringify({
        good: ['播放 520，女粉 67%、31-40 岁占 45% 与厨房收纳高度匹配'],
        bad: ['互动率 7.5% 仍有提升空间'],
        next: ['继续在 22-23 点发面向 31-40 岁女性的居家好物'],
      });
    },
  });
  assert.equal(epOut.error, '');
  assert.match(epPrompts[0], /受众与粉丝画像/);
  assert.match(epPrompts[0], /女 66\.6% \/ 男 33\.4%/);
  assert.match(epOut.conclusion, /女粉 67%/);

  // 3. 周报（weeklyWithMuse）：接入各账号受众摘要并过数字核对，同时保持原周报数字排版干净
  const wkPrompts = [];
  const wkOk = await weeklyWithMuse(nowMs, {
    cfg,
    ask: async (p) => {
      wkPrompts.push(p);
      return JSON.stringify({
        comment: '小商品带货女粉占 67%、31-40 岁占 45%，受众标签与日用百货匹配；借光 6 粉暂未解锁画像。',
        next: ['小商品带货继续聚焦 31-40 岁居家百货并在 22-23 点发布'],
      });
    },
  });
  assert.equal(wkOk.error, '');
  assert.match(wkPrompts[0], /受众与粉丝画像/);
  assert.match(wkOk.text, /点评：小商品带货女粉占 67%/);
  assert.doesNotMatch(wkOk.text.split('\n\n点评：')[0], /受众与粉丝画像/);

  const wkBad = await weeklyWithMuse(nowMs, {
    cfg,
    ask: async () => JSON.stringify({ comment: '女粉占 91%', next: ['照旧'] }),
  });
  assert.match(wkBad.error, /91/);
});
