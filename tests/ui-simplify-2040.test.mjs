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
    machines: [
      { id: 'mac', name: 'Mac Mini', kind: 'mac', online: true, cpu: 12, memUsed: 8e9, memTotal: 24e9, diskUsed: 100e9, diskTotal: 500e9 },
      { id: 'mbp', name: 'MacBook Pro', kind: 'mac', online: false, note: '机器睡了' },
      { id: 'au', name: '澳洲 Mac mini', kind: 'mac', online: true, cpu: 3, memUsed: 4e9, memTotal: 16e9, diskUsed: 50e9, diskTotal: 250e9 },
      { id: 'win', name: 'Win3060 笔记本', kind: 'win', online: true, memUsed: 12e9, memTotal: 32e9, diskUsed: 400e9, diskTotal: 900e9 },
    ],
    servers: [{ id: 'rak', name: 'Raksmart', kind: 'server', online: true, cpu: 2, memUsed: 1e9, memTotal: 4e9, diskUsed: 10e9, diskTotal: 50e9 }],
    roles: [
      { name: 'cjiang', display: 'C酱', model: 'claude-opus-5-5', online: true, busy: false, windows: [{ label: '5h', left: 88, resetIn: 3600 }, { label: '周', left: 72, resetIn: 86400 }], quotaStatus: 'ok' },
      { name: 'gge', display: 'G哥', model: 'gpt-6.1', online: true, busy: true, windows: [], quotaStatus: 'unsupported' },
    ],
    newapi: { configured: true, alert: true, alerts: ['主站余额不足'] },
  };
  await vm.runInContext('render()', ctx);
  assert.match(appEl.innerHTML, /sys-ops-det has-alert" id="sys-services" open/);
  assert.match(appEl.innerHTML, /sys-ops-det has-alert" id="sys-newapi" open/);
  assert.doesNotMatch(appEl.innerHTML, /id="sys-machines"[^>]*\bopen\b/);
  const sysHtml = appEl.innerHTML;
  assert.ok(sysHtml.indexOf('id="muse-accounts"') < sysHtml.indexOf('id="sys-newapi"'));
  assert.ok(sysHtml.indexOf('id="sys-newapi"') < sysHtml.indexOf('id="sys-quota"'));
  assert.ok(sysHtml.indexOf('id="sys-quota"') < sysHtml.indexOf('id="sys-services"'));
  assert.ok(sysHtml.indexOf('最近动态') < sysHtml.indexOf('id="sys-machines"'));
  assert.match(sysHtml, /5h 额度/);
  assert.match(sysHtml, /周额度/);
  assert.match(sysHtml, /Raksmart/);
  assert.doesNotMatch(sysHtml, /Win3060 笔记本/);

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

test('home.html places newapi under Muse, integrates roles into bar-only AI quota, and collapses machines at bottom', () => {
  const mtJs = loadWeb('mt.js');
  const opsJs = loadWeb('ops.js');
  const homeScripts = [...loadWeb('home.html').matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)]
    .map(m => m[1])
    .filter(Boolean)
    .join('\n')
    .replace(/^load\(\); setInterval[^\n]*/m, '');
  const appEl = { innerHTML: '', querySelectorAll: () => [], querySelector: () => null };
  const ctx = vm.createContext({
    console, Date, Math, Set, Map, Object, Array, Number, String, Boolean, JSON, Intl, URLSearchParams,
    location: { pathname: '/home', hash: '', search: '' },
    localStorage: { getItem: () => null, setItem() {} },
    setInterval() {}, clearInterval() {}, setTimeout() {}, clearTimeout() {}, addEventListener() {},
    fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    api: async () => ({}),
    museInviteBtn: () => '',
    document: {
      createElement: () => ({ className: '', innerHTML: '', addEventListener() {}, querySelector() { return { addEventListener() {} }; }, querySelectorAll() { return []; } }),
      querySelector: s => s === '#app' ? appEl : null,
      querySelectorAll: () => [],
      addEventListener() {},
      body: { append() {} },
    },
  });
  vm.runInContext(mtJs + '\n' + opsJs + '\n' + homeScripts, ctx);
  const oData = { health: { nas: true, chrome: true, login: {}, platforms: [] }, episodes: [], followers: [], groups: [] };
  const kData = { todo: 0, done: 10, stuck: 0, columns: { doing: [] } };
  const gData = {
    at: '2026-12-08T05:00:00Z',
    services: [],
    machines: [
      { name: 'Mac mini', kind: 'mac', online: true, cpu: 20, memUsed: 8e9, memTotal: 24e9, diskUsed: 100e9, diskTotal: 500e9 },
      { name: 'MacBook Pro', kind: 'mac', online: false, note: '睡了' },
      { name: '澳洲 Mac mini', kind: 'mac', online: true, cpu: 3, memUsed: 4e9, memTotal: 16e9, diskUsed: 50e9, diskTotal: 250e9 },
      { name: 'Win3060 笔记本', kind: 'win', online: true, memUsed: 12e9, memTotal: 32e9, diskUsed: 400e9, diskTotal: 900e9 },
    ],
    servers: [{ name: 'Raksmart', kind: 'server', online: true, cpu: 2, memUsed: 1e9, memTotal: 4e9, diskUsed: 10e9, diskTotal: 50e9 }],
    colab: [],
    museJobs: { ok: true, running: [], queued: [], today: { videos: 0, failed: 0 } },
    museQuota: [],
    roles: [
      { name: 'cjiang', display: 'C酱', model: 'claude-opus-5-5', online: true, busy: true, task: '审稿', windows: [{ label: '5h', left: 90, resetIn: 3600 }, { label: '周', left: 75, resetIn: 86400 }], quotaStatus: 'ok' },
      { name: 'gge', display: 'G哥', model: 'gpt-6.1', online: true, busy: false, windows: [], quotaStatus: 'unsupported' },
    ],
    spend: { at: '2026-12-08T05:00:00Z', colab: [], api: { usedUsd: 1 }, flow: null },
    newapi: { configured: false, alert: false },
    todo: {},
    progress: { colabQueue: [], pending: [] },
  };
  vm.runInContext(`O = ${JSON.stringify(oData)}; K = ${JSON.stringify(kData)}; G = ${JSON.stringify(gData)}; render();`, ctx);
  const h = appEl.innerHTML;
  assert.ok(h.indexOf('id="sec-muse"') < h.indexOf('id="sec-newapi"'));
  assert.ok(h.indexOf('id="sec-newapi"') < h.indexOf('id="sec-quota"'));
  assert.ok(h.indexOf('id="sec-quota"') < h.indexOf('id="sec-machines"'));
  assert.doesNotMatch(h, /id="sec-machines"[^>]*\bopen\b/);
  assert.match(h, /Raksmart/);
  assert.doesNotMatch(h, /Win3060 笔记本/);
  const aiSec = h.slice(h.indexOf('<b>AI 订阅额度</b>'), h.indexOf('<b>服务器流量</b>'));
  assert.doesNotMatch(aiSec, /class="ring|<svg/);
  assert.match(aiSec, /5h 额度/);
  assert.match(aiSec, /周额度/);
});
