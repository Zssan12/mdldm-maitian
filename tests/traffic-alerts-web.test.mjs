import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile, mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

test('traffic alerts API requires login, validates input, and persists thresholds', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'maitian-alert-web-'));
  const configFile = path.join(dir, 'config.json'), dbFile = path.join(dir, 'test.db');
  process.env.MAITIAN_CONFIG = configFile;
  process.env.MAITIAN_DB = dbFile;
  await writeFile(configFile, JSON.stringify({ rootPath: dir, web: { port: 0, key: 'test-alert-key' } }));
  const { db } = await import('../src/db.mjs');
  const { startWeb } = await import('../src/web.mjs');
  const srv = startWeb();
  t.after(async () => {
    srv.close();
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  await once(srv, 'listening');
  const endpoint = `http://127.0.0.1:${srv.address().port}/api/traffic-alerts`;
  const headers = { cookie: 'mt_key=test-alert-key' };
  assert.equal((await fetch(endpoint)).status, 401);
  const first = await fetch(endpoint, { headers }).then(r => r.json());
  assert.equal(first.config.low.ratio, 0.3);
  assert.equal(first.config.surge.factor, 3);
  assert.equal(first.config.noData.days, 2);
  assert.equal(first.basis.metricRows, 0);
  const post = (data, extra = {}) => fetch(endpoint, { method: 'POST', headers: { ...headers, 'content-type': 'application/json', ...extra }, body: JSON.stringify(data) });
  assert.equal((await post({ low: { enabled: true, ratio: 1.2 } })).status, 400);
  const saved = await post({ low: { enabled: false, ratio: 0.25 }, surge: { enabled: true, factor: 4 }, noData: { enabled: true, days: 3 }, cooldownHours: 12 }).then(r => r.json());
  assert.equal(saved.ok, true);
  assert.equal(saved.config.low.enabled, false);
  assert.equal(saved.config.low.ratio, 0.25);
  const disk = JSON.parse(await readFile(configFile, 'utf8'));
  assert.equal(disk.trafficAlerts.surge.factor, 4);
  assert.equal(disk.trafficAlerts.cooldownHours, 12);
  assert.equal((await fetch(endpoint, { method: 'PUT', headers })).status, 405);
});

test('traffic page renders alert switches and editable thresholds', async () => {
  const html = await readFile(new URL('../src/web/pages.html', import.meta.url), 'utf8');
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1].replace(/\nload\(\);[^\n]*$/m, '');
  const esc = v => String(v ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');
  const sandbox = { document: { addEventListener() {} }, addEventListener() {},
    esc, sum: (rows, k) => rows.reduce((n, r) => n + (r[k] || 0), 0), when: () => '', fmt: n => n == null ? '–' : String(n), safeUrl: u => /^https:\/\//.test(u) ? esc(u) : '', logo: () => '', PL: [], PN: {}, pct: () => '–' };
  vm.createContext(sandbox);
  vm.runInContext(script, sandbox);
  vm.runInContext(`O={episodes:[],actions:[]}; accountTraffic={accounts:[],statuses:[]}; TA={config:{low:{enabled:true,ratio:0.3},surge:{enabled:false,factor:3},noData:{enabled:true,days:2},cooldownHours:24},basis:{metricRows:0,sampleRows:0},current:[]}`, sandbox);
  const out = vm.runInContext('vTraffic()', sandbox);
  assert.match(out, /异常提醒/);
  assert.match(out, /播放明显偏低/);
  assert.match(out, /id="alert-low-ratio" type="number" inputmode="decimal" min="1" max="99" step="1" value="30"/);
  assert.match(out, /id="alert-surge-enabled" ><span>|id="alert-surge-enabled" >/);
  assert.match(out, /保存提醒设置/);
});
