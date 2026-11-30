import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-service-health-'));
process.env.MAITIAN_CONFIG = path.join(tmp, 'config.json');
process.env.MAITIAN_DB = path.join(tmp, 'hub.db');
const lockDir = path.join(tmp, 'render-lock');
process.env.RENDER_LOCK_DIR = lockDir;
fs.mkdirSync(lockDir, { recursive: true });
fs.writeFileSync(process.env.MAITIAN_CONFIG, JSON.stringify({ web: { port: 0, key: 'test' }, rootPath: tmp }));

const { serviceHealth } = await import('../src/service-health.mjs');
const { db, setMeta } = await import('../src/db.mjs');

test.after(() => { db.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

const okProbes = {
  media: { ok: true, cloud_sync: { running: false, last_ok_at: Math.floor(Date.now() / 1000), last_error: '', interval_sec: 120 } },
  launchctl: '{\n\t"PID" = 1234;\n}',
  renderLock: '空闲：没有重渲染在跑\n',
};

const writeLastRun = (ok) => fs.writeFileSync(path.join(lockDir, 'last-run.json'), JSON.stringify(ok
  ? { at: new Date().toISOString(), ok: true, cmd: 'render ok' }
  : { at: new Date().toISOString(), ok: false, cmd: 'render bad', error: '退出码 7' }));

test('serviceHealth reports four readable service cards with last success times', async () => {
  writeLastRun(true);
  setMeta('daemonOkAt', Date.now());
  setMeta('metricsSuccessAt', Date.now());
  setMeta('daemonError', '');
  setMeta('metricsError', '');
  const rows = await serviceHealth({ muse: { enabled: false } }, okProbes);
  assert.deepEqual(rows.map(r => r.id), ['assets-sync', 'publish-daemon', 'traffic-metrics', 'render-queue']);
  assert.deepEqual(rows.map(r => r.state), ['ok', 'ok', 'ok', 'ok']);
  for (const row of rows) assert.ok(row.lastSuccessAt, row.id + ' has lastSuccessAt');
  assert.equal(rows[0].href, '/assets');
  assert.equal(rows[1].href, '/p#/system');
  assert.equal(rows[2].href, '/p#/traffic');
});

test('explicit sync, daemon and metrics failures turn red; a single failed render does not', async () => {
  writeLastRun(false);
  setMeta('daemonOkAt', Date.now());
  setMeta('metricsSuccessAt', Date.now());
  setMeta('daemonError', '守护循环出错：NAS 读不到');
  setMeta('metricsError', '流量采集出错：浏览器没开');
  const rows = await serviceHealth({ muse: { enabled: false } }, {
    media: { ok: true, cloud_sync: { running: false, last_ok_at: Math.floor(Date.now() / 1000), last_error: '云盘挂载失败', interval_sec: 120 } },
    launchctl: '{\n\t"PID" = 1234;\n}',
    renderLock: '空闲：没有重渲染在跑\n',
  });
  assert.deepEqual(rows.map(r => r.state), ['bad', 'bad', 'bad', 'ok']);
  assert.match(rows[0].error, /云盘挂载失败/);
  assert.match(rows[1].error, /NAS 读不到/);
  assert.match(rows[2].error, /浏览器没开/);
  assert.equal(rows[3].error, '');
  assert.equal(rows[3].lastSuccessAt, '');
  assert.match(rows[3].detail, /退出码 7/);
});

test('home page renders the service health section and jump links', () => {
  const html = fs.readFileSync(new URL('../src/web/home.html', import.meta.url), 'utf8');
  assert.match(html, /z家服务/);
  assert.match(html, /function serviceCard/);
  assert.match(html, /上次成功/);
  assert.match(html, /打开 ›/);
});

test('inspiration box card only shows when configured, goes bad when unreachable and carries the mention', async () => {
  const base = { muse: { enabled: false } };
  const without = await serviceHealth(base, okProbes);
  assert.ok(!without.some(r => r.id === 'inspiration'));
  const cfg = { ...base, inspiration: { api: 'https://laptop.example:3300', mention: '42', where: 'Win 笔记本' }, gateway: { inspirationUrl: 'https://k.example' } };
  const ok = (await serviceHealth(cfg, { ...okProbes, inspiration: { status: 'ok' } })).find(r => r.id === 'inspiration');
  assert.equal(ok.state, 'ok'); assert.equal(ok.mention, '42'); assert.equal(ok.href, 'https://k.example'); assert.ok(ok.lastSuccessAt);
  const bad = (await serviceHealth(cfg, { ...okProbes, inspiration: () => { throw new Error('fetch failed'); } })).find(r => r.id === 'inspiration');
  assert.equal(bad.state, 'bad'); assert.match(bad.error, /收藏箱连不上：fetch failed/); assert.equal(bad.lastSuccessAt, ok.lastSuccessAt);
});

test('metricsHealth ignores account_traffic_state errors for group-disabled platforms', async () => {
  writeLastRun(true);
  setMeta('daemonOkAt', Date.now());
  setMeta('metricsSuccessAt', Date.now());
  setMeta('daemonError', '');
  setMeta('metricsError', '账号作品采集失败：部分账号采集失败，请查看流量页');
  db.prepare("INSERT OR REPLACE INTO account_traffic_state (platform, synced_at, count, error) VALUES ('xhs', NULL, 0, '未登录')").run();
  db.prepare("INSERT OR REPLACE INTO account_traffic_state (platform, synced_at, count, error) VALUES ('douyin@jg', ?, 5, '')").run(new Date().toISOString());

  const cfgEnabled = {
    muse: { enabled: false },
    douyinAccounts: [{ id: 'jg', name: '借光', enabled: true }],
    xhsAccounts: [{ id: 'default', name: '借光', enabled: true }],
    bilibiliAccounts: [{ id: 'default', name: '借光', enabled: true }],
    groups: [{ id: 'jg', name: '借光组', accounts: { douyin: 'jg', xhs: 'default', bilibili: 'default' } }],
  };
  const red = (await serviceHealth(cfgEnabled, okProbes)).find(r => r.id === 'traffic-metrics');
  assert.equal(red.state, 'bad');

  const cfgDisabled = {
    ...cfgEnabled,
    groups: [{ id: 'jg', name: '借光组', accounts: { douyin: 'jg', xhs: 'default', bilibili: 'default' }, disabledPlatforms: ['xhs', 'bilibili'] }],
  };
  const ok = (await serviceHealth(cfgDisabled, okProbes)).find(r => r.id === 'traffic-metrics');
  assert.equal(ok.state, 'ok');
  assert.equal(ok.error, '');
});
