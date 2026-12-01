import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

async function fixture(t, pages) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maitian-douyin-account-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.copyFileSync(new URL('../src/account-douyin.mjs', import.meta.url), path.join(dir, 'account-douyin.mjs'));
  fs.writeFileSync(path.join(dir, 'driver.mjs'), `
    export const withTab = async (url, fn) => fn(1);
    export const evaluate = async (id, code) => globalThis.__douyinTest.evaluate(code);
    export const click = async (id, code) => globalThis.__douyinTest.click(code);
    export const sleep = async () => {};
  `);
  let current = 0;
  const context = () => {
    const page = pages[current];
    const next = page.next === undefined ? null : { disabled: page.next === false, className: '', parentElement: null, getAttribute: () => null };
    const cards = (page.videos || []).map(video => ({ __reactFiber$test: { memoizedProps: { data: video } } }));
    return vm.createContext({ Date, document: {
      body: { innerText: page.text || '' },
      querySelectorAll: selector => selector.includes('video-card-info') ? cards : [],
      querySelector: () => next,
    } });
  };
  const original = globalThis.__douyinTest;
  globalThis.__douyinTest = {
    evaluate: code => vm.runInContext(code, context()),
    click: code => { assert.match(code, /next|下一页/i); if (!pages[current].stuck) current++; },
  };
  t.after(() => { globalThis.__douyinTest = original; });
  return import(new URL(`file://${path.join(dir, 'account-douyin.mjs')}`));
}
const video = (id, views) => ({ aweme_id: id, desc: `说明 ${id}`, item_title: `视频 ${id}`, create_time: 1700000000, statistics: { play_count: views, digg_count: 2, comment_count: 3, collect_count: 4, share_count: 5 } });

test('Douyin reads all published pages, preserves zero views, and excludes future/review items', async t => {
  const api = await fixture(t, [
    { videos: [video('101', 0), { ...video('102', 999), status: { in_reviewing: true } }], next: true },
    { videos: [video('103', 1), { ...video('104', 999), publish_time: 9999999999 }], next: false },
  ]);
  const rows = await api.collectDouyinVideos();
  assert.deepEqual(JSON.parse(JSON.stringify(rows)), [
    { id: '101', title: '视频 101', url: 'https://www.douyin.com/video/101', publishedAt: '2023-11-14T22:13:20.000Z', views: 0, likes: 2, comments: 3, favorites: 4, shares: 5, extra: {} },
    { id: '103', title: '视频 103', url: 'https://www.douyin.com/video/103', publishedAt: '2023-11-14T22:13:20.000Z', views: 1, likes: 2, comments: 3, favorites: 4, shares: 5, extra: {} },
  ]);
});

test('Douyin rejects login and malformed video metrics instead of saving an empty success', async t => {
  await t.test('login', async t => {
    const api = await fixture(t, [{ text: '请扫码登录' }]);
    await assert.rejects(api.collectDouyinVideos(), /登录/);
  });
  await t.test('metrics', async t => {
    const api = await fixture(t, [{ videos: [{ ...video('101', 5), statistics: undefined }], next: false }]);
    await assert.rejects(api.collectDouyinVideos(), /数据|统计/);
  });
});

test('Douyin detects a next-page action that never changes the list', async t => {
  const api = await fixture(t, [{ videos: [video('101', 5)], next: true, stuck: true }]);
  await assert.rejects(api.collectDouyinVideos(), /翻页|分页/);
});

test('Douyin accepts an explicitly empty account', async t => {
  const api = await fixture(t, [{ text: '暂无作品' }]);
  assert.deepEqual(await api.collectDouyinVideos(), []);
});

test('Douyin refuses to call a visible first page complete when pagination cannot be identified', async t => {
  const api = await fixture(t, [{ videos: [video('101', 5)] }]);
  await assert.rejects(api.collectDouyinVideos(), /分页控件未识别/);
});

test('Douyin accepts a single page only with an explicit matching total', async t => {
  const api = await fixture(t, [{ videos: [video('101', 5)], text: '共 1 条' }]);
  assert.equal((await api.collectDouyinVideos()).length, 1);
});

test('Douyin rejects blank or boolean metric values instead of inventing counts', async t => {
  const api = await fixture(t, [{ videos: [{ ...video('101', 5), statistics: { play_count: '' } }], next: false }]);
  await assert.rejects(api.collectDouyinVideos(), /统计数据格式/);
});

async function apiFixture(t, handler, text = '') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maitian-douyin-api-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.copyFileSync(new URL('../src/account-douyin.mjs', import.meta.url), path.join(dir, 'account-douyin.mjs'));
  fs.writeFileSync(path.join(dir, 'driver.mjs'), `
    export const withTab = async (url, fn) => fn(1);
    export const evaluate = async (id, code) => globalThis.__douyinApiTest.evaluate(code);
    export const click = async () => {};
    export const sleep = async () => {};
  `);
  const original = globalThis.__douyinApiTest;
  const ctx = vm.createContext({
    Date, AbortSignal, location: { href: 'https://creator.douyin.com/creator-micro/content/manage' },
    document: { body: { innerText: text }, querySelectorAll: () => [], querySelector: () => null },
    fetch: async url => {
      const res = await handler(url);
      return {
        ok: (res.status ?? 200) < 400,
        status: res.status ?? 200,
        async json() { return res.body; },
        async text() { return typeof res.raw === 'string' ? res.raw : JSON.stringify(res.body); },
      };
    },
  });
  globalThis.__douyinApiTest = { evaluate: code => vm.runInContext(code, ctx) };
  t.after(() => { globalThis.__douyinApiTest = original; });
  return import(new URL(`file://${path.join(dir, 'account-douyin.mjs')}`));
}

test('Douyin collects paginated work_list JSON even when DOM shows security-middle-page', async t => {
  const cursors = [];
  const api = await apiFixture(t, url => {
    if (!url.includes('work_list')) return { body: { status_code: 0, has_more: false, items: [] } };
    const u = new URL('https://creator.douyin.com' + url);
    const cursor = u.searchParams.get('max_cursor');
    cursors.push(cursor);
    if (cursor === '0') {
      return {
        body: {
          status_code: 0, total: 3, has_more: true, max_cursor: '1700000100',
          aweme_list: [
            video('201', 12),
            { ...video('202', 99), status: { is_private: true } },
            { ...video('203', 88), status: { is_delete: true } },
          ],
        },
      };
    }
    return { body: { status_code: 0, total: 3, has_more: false, max_cursor: '0', aweme_list: [video('204', 0)] } };
  }, '页面暂时无法打开 为保护账号安全，请刷新重试。');
  const rows = await api.collectDouyinVideos();
  assert.deepEqual(cursors, ['0', '1700000100']);
  assert.deepEqual(rows.map(r => [r.id, r.views]), [['201', 12], ['204', 0]]);
});

test('Douyin surfaces logged-out and security-middle-page errors immediately without 30s DOM wait', async t => {
  await t.test('logged-out status_code=8', async () => {
    const api = await apiFixture(t, () => ({ body: { status_code: 8 } }));
    await assert.rejects(api.collectDouyinVideos(), /请先登录抖音/);
  });
  await t.test('security middle page when API unavailable', async () => {
    const api = await apiFixture(t, () => ({ status: 500, body: {} }), '页面暂时无法打开\n为保护账号安全，请刷新重试。');
    await assert.rejects(api.collectDouyinVideos(), /安全页拦截/);
  });
});

test('Douyin retention selection enforces <=5 cap, <=3 uncollected fallback, and skips >7d old videos with existing records', async t => {
  const api = await apiFixture(t, () => ({ body: { status_code: 0, has_more: false, aweme_list: [] } }));
  const nowMs = Date.parse('2026-12-01T12:00:00Z');
  const recentRows = Array.from({ length: 8 }, (_, i) => ({
    id: `770000000000000000${i}`,
    publishedAt: new Date(nowMs - (i + 1) * 12 * 3600e3).toISOString(),
  }));
  // 8 条近 7 天新片在非批量模式下严格截断 <= 5 条
  const limited = api.selectRetentionTargets(recentRows, new Map(), nowMs, { batchMode: false });
  assert.equal(limited.length, 5);
  assert.deepEqual(limited, recentRows.slice(0, 5).map(r => r.id));

  // 无近 7 天新片时，最多补最新 3 条未采过的作品；已过 7 天且已有记录的老片永不重采
  const oldRows = Array.from({ length: 6 }, (_, i) => ({
    id: `760000000000000000${i}`,
    publishedAt: new Date(nowMs - (10 + i) * 86400e3).toISOString(),
  }));
  const existing = new Map([[oldRows[0].id, { retentionCollectedAt: '2026-11-20T00:00:00Z' }]]);
  const fallbackIds = api.selectRetentionTargets(oldRows, existing, nowMs, { batchMode: false });
  assert.equal(fallbackIds.length, 3);
  assert.ok(!fallbackIds.includes(oldRows[0].id));
  assert.deepEqual(fallbackIds, [oldRows[1].id, oldRows[2].id, oldRows[3].id]);

  // 所有老片都已采过时，批量模式也返回 0 条（0 次留存请求）
  const allExisting = new Map(oldRows.map(r => [r.id, { retentionCollectedAt: '2026-11-20T00:00:00Z' }]));
  assert.deepEqual(api.selectRetentionTargets(oldRows, allExisting, nowMs, { batchMode: true }), []);
});

test('Douyin parses retention metrics without faking missing fields and handles exact 19-digit IDs', async t => {
  const calls = [];
  const longId1 = '7712354408570375424';
  const longId2 = '7711973273273142591';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maitian-douyin-ret-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.copyFileSync(new URL('../src/account-douyin.mjs', import.meta.url), path.join(dir, 'account-douyin.mjs'));
  fs.writeFileSync(path.join(dir, 'driver.mjs'), `
    export const withTab = async (url, fn) => fn(1);
    export const evaluate = async (id, code) => globalThis.__douyinRetTest.evaluate(code);
    export const click = async () => {};
    export const sleep = async () => {};
  `);
  const original = globalThis.__douyinRetTest;
  const ctx = vm.createContext({
    Date, AbortSignal, location: { href: 'https://creator.douyin.com/creator-micro/content/manage' },
    document: { body: { innerText: '' }, querySelectorAll: () => [], querySelector: () => null },
    fetch: async url => {
      calls.push(url);
      if (url.includes('/janus/douyin/creator/pc/work_list')) {
        return {
          ok: true, status: 200,
          async json() {
            return {
              status_code: 0, has_more: false, max_cursor: '0',
              aweme_list: [
                { ...video(longId1, 116), create_time: 1795672464, duration: 37611 },
                { ...video(longId2, 126), create_time: 1795583710, duration: 15403 },
              ],
            };
          },
        };
      }
      if (url.includes('/web/api/creator/item/list')) {
        // 模拟真实接口把 19 位 id 序列化为 JSON 数字，验证正则保真不被 IEEE-754 截断
        const rawText = `{"status_code":0,"has_more":false,"max_cursor":0,"items":[
          {"id":${longId1},"video_info":{"duration":37611},"metrics":{"bounce_rate_2s":"0.477941","completion_rate_5s":"0.323529","completion_rate":"0.071429","avg_view_second":"8.992647","avg_view_proportion":"0.239096"}},
          {"id":${longId2},"video_info":{"duration":15403},"metrics":{"bounce_rate_2s":"0.446667","completion_rate_5s":"","completion_rate":null,"avg_view_second":"--"}}
        ]}`;
        return { ok: true, status: 200, async text() { return rawText; } };
      }
      return { ok: false, status: 404, async text() { return ''; } };
    },
  });
  globalThis.__douyinRetTest = { evaluate: code => vm.runInContext(code, ctx) };
  t.after(() => { globalThis.__douyinRetTest = original; });
  const api = await import(new URL(`file://${path.join(dir, 'account-douyin.mjs')}`));

  const rows = await api.collectDouyinVideos({ nowMs: Date.parse('2026-12-01T00:00:00Z') });
  assert.equal(calls.filter(u => u.includes('/web/api/creator/item/list')).length, 1);
  const r1 = rows.find(r => r.id === longId1);
  assert.ok(Math.abs(r1.bounceRate2s - 0.477941) < 1e-6);
  assert.ok(Math.abs(r1.completionRate5s - 0.323529) < 1e-6);
  assert.ok(Math.abs(r1.completionRate - 0.071429) < 1e-6);
  assert.ok(Math.abs(r1.avgViewSec - 8.992647) < 1e-6);
  assert.equal(r1.durationSec, 37.611);
  assert.ok(r1.retentionCollectedAt);

  // 缺字段保持 null，不造假成 0
  const r2 = rows.find(r => r.id === longId2);
  assert.ok(Math.abs(r2.bounceRate2s - 0.446667) < 1e-6);
  assert.equal(r2.completionRate5s, null);
  assert.equal(r2.completionRate, null);
  assert.equal(r2.avgViewSec, null);

  // 若全部老片已有记录且无近 7 天新片，不再请求 item/list
  calls.length = 0;
  const oldExisting = new Map([[longId1, { retentionCollectedAt: '2026-11-28T00:00:00Z' }], [longId2, { retentionCollectedAt: '2026-11-28T00:00:00Z' }]]);
  await api.collectDouyinVideos({ existingRetention: oldExisting, nowMs: Date.parse('2026-12-20T00:00:00Z') });
  assert.equal(calls.filter(u => u.includes('/web/api/creator/item/list')).length, 0);
});

test('Douyin retention circuit-breaks immediately without retrying or blocking base collection on error/security page', async t => {
  let itemListCalls = 0;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maitian-douyin-cb-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.copyFileSync(new URL('../src/account-douyin.mjs', import.meta.url), path.join(dir, 'account-douyin.mjs'));
  fs.writeFileSync(path.join(dir, 'driver.mjs'), `
    export const withTab = async (url, fn) => fn(1);
    export const evaluate = async (id, code) => globalThis.__douyinCbTest.evaluate(code);
    export const click = async () => {};
    export const sleep = async () => {};
  `);
  const original = globalThis.__douyinCbTest;
  const ctx = vm.createContext({
    Date, AbortSignal, location: { href: 'https://creator.douyin.com/creator-micro/content/manage' },
    document: { body: { innerText: '' }, querySelectorAll: () => [], querySelector: () => null },
    fetch: async url => {
      if (url.includes('/janus/douyin/creator/pc/work_list')) {
        return { ok: true, status: 200, async json() { return { status_code: 0, has_more: false, max_cursor: '0', aweme_list: [video('7712354408570375424', 200)] }; } };
      }
      if (url.includes('/web/api/creator/item/list')) {
        itemListCalls++;
        return { ok: true, status: 200, async text() { return '为保护账号安全，页面暂时无法打开'; } };
      }
      return { ok: false, status: 500, async text() { return ''; } };
    },
  });
  globalThis.__douyinCbTest = { evaluate: code => vm.runInContext(code, ctx) };
  t.after(() => { globalThis.__douyinCbTest = original; });
  const api = await import(new URL(`file://${path.join(dir, 'account-douyin.mjs')}`));

  const rows = await api.collectDouyinVideos({ nowMs: Date.parse('2026-12-01T00:00:00Z') });
  assert.equal(itemListCalls, 1, 'must circuit-break after 1 failure without retrying');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].views, 200);
  assert.equal(rows[0].bounceRate2s, undefined);

  // 直接验证批量留存读取会在请求前加入 2.5s-5s 随机间隔
  const recordedDelays = [];
  const sampleRows = [{ id: '7712354408570375424', publishedAt: '2026-11-30T00:00:00Z', views: 100 }];
  const cbRes = await api.collectDouyinRetentionViaBatchApi(1, sampleRows, {
    sleepFn: async ms => { recordedDelays.push(ms); },
    nowMs: Date.parse('2026-12-01T00:00:00Z'),
  });
  assert.equal(cbRes.circuitBroken, true);
  assert.equal(recordedDelays.length, 1);
  assert.ok(recordedDelays[0] >= 2500 && recordedDelays[0] <= 5000, `delay out of range: ${recordedDelays[0]}`);
});
