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

test('system page renders the service health section via shared ops helpers', () => {
  const opsJs = fs.readFileSync(new URL('../src/web/ops.js', import.meta.url), 'utf8');
  const pagesHtml = fs.readFileSync(new URL('../src/web/pages.html', import.meta.url), 'utf8');
  assert.match(pagesHtml, /z家服务/);
  assert.match(pagesHtml, /id="sys-services"|det\('sys-services'/);
  assert.match(opsJs, /function serviceCard/);
  assert.match(opsJs, /上次成功/);
  assert.match(opsJs, /打开 ›/);
});

test('inspiration box is checked hourly and goes bad only after two failed checks in a row', async () => {
  const base = { muse: { enabled: false } };
  const without = await serviceHealth(base, okProbes);
  assert.ok(!without.some(r => r.id === 'inspiration'));
  const cfg = { ...base, inspiration: { api: 'https://laptop.example:3300', mention: '42', where: 'Win 笔记本' }, gateway: { inspirationUrl: 'https://k.example' } };
  const t0 = Date.now(), H = 3600e3;
  let calls = 0;
  const at = async (now, up) => (await serviceHealth(cfg, { ...okProbes, inspiration: () => { calls++; if (!up) throw new Error('fetch failed'); return {}; } }, now)).find(r => r.id === 'inspiration');
  const ok = await at(t0, true);
  assert.equal(ok.state, 'ok'); assert.equal(ok.mention, '42'); assert.equal(ok.href, 'https://k.example'); assert.ok(ok.lastSuccessAt);
  assert.equal((await at(t0 + 5 * 60e3, false)).state, 'ok'); assert.equal(calls, 1);
  const first = await at(t0 + H, false);
  assert.equal(first.state, 'warn'); assert.equal(first.error, ''); assert.equal(calls, 2);
  const second = await at(t0 + 2 * H, false);
  assert.equal(second.state, 'bad'); assert.match(second.error, /收藏箱连不上：fetch failed/); assert.equal(second.lastSuccessAt, ok.lastSuccessAt);
  assert.equal((await at(t0 + 3 * H, true)).state, 'ok');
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
