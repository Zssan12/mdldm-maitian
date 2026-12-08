import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const loadWeb = (file) => fs.readFileSync(new URL('../src/web/' + file, import.meta.url), 'utf8');

function makePagesContext(hash = '#/topics', apiHandlers = {}) {
  const mtJs = loadWeb('mt.js');
  const opsJs = loadWeb('ops.js');
  const pageJs = loadWeb('pages.html')
    .match(/<script>([\s\S]*?)<\/script>/)[1]
    .replace(/^load\(\); setInterval[^\n]*/m, '');
  const appEl = { innerHTML: '', querySelectorAll: () => [], querySelector: () => null };
  const ctx = vm.createContext({
    console, Date, Math, Set, Map, Object, Array, Number, String, Boolean, JSON, Intl, URLSearchParams,
    location: { hash, search: '', replace() {} },
    history: { replaceState() {} },
    scrollTo() {},
    setInterval() {}, clearInterval() {}, setTimeout() {}, clearTimeout() {}, addEventListener() {},
    confirm: () => true,
    document: {
      createElement: () => ({ className: '', innerHTML: '', addEventListener() {}, querySelector() { return { addEventListener() {} }; }, querySelectorAll() { return []; } }),
      querySelector: s => s === '#app' ? appEl : null,
      querySelectorAll: () => [],
      getElementById: () => null,
      addEventListener() {},
      body: { append() {} },
    },
    fetch: async (url) => {
      if (apiHandlers[url]) {
        const data = typeof apiHandlers[url] === 'function' ? apiHandlers[url]() : apiHandlers[url];
        return { ok: true, status: 200, json: async () => data };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    },
  });
  vm.runInContext(mtJs, ctx);
  vm.runInContext(opsJs, ctx);
  vm.runInContext(pageJs, ctx);
  return { ctx, appEl };
}

test('mt.js navHTML and lightsHTML reflect #2040 subtraction rules', () => {
  const ctx = vm.createContext({
    console, Date, Math, Set, Object, Array, String, Boolean, Number,
    location: { pathname: '/p', hash: '#/topics' },
    document: { addEventListener() {}, querySelectorAll: () => [], createElement: () => ({ id: '', style: {} }), body: { append() {} } },
    addEventListener() {},
  });
  vm.runInContext(loadWeb('mt.js'), ctx);

  const navOff = ctx.navHTML('topics', false, false);
  assert.match(navOff, /href="\/p#\/remake">复刻<\/a>/);
  assert.match(navOff, /href="\/p#\/groups">账号/);
  assert.match(navOff, /href="\/p#\/records">发布记录<\/a>/);
  assert.doesNotMatch(navOff, />转化<\/a>|>销售<\/a>|>大屏<\/a>|>日历<\/a>|>档案<\/a>/);

  const navOn = ctx.navHTML('convert', false, true);
  assert.match(navOn, /href="\/p#\/convert">转化<\/a>/);

  const healthy = ctx.lightsHTML({ nas: true, chrome: true, login: { bilibili: 'ok' }, platforms: [{ id: 'bilibili', state: 'ok' }] });
  assert.match(healthy, /运行正常 4\/4/);
  assert.match(healthy, /lights-summary/);
  assert.doesNotMatch(healthy, /has-alert/);

  const alerted = ctx.lightsHTML({ nas: false, chrome: true, login: { bilibili: 'out' } });
  assert.match(alerted, /lights has-alert/);
  assert.match(alerted, /项待处理/);
});

test('pages.html collapses breakdown cards, hides offlist trends, merges records and folds group forms', async () => {
  const overview = {
    health: { nas: true, chrome: true, login: { bilibili: 'ok' }, platforms: [] },
    siteOn: false,
    episodes: [{ id: 'ep1', episode: 1, nick: '第1期', name: '首期测试', createdAt: '2026-12-01', covers: [], tasks: [{ platform: 'bilibili', state: 'published', name: 'B站' }], views: 100 }],
    followers: [],
    actions: [],
    feed: [],
    groups: [{ id: 'g1', name: '测试组', topic: '带货', channels: ['#带货'], topics: ['日用'], targets: ['抖音'], slots: [] }],
  };
  const trends = {
    everyMin: 30,
    lastRun: '2026-12-08T04:00:00Z',
    sources: [],
    pool: [],
    config: { enabled: true, pushHours: [9, 18], topics: [] },
    items: [
      { source: 'dy', sourceName: '抖音', itemId: '1', title: '在榜热题', onList: true, rank: 2, minutes: 45 },
      { source: 'dy', sourceName: '抖音', itemId: '2', title: '下榜旧题', onList: false, bestRank: 5 },
    ],
  };
  const bench = {
    everyHours: 6,
    running: false,
    platforms: { douyin: '抖音' },
    accounts: [],
    posts: [],
    remakeTopics: ['带货'],
    breakdowns: [
      { id: 7, url: 'https://v.douyin.com/abc', title: '爆款拆解样本', owner: '某博主', state: 'done', detail: '已拆解', shots: [{ id: 's01' }, { id: 's02' }], sections: [{ title: '机制', body: '前后对比' }], stats: { like: 1200 } },
    ],
  };
  const { ctx, appEl } = makePagesContext('#/topics', {
    '/api/overview': overview,
    '/api/trends': trends,
    '/api/benchmark': bench,
    '/api/groups': { groups: overview.groups, availableAccounts: { douyin: [], xhs: [], bilibili: [] }, configuredChannels: ['#带货'] },
  });

  await vm.runInContext('load()', ctx);
  assert.match(appEl.innerHTML, /在榜热题/);
  assert.doesNotMatch(appEl.innerHTML, /下榜旧题/);
  assert.match(appEl.innerHTML, /显示已下榜 \(1\)/);

  vm.runInContext('trendShowOffList = true', ctx);
  await vm.runInContext('render()', ctx);
  assert.match(appEl.innerHTML, /下榜旧题/);

  ctx.location.hash = '#/bench';
  await vm.runInContext('render()', ctx);
  assert.match(appEl.innerHTML, /bd-card-collapsed/);
  assert.match(appEl.innerHTML, /2 个镜头/);
  assert.match(appEl.innerHTML, /展开明细 ▾/);
  assert.doesNotMatch(appEl.innerHTML, /前后对比/);

  vm.runInContext('bdExpanded[7] = true', ctx);
  await vm.runInContext('render()', ctx);
  assert.match(appEl.innerHTML, /收起明细 ▴/);
  assert.match(appEl.innerHTML, /前后对比/);

  ctx.location.hash = '#/records';
  await vm.runInContext('render()', ctx);
  assert.match(appEl.innerHTML, /列表档案 \(1\)/);
  assert.match(appEl.innerHTML, /排期日历/);
  assert.match(appEl.innerHTML, /首期测试/);

  vm.runInContext('recordsTab = "calendar"', ctx);
  await vm.runInContext('render()', ctx);
  assert.match(appEl.innerHTML, /cal-g/);

  ctx.location.hash = '#/groups';
  await vm.runInContext('render()', ctx);
  assert.match(appEl.innerHTML, /id="group-new-det"/);
  assert.match(appEl.innerHTML, /id="group-edit-det"/);
  assert.doesNotMatch(appEl.innerHTML, /id="group-new-det" open/);
  assert.doesNotMatch(appEl.innerHTML, /id="group-edit-det" open/);
});

test('pages.html system ops collapse when healthy, auto-open on alert, and remake displays red failure banner', async () => {
  const overview = {
    health: { nas: true, chrome: true, login: { bilibili: 'ok' }, platforms: [] },
    siteOn: false,
    episodes: [],
    followers: [],
    actions: [],
    feed: [],
    groups: [],
  };
  const gwHealthy = {
    services: [{ id: 'daemon', name: '守护进程', state: 'ok', lastSuccessAt: '2026-12-08T04:00:00Z' }],
    machines: [{ id: 'mac', name: 'Mac Mini', kind: 'mac', online: true, cpu: 12, memUsed: 8e9, memTotal: 24e9, diskUsed: 100e9, diskTotal: 500e9 }],
    servers: [],
    colab: [],
    roles: [{ name: 'gjiang', display: '大豆包', model: 'gemini', online: true, windows: [] }],
    spend: { at: '2026-12-08T04:00:00Z', colab: [] },
    newapi: { configured: false, alert: false },
  };
  let currentGw = gwHealthy;
  const { ctx, appEl } = makePagesContext('#/system', {
    '/api/overview': overview,
    '/api/gateway': () => currentGw,
    '/api/integrations': { feishu: {}, site: {} },
    '/api/breeze-backend': { default: 'local', choices: { local: '本机' } },
  });

  await vm.runInContext('load()', ctx);
  assert.match(appEl.innerHTML, /id="sys-services" >/);
  assert.doesNotMatch(appEl.innerHTML, /id="sys-services" open/);

  currentGw = {
    ...gwHealthy,
    services: [{ id: 'daemon', name: '守护进程', state: 'bad', error: '进程已退出' }],
    newapi: { configured: true, alert: true, alerts: ['主站余额不足'] },
  };
  await vm.runInContext('render()', ctx);
  assert.match(appEl.innerHTML, /sys-ops-det has-alert" id="sys-services" open/);
  assert.match(appEl.innerHTML, /sys-ops-det has-alert" id="sys-newapi" open/);

  const brokenTask = {
    id: 22,
    projectName: 'levitoblue-test',
    versionLabel: 'V1',
    state: 'failed',
    running: false,
    detail: '非流水线成片已登记，可直接播放',
    created_at: '2026-12-08T02:00:00Z',
    updated_at: '2026-12-08T02:10:00Z',
    files: {},
    stages: [{ key: 'produce', name: '出片合成', status: 'failed', note: '生图连续超时' }],
    shots: [],
    failureBanner: { kind: 'failed', stageKey: 'produce', stageName: '出片合成', reason: '生图连续超时' },
    report: { status: 'ready' },
    completion: { status: 'active', isCompleted: false },
  };
  vm.runInContext('RM = { groups: [], groupDetails: [] }', ctx);
  const cardHtml = vm.runInContext(`rmCard(${JSON.stringify(brokenTask)})`, ctx);
  assert.match(cardHtml, /rm-alert-banner/);
  assert.match(cardHtml, /卡在「出片合成」：/);
  assert.match(cardHtml, /生图连续超时/);
  assert.doesNotMatch(cardHtml, /非流水线成片已登记，可直接播放/);
});

test('autoremake resolveFailureBanner handles both cv2 breakdown failure and zero-candidate timeout cases', async () => {
  const { stageErrorSummary, resolveFailureBanner } = await import('../src/autoremake.mjs');

  const errMsg = stageErrorSummary({
    status: 'failed',
    trace: 'Traceback...\nModuleNotFoundError: No module named \'cv2\'',
  });
  assert.match(errMsg, /No module named 'cv2'/);

  const bdFail = resolveFailureBanner({
    row: { id: 22, state: 'failed', detail: '拆解出错' },
    stages: [
      { key: 'source', name: '取原片', status: 'completed' },
      { key: 'breakdown', name: '拆解', status: 'failed', error: errMsg },
    ],
    currentStage: { key: 'breakdown', name: '拆解', status: 'failed' },
    hasVideo: false,
    runningNow: false,
  });
  assert.equal(bdFail.stageName, '拆解');
  assert.match(bdFail.reason, /cv2/);

  const zeroCandidatesRunning = resolveFailureBanner({
    row: { id: 22, state: 'running', detail: '流水线在跑：生产' },
    stages: [
      { key: 'produce', name: '生产', status: 'running' },
      { key: 'qa', name: '质检', status: 'awaiting_human', note: '' },
    ],
    currentStage: { key: 'produce', name: '生产', status: 'running' },
    hasVideo: false,
    runningNow: true,
    shots: [
      { id: 's06', verdict: 'needs_human' },
      { id: 's07', verdict: 'needs_human' },
    ],
  });
  assert.equal(zeroCandidatesRunning.kind, 'warning_running');
  assert.equal(zeroCandidatesRunning.stageName, '质检');
  assert.match(zeroCandidatesRunning.reason, /2 镜缺少可用候选/);
});
