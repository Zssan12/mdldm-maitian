import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.TZ = 'Asia/Shanghai';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-health-push-'));
process.env.MAITIAN_CONFIG = path.join(tmp, 'config.json');
process.env.MAITIAN_DB = path.join(tmp, 'hub.db');
process.env.RENDER_LOCK_DIR = path.join(tmp, 'render-lock');
fs.mkdirSync(process.env.RENDER_LOCK_DIR, { recursive: true });
fs.writeFileSync(path.join(process.env.RENDER_LOCK_DIR, 'last-run.json'), JSON.stringify({ at: new Date().toISOString(), ok: true }));
const museFile = path.join(tmp, 'tasks.json');
const cfg = { muse: { bridgeTasksPath: museFile } };
fs.writeFileSync(process.env.MAITIAN_CONFIG, JSON.stringify({ web: { port: 0, key: 'test' }, rootPath: tmp }));

const { serviceHealth, pushHealthChanges } = await import('../src/service-health.mjs');
const { db, setMeta } = await import('../src/db.mjs');
test.after(() => { db.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

const NOW = Date.parse('2026-11-29T13:00:00+08:00');
const probes = (lastOkSec) => ({
  media: { cloud_sync: { running: false, last_ok_at: lastOkSec, last_error: '', interval_sec: 120 } },
  launchctl: '{\n\t"PID" = 1234;\n}',
  renderLock: '空闲：没有重渲染在跑\n',
});
const muse = (statuses) => fs.writeFileSync(museFile, JSON.stringify(Object.fromEntries(statuses.map((s, i) => [`t${i}`, { id: `t${i}`, status: s, created_at: NOW / 1000 - (statuses.length - i) * 60, error: s === 'failed' ? { message: 'muse.ai 页面加载超时 https://x.y/z' } : null }]))));
const byId = (rows) => Object.fromEntries(rows.map(r => [r.id, r]));

test('该跑没跑：素材同步超过两个周期、守护心跳超过一小时（两个 30 分钟周期）、中午后今天没采流量都算坏', async () => {
  setMeta('daemonOkAt', NOW - 61 * 60e3); setMeta('daemonError', '');
  setMeta('metricsSuccessAt', NOW - 26 * 3600e3); setMeta('metricsError', '');
  muse(['completed']);
  const r = byId(await serviceHealth(cfg, probes(NOW / 1000 - 5 * 60), NOW));
  assert.equal(r['assets-sync'].state, 'bad'); assert.match(r['assets-sync'].error, /该跑没跑/);
  assert.equal(r['publish-daemon'].state, 'bad'); assert.match(r['publish-daemon'].error, /该跑没跑/);
  assert.equal(r['traffic-metrics'].state, 'bad'); assert.match(r['traffic-metrics'].error, /今天上午没采到流量/);
  assert.equal(r.muse.state, 'ok');
});

test('按时跑的不算坏；Muse 连败 3 条才算坏，错误里不带上游地址', async () => {
  setMeta('daemonOkAt', NOW - 6 * 60e3); setMeta('metricsSuccessAt', NOW - 2 * 3600e3);
  muse(['completed', 'failed', 'failed']);
  let r = byId(await serviceHealth(cfg, probes(NOW / 1000 - 60), NOW));
  assert.deepEqual(['assets-sync', 'publish-daemon', 'traffic-metrics', 'muse'].map(k => r[k].state), ['ok', 'ok', 'ok', 'ok']);
  muse(['completed', 'failed', 'failed', 'failed']);
  r = byId(await serviceHealth(cfg, probes(NOW / 1000 - 60), NOW));
  assert.equal(r.muse.state, 'bad'); assert.match(r.muse.error, /最近 3 条连着失败/); assert.doesNotMatch(r.muse.error, /https/);
});

test('只在坏了和恢复时各推一次，状态没变不重发', async () => {
  const sent = [];
  const notifyFn = async (t) => { sent.push(t); };
  const row = (state, error = '') => [{ id: 'x-svc', name: '素材同步', state, error, lastSuccessAt: new Date(NOW - 3600e3).toISOString() }];
  assert.equal((await pushHealthChanges(row('ok'), { now: NOW, notifyFn })).length, 0);
  await pushHealthChanges(row('bad', '素材服务连不上'), { now: NOW + 60e3, notifyFn });
  await pushHealthChanges(row('bad', '素材服务连不上'), { now: NOW + 6 * 60e3, notifyFn });
  await pushHealthChanges(row('warn'), { now: NOW + 11 * 60e3, notifyFn });
  await pushHealthChanges(row('ok'), { now: NOW + 16 * 60e3, notifyFn });
  assert.equal(sent.length, 2);
  assert.match(sent[0], /坏了：素材同步[\s\S]*几点起：11-29 13:01[\s\S]*错误：素材服务连不上/);
  assert.match(sent[1], /恢复了：素材同步[\s\S]*约 10 分钟/);
});

test('带 mention 的项坏了和恢复时推送开头 @ 真人', async () => {
  const sent = [];
  const notifyFn = async (t) => { sent.push(t); };
  const r = (state) => [{ id: 'inspiration-push-test', name: '灵感收藏箱', state, lastSuccessAt: '', error: state === 'bad' ? '收藏箱连不上：fetch failed' : '', mention: '42' }];
  await pushHealthChanges(r('ok'), { now: Date.now(), notifyFn });
  await pushHealthChanges(r('bad'), { now: Date.now() + 60e3, notifyFn });
  await pushHealthChanges(r('ok'), { now: Date.now() + 6 * 60e3, notifyFn });
  assert.equal(sent.length, 2);
  assert.match(sent[0], /^<@42> 🔴 z家服务坏了：灵感收藏箱/);
  assert.match(sent[1], /^<@42> 🟢 z家服务恢复了：灵感收藏箱/);
});
