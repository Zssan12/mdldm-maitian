import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const htmlSrc = fs.readFileSync(path.join(root, 'src/web/board.html'), 'utf8');
const inlineScript = [...htmlSrc.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)].map(x => x[1]).join('\n');

function createStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    _map: map,
  };
}

function makeDateClass(fixedIso) {
  const fixedMs = Date.parse(fixedIso);
  return class FakeDate extends Date {
    constructor(...args) {
      super(...(args.length ? args : [fixedMs]));
    }
    static now() { return fixedMs; }
  };
}

function boardContext({ storage, nowIso = '2026-12-01T04:00:00Z' } = {}) {
  const screen = { innerHTML: '' };
  const tip = { style: {} };
  const listeners = {};
  const FakeDate = makeDateClass(nowIso);
  const sandbox = {
    console,
    window: {},
    Date: FakeDate,
    URLSearchParams,
    innerWidth: 1400,
    performance,
    requestAnimationFrame() {},
    matchMedia: () => ({ matches: false }),
    fetch: () => new Promise(() => {}),
    setInterval() {},
    clearInterval() {},
    addEventListener() {},
    location: { search: '' },
    document: {
      querySelector: (s) => (s === '#screen' ? screen : s === '#tip' ? tip : null),
      querySelectorAll: () => [],
      addEventListener: (type, fn) => (listeners[type] ||= []).push(fn),
      body: { classList: { add() {} } },
    },
  };
  if (storage) sandbox.localStorage = storage;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(inlineScript, ctx);
  return { ctx, screen, listeners };
}

function cardOrder(html) {
  return [...html.matchAll(/data-plat="([^"]+)"/g)].map(m => m[1]);
}

function baseData(followers = [], groups = []) {
  return {
    now: '2026-12-01T04:00:00Z',
    siteOn: false,
    siteSalesOnly: false,
    episodes: [],
    followers,
    groups,
    actions: [],
    feed: [],
    site: { days: [], channels: [], campaigns: [] },
    health: {
      nas: true,
      chrome: true,
      platforms: [
        { id: 'bilibili', name: 'B站', disabled: true },
        { id: 'xhs', name: '小红书', disabled: true },
        { id: 'youtube', name: 'YouTube', disabled: true },
        { id: 'x', name: 'X', disabled: true },
        { id: 'instagram', name: 'Instagram', disabled: true },
        { id: 'threads', name: 'Threads', disabled: true },
        { id: 'douyin@jieguang', name: '抖音 · 借光', disabled: false },
        { id: 'douyin@hao2', name: '抖音 · 号2', disabled: false },
        { id: 'douyin@hao3', name: '抖音 · 号3', disabled: false },
        { id: 'douyin@hao4', name: '抖音 · 小商品带货', disabled: false },
        { id: 'channels', name: '视频号', disabled: false },
      ],
    },
  };
}

test('默认按粉丝量降序排列，0 粉在无数据之前，高粉主力卡带 is-lead 标记', async () => {
  const { ctx, screen } = boardContext({ storage: createStorage() });
  const data = baseData([
    { platform: 'douyin@jieguang', day: '2026-11-30', total: 6 },
    { platform: 'douyin@hao2', day: '2026-11-30', total: 12 },
    { platform: 'douyin@hao3', day: '2026-11-30', total: 0 },
    { platform: 'douyin@hao4', day: '2026-11-30', total: 1009 },
  ]);
  ctx.fetch = async () => ({ ok: true, json: async () => data });
  await vm.runInContext('load()', ctx);

  assert.deepEqual(cardOrder(screen.innerHTML), [
    'douyin@hao4',
    'douyin@hao2',
    'douyin@jieguang',
    'douyin@hao3',
    'channels',
  ]);
  assert.match(screen.innerHTML, /class="panel pc is-lead" data-plat="douyin@hao4"/);
  assert.match(screen.innerHTML, /class="panel pc is-zero" data-plat="douyin@hao3"/);
  assert.match(screen.innerHTML, /class="panel pc is-empty" data-plat="channels"/);
  assert.match(screen.innerHTML, /data-card-sort="fans" aria-pressed="true"/);
  assert.match(screen.innerHTML, /各平台刚接入记录，后台不给历史，从今天开始累计涨跌/);
});

test('按涨粉量优先按近 7 天涨粉降序，并高亮 7 天涨粉胶囊', async () => {
  const storage = createStorage();
  const { ctx, screen, listeners } = boardContext({ storage });
  const data = baseData([
    { platform: 'douyin@hao4', day: '2026-11-24', total: 1000 },
    { platform: 'douyin@hao4', day: '2026-12-01', total: 1009 }, // +9
    { platform: 'douyin@hao2', day: '2026-11-24', total: 10 },
    { platform: 'douyin@hao2', day: '2026-12-01', total: 65 }, // +55
    { platform: 'douyin@jieguang', day: '2026-11-24', total: 20 },
    { platform: 'douyin@jieguang', day: '2026-12-01', total: 17 }, // -3
    { platform: 'douyin@hao3', day: '2026-12-01', total: 5 }, // no 7d
  ]);
  ctx.fetch = async () => ({ ok: true, json: async () => data });
  await vm.runInContext('load()', ctx);

  // 点击切换到「按涨粉量」
  const clickFn = listeners.click.find(fn => fn.toString().includes('data-card-sort'));
  await clickFn({ target: { closest: (sel) => sel === '[data-card-sort]' ? { dataset: { cardSort: 'gain' } } : null } });

  assert.equal(storage.getItem('zjia.board.cardSort'), 'gain');
  assert.deepEqual(cardOrder(screen.innerHTML), [
    'douyin@hao2',
    'douyin@hao4',
    'douyin@jieguang',
    'douyin@hao3',
    'channels',
  ]);
  assert.match(screen.innerHTML, /口径：近 7 天涨粉/);
  assert.match(screen.innerHTML, /gpill is-key/);
  assert.match(screen.innerHTML, /class="panel pc is-lead" data-plat="douyin@hao2"/);
});

test('多数账号缺 7 天历史时按涨粉量自动回退今日涨粉，均无历史时回退粉丝量并提示口径', async () => {
  const storage = createStorage({ 'zjia.board.cardSort': 'gain' });
  const { ctx, screen } = boardContext({ storage });
  const dataToday = baseData([
    { platform: 'douyin@hao4', day: '2026-11-24', total: 1000 },
    { platform: 'douyin@hao4', day: '2026-11-30', total: 1008 },
    { platform: 'douyin@hao4', day: '2026-12-01', total: 1009 }, // g7=+9, g1=+1
    { platform: 'douyin@hao2', day: '2026-11-30', total: 12 },
    { platform: 'douyin@hao2', day: '2026-12-01', total: 42 }, // g1=+30
    { platform: 'douyin@jieguang', day: '2026-11-30', total: 6 },
    { platform: 'douyin@jieguang', day: '2026-12-01', total: 16 }, // g1=+10
    { platform: 'douyin@hao3', day: '2026-12-01', total: 0 }, // no gain
  ]);
  ctx.fetch = async () => ({ ok: true, json: async () => dataToday });
  await vm.runInContext('load()', ctx);

  assert.match(screen.innerHTML, /口径：今日涨粉（暂无 7 天历史）/);
  assert.deepEqual(cardOrder(screen.innerHTML), [
    'douyin@hao2',
    'douyin@jieguang',
    'douyin@hao4',
    'douyin@hao3',
    'channels',
  ]);

  // 无任何涨粉历史时回退粉丝量
  const dataNone = baseData([
    { platform: 'douyin@jieguang', day: '2026-11-30', total: 6 },
    { platform: 'douyin@hao4', day: '2026-11-30', total: 1009 },
  ]);
  ctx.fetch = async () => ({ ok: true, json: async () => dataNone });
  await vm.runInContext('load()', ctx);
  assert.match(screen.innerHTML, /暂无涨粉历史，暂按粉丝量降序/);
  assert.deepEqual(cardOrder(screen.innerHTML), [
    'douyin@hao4',
    'douyin@jieguang',
    'douyin@hao2',
    'douyin@hao3',
    'channels',
  ]);
});

test('切换账号分组后仍保持当前排序规则，且同粉丝数按涨粉量降序', async () => {
  const storage = createStorage();
  const { ctx, screen, listeners } = boardContext({ storage });
  const data = baseData(
    [
      { platform: 'douyin@jieguang', day: '2026-11-24', total: 95 },
      { platform: 'douyin@jieguang', day: '2026-12-01', total: 100 }, // fans=100, g7=+5
      { platform: 'douyin@hao2', day: '2026-11-24', total: 70 },
      { platform: 'douyin@hao2', day: '2026-12-01', total: 100 }, // fans=100, g7=+30
      { platform: 'douyin@hao4', day: '2026-12-01', total: 1009 },
    ],
    [
      { id: 'grpA', name: '测试组', enabled: true, targetIds: ['douyin@jieguang', 'douyin@hao2', 'channels'], slots: [] },
    ],
  );
  ctx.fetch = async () => ({ ok: true, json: async () => data });
  await vm.runInContext('load()', ctx);

  const clickFn = listeners.click.find(fn => fn.toString().includes('data-group-filter'));
  await clickFn({ target: { closest: (sel) => sel === '[data-group-filter]' ? { dataset: { groupFilter: 'grpA' } } : null } });

  assert.deepEqual(cardOrder(screen.innerHTML), [
    'douyin@hao2',
    'douyin@jieguang',
    'channels',
  ]);
  assert.match(screen.innerHTML, /测试组 · 3 个账号/);
});

test('默认账号停用但子账号启用时保留小红书/B站已启用子账号并保持粉丝降序与可拖滑轨标记', async () => {
  const storage = createStorage();
  const { ctx, screen, listeners } = boardContext({ storage });
  const data = {
    now: '2026-12-01T04:00:00Z',
    siteOn: false,
    siteSalesOnly: false,
    episodes: [],
    followers: [
      { platform: 'douyin@hao4', day: '2026-11-30', total: 1009 },
      { platform: 'douyin@hao2', day: '2026-11-30', total: 12 },
      { platform: 'douyin@jieguang', day: '2026-11-30', total: 6 },
      { platform: 'douyin@hao3', day: '2026-11-30', total: 0 },
      { platform: 'xhs@hao2', day: '2026-11-30', total: 320 },
    ],
    groups: [
      { id: 'jieguang', name: '借光组', enabled: true, targetIds: ['douyin@jieguang'], slots: [] },
      { id: 'hao2', name: '小羽毛', enabled: true, targetIds: ['douyin@hao2', 'xhs@hao2', 'bilibili@hao2'], slots: [] },
      { id: 'hao3', name: '芝麻和橘子', enabled: true, targetIds: ['douyin@hao3'], slots: [] },
      { id: 'hao4', name: '小商品带货', enabled: true, targetIds: ['douyin@hao4'], slots: [] },
    ],
    actions: [],
    feed: [],
    site: { days: [], channels: [], campaigns: [] },
    health: {
      nas: true,
      chrome: true,
      platforms: [
        { id: 'bilibili', name: 'B站 · 借光', disabled: true, disabledByGroup: true },
        { id: 'bilibili@hao2', name: 'B站 · 号2', disabled: false, state: 'ok' },
        { id: 'bilibili@hao3', name: 'B站 · 号3', disabled: true, disabledByGroup: true },
        { id: 'douyin@jieguang', name: '抖音 · 借光', disabled: false, state: 'ok' },
        { id: 'douyin@hao2', name: '抖音 · 号2', disabled: false, state: 'ok' },
        { id: 'douyin@hao3', name: '抖音 · 号3', disabled: false, state: 'ok' },
        { id: 'douyin@hao4', name: '抖音 · 小商品带货', disabled: false, state: 'ok' },
        { id: 'xhs', name: '小红书 · 借光', disabled: true, disabledByGroup: true },
        { id: 'xhs@hao2', name: '小红书 · 号2', disabled: false, state: 'ok' },
        { id: 'xhs@hao3', name: '小红书 · 号3', disabled: true, disabledByGroup: true },
        { id: 'channels', name: '视频号', disabled: false, state: 'out' },
        { id: 'youtube', name: 'YouTube', disabled: true },
        { id: 'x', name: 'X', disabled: true },
        { id: 'instagram', name: 'Instagram', disabled: true },
        { id: 'threads', name: 'Threads', disabled: true },
      ],
    },
  };
  ctx.fetch = async () => ({ ok: true, json: async () => data });
  await vm.runInContext('load()', ctx);

  assert.deepEqual(cardOrder(screen.innerHTML), [
    'douyin@hao4',
    'xhs@hao2',
    'douyin@hao2',
    'douyin@jieguang',
    'douyin@hao3',
    'bilibili@hao2',
    'channels',
  ]);
  assert.match(screen.innerHTML, /7 个账号/);
  assert.match(screen.innerHTML, /7 个平台合计，不含知识站/);
  assert.match(screen.innerHTML, /小红书 · 号2/);
  assert.match(screen.innerHTML, /B站 · 号2/);
  assert.doesNotMatch(screen.innerHTML, /小红书 · 借光|小红书 · 号3|B站 · 借光|B站 · 号3/);
  assert.match(screen.innerHTML, /class="cards zj-rail" data-zj-rail="board-cards" data-zj-drag-rail/);

  const clickFn = listeners.click.find(fn => fn.toString().includes('data-group-filter'));
  await clickFn({ target: { closest: (sel) => sel === '[data-group-filter]' ? { dataset: { groupFilter: 'hao2' } } : null } });
  assert.deepEqual(cardOrder(screen.innerHTML), ['xhs@hao2', 'douyin@hao2', 'bilibili@hao2']);
  assert.match(screen.innerHTML, /小羽毛 · 3 个账号/);

  // 若该平台所有账号全部停用，则整类不显示
  data.health.platforms.find(p => p.id === 'xhs@hao2').disabled = true;
  await clickFn({ target: { closest: (sel) => sel === '[data-group-filter]' ? { dataset: { groupFilter: 'all' } } : null } });
  assert.ok(!cardOrder(screen.innerHTML).some(id => id.startsWith('xhs')));
});
