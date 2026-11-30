import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import vm from 'node:vm';

import { collectMuseAccountsStatus, parseProxySpec, readMuseJobs } from '../src/muse-status.mjs';

const ROOT = path.resolve(new URL('..', import.meta.url).pathname);

function makeAliasmodeDb(dbPath, profilesDir) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE profiles (
      id TEXT PRIMARY KEY,
      engine TEXT NOT NULL DEFAULT 'chromium',
      name TEXT NOT NULL DEFAULT '',
      proxy_json TEXT,
      cookies_json TEXT NOT NULL DEFAULT '[]',
      last_open_at INTEGER NOT NULL DEFAULT 0,
      trashed_at INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL DEFAULT 0,
      custom_no TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE launches (
      profile_id TEXT PRIMARY KEY,
      pid INTEGER NOT NULL,
      debug_port INTEGER NOT NULL,
      ws TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      user_data_dir TEXT,
      engine TEXT
    );
  `);
  // Create a Chromium Cookies SQLite DB for prof-4 to test standby session detection
  const ckDir = path.join(profilesDir, 'prof-4', 'Default', 'Network');
  fs.mkdirSync(ckDir, { recursive: true });
  const ckDb = new DatabaseSync(path.join(ckDir, 'Cookies'));
  ckDb.exec('CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT);');
  ckDb.prepare('INSERT INTO cookies (host_key, name, value) VALUES (?, ?, ?)').run('.muse.ai', 'hatch_sess', 'redacted');
  ckDb.close();
  return db;
}

async function startTcpEchoStub() {
  const srv = net.createServer((s) => s.destroy());
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  return srv;
}

async function startHttpJsonStub(handler) {
  const srv = http.createServer(handler);
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  return srv;
}

test('parseProxySpec handles JSON, URL, and object formats cleanly', () => {
  assert.deepEqual(parseProxySpec('{"type":"http","host":"127.0.0.1","port":17901,"node":"JP-01"}'), {
    host: '127.0.0.1', port: 17901, type: 'HTTP', nodeName: 'JP-01',
  });
  assert.deepEqual(parseProxySpec('socks5://127.0.0.1:17902'), {
    host: '127.0.0.1', port: 17902, type: 'SOCKS5', nodeName: '',
  });
  assert.deepEqual(parseProxySpec(''), { host: '127.0.0.1', port: null, type: '', nodeName: '' });
});

test('collectMuseAccountsStatus aggregates slot 1 MuseBridge + slots 2-5 AliasMode + proxy probes + unconfigured fallback', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-muse-status-'));
  const profilesDir = path.join(tmp, 'profiles');
  const dbPath = path.join(tmp, 'profiles.sqlite');
  const manifestPath = path.join(tmp, 'muse-5accounts-manifest.json');
  const tasksPath = path.join(tmp, 'tasks.json');
  const sockPath = path.join(tmp, 'mcp.sock');
  fs.writeFileSync(sockPath, '');

  const proxy1 = await startTcpEchoStub();
  const proxy2 = await startTcpEchoStub();
  const proxy3 = await startTcpEchoStub();
  // Dead port for slot 4 proxy failure verification
  const deadSrv = await startTcpEchoStub();
  const deadPort = deadSrv.address().port;
  await new Promise((r) => deadSrv.close(r));

  const cdp2 = await startHttpJsonStub((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify([{ type: 'page', url: 'https://muse.ai/thread/abc', title: 'Muse' }]));
  });
  const cdp3 = await startHttpJsonStub((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify([{ type: 'page', url: 'https://muse.ai/login', title: 'Sign in - Muse' }]));
  });
  const bridgeSrv = await startHttpJsonStub((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      ok: true,
      busy: true,
      active_task_id: 'vid_123',
      queued_or_running: 1,
      max_queued: 4,
      threads_count: 12,
      quota: { plan: 'Free plan', weekly_used_pct: 40, resets: '3 Dec', additional_left: '30B tokens left', fetched_at: 1795846340 },
    }));
  });
  const aliasApiSrv = await startHttpJsonStub((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ code: 0, msg: 'success' }));
  });

  const db = makeAliasmodeDb(dbPath, profilesDir);
  db.prepare('INSERT INTO profiles (id, engine, name, proxy_json, cookies_json, last_open_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('prof-2', 'chromium', 'Muse-2', JSON.stringify({ type: 'http', host: '127.0.0.1', port: proxy2.address().port }), JSON.stringify([{ domain: '.muse.ai', name: 'hatch_sess' }]), 1795850000, 1);
  db.prepare('INSERT INTO profiles (id, engine, name, proxy_json, cookies_json, last_open_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('prof-3', 'chromium', 'Muse-3', JSON.stringify({ type: 'http', host: '127.0.0.1', port: proxy3.address().port }), '[]', 1795850100, 2);
  db.prepare('INSERT INTO profiles (id, engine, name, proxy_json, cookies_json, last_open_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('prof-4', 'chromium', 'Muse-4', JSON.stringify({ type: 'http', host: '127.0.0.1', port: deadPort }), '[]', 1795850200, 3);
  // Alive launches for prof-2 and prof-3; prof-4 is closed standby; slot 5 is intentionally omitted (unconfigured)
  db.prepare('INSERT INTO launches (profile_id, pid, debug_port, ws, started_at) VALUES (?, ?, ?, ?, ?)')
    .run('prof-2', 99002, cdp2.address().port, 'ws://127.0.0.1/2', 1795850000);
  db.prepare('INSERT INTO launches (profile_id, pid, debug_port, ws, started_at) VALUES (?, ?, ?, ?, ?)')
    .run('prof-3', 99003, cdp3.address().port, 'ws://127.0.0.1/3', 1795850100);
  db.close();

  fs.writeFileSync(manifestPath, JSON.stringify({
    accounts: [
      { slot: 1, name: 'Muse-1 主号', env: 'ccbag', proxyPort: proxy1.address().port, clash_proxy_node: 'Oracle 出口', verified_exit_ip: '158.178.138.188' },
      { slot: 2, name: 'Muse-2 新加坡', env: 'aliasmode', profileId: 'prof-2', proxyPort: proxy2.address().port, nodeName: 'SG-02' },
      { slot: 3, name: 'Muse-3 日本', env: 'aliasmode', profileId: 'prof-3', proxyPort: proxy3.address().port, nodeName: 'JP-03' },
      { slot: 4, name: 'Muse-4 美国', env: 'aliasmode', profileId: 'prof-4', proxyPort: deadPort, nodeName: 'US-04' },
    ],
  }, null, 2));

  fs.writeFileSync(tasksPath, JSON.stringify({
    vid_123: { id: 'vid_123', object: 'video', status: 'running', session_key: 'demo', created_at: 1795854710 },
  }));

  t.after(async () => {
    for (const s of [proxy1, proxy2, proxy3, cdp2, cdp3, bridgeSrv, aliasApiSrv]) {
      await new Promise((r) => s.close(r));
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const result = await collectMuseAccountsStatus({}, {
    manifestPath,
    aliasmodeDbPath: dbPath,
    aliasmodeProfilesDir: profilesDir,
    aliasmodeApiUrl: `http://127.0.0.1:${aliasApiSrv.address().port}`,
    bridgeUrl: `http://127.0.0.1:${bridgeSrv.address().port}`,
    bridgeTasksPath: tasksPath,
    ccbagSockPath: sockPath,
    isPidAlive: (pid) => pid === 99002 || pid === 99003,
  });

  assert.equal(result.accounts.length, 5);
  assert.equal(result.summary.configured, 4);
  assert.equal(result.summary.busy, 1);
  assert.equal(result.summary.proxyOk, 3);
  assert.equal(result.summary.proxyConfigured, 4);
  assert.equal(result.summary.bridgeUp, true);
  assert.equal(result.summary.aliasmodeApiUp, true);

  const [a1, a2, a3, a4, a5] = result.accounts;
  assert.equal(a1.loginState, 'ok');
  assert.equal(a1.workState, 'busy');
  assert.equal(a1.proxy.nodeName, 'Oracle 出口');
  assert.equal(a1.verifiedExitIp, '158.178.138.188');
  assert.equal(a1.proxy.reachable, true);

  assert.equal(a2.windowState, 'open');
  assert.equal(a2.loginState, 'ok');
  assert.equal(a2.debugPort, cdp2.address().port);
  assert.equal(a2.proxy.reachable, true);

  assert.equal(a3.windowState, 'open');
  assert.equal(a3.loginState, 'not_logged_in');
  assert.equal(a3.proxy.reachable, true);

  assert.equal(a4.windowState, 'standby');
  assert.equal(a4.loginState, 'session_present');
  assert.equal(a4.proxy.reachable, false);
  assert.match(a4.error, /不通/);

  assert.equal(a5.configured, false);
  assert.equal(a5.windowState, 'unconfigured');
  assert.equal(a5.loginState, 'unconfigured');
});

test('Web /api/muse-accounts endpoint and board.html / pages.html render 5 accounts safely', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-muse-web-'));
  const cfgPath = path.join(tmp, 'config.json');
  const dbPath = path.join(tmp, 'hub.db');
  const manifestPath = path.join(tmp, 'manifest.json');
  const aliasDbPath = path.join(tmp, 'alias.sqlite');
  const tasksPath = path.join(tmp, 'tasks.json');
  fs.mkdirSync(path.join(tmp, 'projects'), { recursive: true });
  fs.writeFileSync(manifestPath, JSON.stringify({
    accounts: [
      { slot: 1, name: 'Muse-1 <主号>', env: 'ccbag', proxyPort: 65501, nodeName: 'Node<1>' },
      { slot: 2, name: 'Muse-2', env: 'aliasmode', profileId: 'p2', proxyPort: 65502, nodeName: 'JP-Node' },
    ],
  }));

  const prevCfg = process.env.MAITIAN_CONFIG;
  const prevDb = process.env.MAITIAN_DB;
  const prevManifest = process.env.MAITIAN_MUSE_MANIFEST;
  const prevAlias = process.env.MAITIAN_ALIASMODE_DB;
  const prevTasks = process.env.MAITIAN_MUSE_TASKS;
  const prevBridge = process.env.MAITIAN_MUSE_BRIDGE_URL;
  const prevAliasApi = process.env.MAITIAN_ALIASMODE_API;

  process.env.MAITIAN_CONFIG = cfgPath;
  process.env.MAITIAN_DB = dbPath;
  process.env.MAITIAN_MUSE_MANIFEST = manifestPath;
  process.env.MAITIAN_ALIASMODE_DB = aliasDbPath;
  process.env.MAITIAN_MUSE_TASKS = tasksPath;
  process.env.MAITIAN_MUSE_BRIDGE_URL = 'http://127.0.0.1:65509';
  process.env.MAITIAN_ALIASMODE_API = 'http://127.0.0.1:65510';

  fs.writeFileSync(cfgPath, JSON.stringify({
    name: '麦田Muse测试',
    web: { port: 0, key: 'muse-web-key' },
    rootPath: path.join(tmp, 'projects'),
    chromeProfile: path.join(tmp, 'chrome-prof'),
    driver: 'direct',
  }, null, 2));

  const { db } = await import(`../src/db.mjs?t=${Date.now()}`);
  await import('../src/followers.mjs');
  const { startWeb } = await import(`../src/web.mjs?t=${Date.now()}`);
  const srv = startWeb();
  t.after(async () => {
    await new Promise((r) => srv.close(r));
    db.close();
    const restore = (k, v) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; };
    restore('MAITIAN_CONFIG', prevCfg);
    restore('MAITIAN_DB', prevDb);
    restore('MAITIAN_MUSE_MANIFEST', prevManifest);
    restore('MAITIAN_ALIASMODE_DB', prevAlias);
    restore('MAITIAN_MUSE_TASKS', prevTasks);
    restore('MAITIAN_MUSE_BRIDGE_URL', prevBridge);
    restore('MAITIAN_ALIASMODE_API', prevAliasApi);
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  await once(srv, 'listening');
  const base = `http://127.0.0.1:${srv.address().port}`;
  const auth = { cookie: 'mt_key=muse-web-key' };

  const unauth = await fetch(`${base}/api/muse-accounts`);
  assert.equal(unauth.status, 401);

  const postMethod = await fetch(`${base}/api/muse-accounts`, { method: 'POST', headers: auth });
  assert.equal(postMethod.status, 405);

  const apiRes = await fetch(`${base}/api/muse-accounts`, { headers: auth });
  assert.equal(apiRes.status, 200);
  const musePayload = await apiRes.json();
  assert.equal(musePayload.accounts.length, 5);
  assert.equal(musePayload.accounts[0].name, 'Muse-1 <主号>');

  const ovRes = await fetch(`${base}/api/overview`, { headers: auth });
  assert.equal(ovRes.status, 200);
  const ov = await ovRes.json();
  assert.equal(ov.muse.accounts.length, 5);

  // Verify board.html & pages.html render Muse 5 accounts with HTML escaping
  const boardSrc = [...fs.readFileSync(path.join(ROOT, 'src/web/board.html'), 'utf8').matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)].map(x => x[1]).join('\n');
  const screenEl = { innerHTML: '' };
  const bCtx = vm.createContext({
    console, Date, URLSearchParams, innerWidth: 1300, performance, requestAnimationFrame() {},
    matchMedia: () => ({ matches: false }), setInterval() {}, clearInterval() {}, addEventListener() {},
    location: { search: '' },
    fetch: async () => ({ ok: true, json: async () => ov }),
    document: { querySelector: s => s === '#screen' ? screenEl : null, querySelectorAll: () => [], addEventListener() {}, body: { classList: { add() {} } } },
  });
  vm.runInContext(boardSrc, bCtx);
  await vm.runInContext('load()', bCtx);
  assert.match(screenEl.innerHTML, /Muse 5 账号状态/);
  assert.match(screenEl.innerHTML, /Muse-1 &lt;主号&gt;/);
  assert.match(screenEl.innerHTML, /Node&lt;1&gt;/);
  assert.doesNotMatch(screenEl.innerHTML, /<主号>|<1>/);
  assert.equal((screenEl.innerHTML.match(/data-muse-slot=/g) || []).length, 5);

  const pageSrc = fs.readFileSync(path.join(ROOT, 'src/web/mt.js'), 'utf8') + '\n'
    + fs.readFileSync(path.join(ROOT, 'src/web/pages.html'), 'utf8').match(/<script>([\s\S]*?)<\/script>/)[1].replace(/^load\(\); setInterval[^\n]*/m, '');
  const appEl = { innerHTML: '', querySelectorAll: () => [] };
  const pCtx = vm.createContext({
    location: { hash: '#/system', search: '' }, setInterval() {}, clearInterval() {}, setTimeout() {}, addEventListener() {},
    confirm: () => true,
    fetch: async (url) => ({ ok: url === '/api/overview' || url === '/api/integrations', status: 404, json: async () => url === '/api/overview' ? ov : { feishu: {}, site: {} } }),
    document: { createElement: () => ({}), querySelector: s => s === '#app' ? appEl : null, addEventListener() {}, body: { append() {} } },
  });
  vm.runInContext(pageSrc, pCtx);
  await vm.runInContext('load()', pCtx);
  assert.match(appEl.innerHTML, /Muse 5 账号池/);
  assert.match(appEl.innerHTML, /Muse-1 &lt;主号&gt;/);
  assert.match(appEl.innerHTML, /#5 Muse-5/);
});

test('collectMuseAccountsStatus merges 5-slot MuseBridge pool busy, quota, and isolation states', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-muse-pool-'));
  const profilesDir = path.join(tmp, 'profiles');
  const dbPath = path.join(tmp, 'profiles.sqlite');
  const manifestPath = path.join(tmp, 'manifest.json');
  const tasksPath = path.join(tmp, 'tasks.json');
  const sockPath = path.join(tmp, 'mcp.sock');
  fs.writeFileSync(sockPath, '');

  const proxy1 = await startTcpEchoStub();
  const proxy2 = await startTcpEchoStub();
  const bridgeSrv = await startHttpJsonStub((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      ok: true,
      driver: '5-account-pool',
      busy: true,
      active_task_id: 'vid_slot2',
      queued_or_running: 1,
      max_queued: 10,
      threads_count: 15,
      pool: { total_slots: 5, available_slots: 4, busy_slots: 1, open_windows: 2, idle_close_seconds: 120 },
      slots: [
        { slot: 1, busy: false, health: 'healthy', quota: { plan: 'Free plan', weekly_used_pct: 100, additional_left: '30B tokens left', fetched_at: 1795846340 } },
        { slot: 2, busy: true, active_task_id: 'vid_slot2', active_task_progress: 45, window_open: true, debug_port: 9334, on_virtual_screen: true, health: 'healthy', quota: { plan: 'Free plan', weekly_used_pct: 12, resets: '4 Dec', fetched_at: 1795859000 }, total_tasks: 2, completed_tasks: 1 },
        { slot: 3, busy: false, window_open: false, health: 'auth_expired', isolation_reason: '登录已过期', quota: null },
        { slot: 4, busy: false, window_open: false, health: 'face_verify', isolation_reason: 'Muse-4 卡在人脸验证', quota: { plan: 'Free plan', weekly_used_pct: 0, fetched_at: 1795859100 }, last_task_id: 'img_s4', last_task_status: 'completed' },
        { slot: 5, busy: false, window_open: false, health: 'quota_exhausted', isolation_reason: '本周额度已满', quota: { plan: 'Free plan', weekly_used_pct: 100, fetched_at: 1795859200 } },
      ],
    }));
  });
  const aliasApiSrv = await startHttpJsonStub((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ code: 0, msg: 'success' }));
  });

  const db = makeAliasmodeDb(dbPath, profilesDir);
  for (const s of [2, 3, 4, 5]) {
    db.prepare('INSERT INTO profiles (id, engine, name, proxy_json, cookies_json, last_open_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(`prof-${s}`, 'chromium', `Muse-${s}`, JSON.stringify({ type: 'http', host: '127.0.0.1', port: proxy2.address().port }), JSON.stringify([{ domain: '.muse.ai', name: 'hatch_sess' }]), 1795850000, s);
  }
  db.close();

  fs.writeFileSync(manifestPath, JSON.stringify({
    accounts: [
      { slot: 1, name: 'Muse-1', env: 'ccbag', proxyPort: proxy1.address().port, clash_proxy_node: 'Oracle' },
      { slot: 2, name: 'Muse-2', env: 'aliasmode', profileId: 'prof-2', proxyPort: proxy2.address().port, clash_proxy_node: 'JP-2' },
      { slot: 3, name: 'Muse-3', env: 'aliasmode', profileId: 'prof-3', proxyPort: proxy2.address().port, clash_proxy_node: 'JP-3' },
      { slot: 4, name: 'Muse-4', env: 'aliasmode', profileId: 'prof-4', proxyPort: proxy2.address().port, clash_proxy_node: 'JP-4' },
      { slot: 5, name: 'Muse-5', env: 'aliasmode', profileId: 'prof-5', proxyPort: proxy2.address().port, clash_proxy_node: 'JP-5' },
    ],
  }));
  fs.writeFileSync(tasksPath, JSON.stringify({
    vid_slot2: { id: 'vid_slot2', object: 'video', status: 'running', slot: 2, created_at: 1795859010 },
    img_s4: { id: 'img_s4', object: 'image.task', status: 'completed', slot: 4, created_at: 1795859005 },
  }));

  t.after(async () => {
    for (const s of [proxy1, proxy2, bridgeSrv, aliasApiSrv]) await new Promise((r) => s.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const res = await collectMuseAccountsStatus({}, {
    manifestPath,
    aliasmodeDbPath: dbPath,
    aliasmodeProfilesDir: profilesDir,
    aliasmodeApiUrl: `http://127.0.0.1:${aliasApiSrv.address().port}`,
    bridgeUrl: `http://127.0.0.1:${bridgeSrv.address().port}`,
    bridgeTasksPath: tasksPath,
    ccbagSockPath: sockPath,
  });

  assert.equal(res.summary.poolMode, '5-pool');
  assert.equal(res.summary.busy, 1);
  assert.equal(res.accounts[0].workState, 'idle');
  assert.equal(res.accounts[1].workState, 'busy');
  assert.equal(res.accounts[1].activeTaskProgress, 45);
  assert.equal(res.accounts[1].quota.weeklyUsedPct, 12);
  assert.equal(res.accounts[1].onVirtualScreen, true);
  assert.equal(res.accounts[2].loginState, 'not_logged_in');
  assert.equal(res.accounts[3].quota.weeklyUsedPct, 0);
  assert.equal(res.accounts[2].loginLabel, '登录失效 (已隔离)');
  assert.equal(res.accounts[3].loginState, 'not_logged_in');
  assert.equal(res.accounts[3].loginLabel, '卡在人脸验证');
  assert.equal(res.accounts[3].lastTask.id, 'img_s4');
  assert.equal(res.accounts[4].workState, 'cooldown');
  assert.match(res.accounts[4].error, /本周额度已满/);
});

test('readMuseJobs counts running/queued/today and hides upstream urls', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'musejobs-'));
  const f = path.join(dir, 'tasks.json');
  const now = new Date(2026, 10, 28, 22, 0, 0).getTime();
  const s = (h) => Math.floor(new Date(2026, 10, 28, h, 0, 0).getTime() / 1000);
  fs.writeFileSync(f, JSON.stringify({
    a: { id: 'a', object: 'video', status: 'running', created_at: s(21), session_key: 'p1', slot: 2, account_label: 'Muse-2', prompt: 'secret' },
    b: { id: 'b', object: 'video', status: 'queued', created_at: s(21), session_key: 'p1' },
    c: { id: 'c', object: 'video', status: 'completed', created_at: s(20), session_key: 'p2', slot: 1, result: { url: 'http://127.0.0.1:18610/v1/media/x.mp4', seconds: 10 } },
    d: { id: 'd', object: 'image.task', status: 'completed', created_at: s(19), session_key: 'p3' },
    e: { id: 'e', object: 'video', status: 'failed', created_at: s(18), session_key: 'p4', error: { message: 'boom at https://muse.ai/thread/zzz now' } },
    old: { id: 'old', object: 'video', status: 'completed', created_at: s(1) - 86400 },
  }));
  const m = readMuseJobs(f, now);
  assert.equal(m.running.length, 1);
  assert.equal(m.running[0].account, 'Muse-2');
  assert.equal(m.queued.length, 1);
  assert.deepEqual([m.today.completed, m.today.videos, m.today.failed, m.today.capped], [2, 1, 1, false]);
  const txt = JSON.stringify(m);
  assert.ok(!/muse\.ai|18610|secret/.test(txt), txt);
  assert.equal(m.recent[0].id, 'c');
});

test('collectMuseAccountsStatus hides stale failed task error once slot is healthy and recovered', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-muse-stale-err-'));
  const profilesDir = path.join(tmp, 'profiles');
  const dbPath = path.join(tmp, 'profiles.sqlite');
  const manifestPath = path.join(tmp, 'manifest.json');
  const tasksPath = path.join(tmp, 'tasks.json');
  const sockPath = path.join(tmp, 'mcp.sock');
  fs.writeFileSync(sockPath, '');

  const proxy = await startTcpEchoStub();
  const deadSrv = await startTcpEchoStub();
  const deadPort = deadSrv.address().port;
  await new Promise((r) => deadSrv.close(r));

  const bridgeSrv = await startHttpJsonStub((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      ok: true,
      driver: '5-account-pool',
      busy: false,
      slots: [
        {
          slot: 1,
          busy: false,
          health: 'healthy',
          consecutive_errors: 0,
          last_task_id: 'vid_s1_old',
          last_task_status: 'failed',
          last_finished_at: 1795916000,
          quota: { plan: 'Free plan', additional_left: '30B tokens left', fetched_at: 1795922000 },
        },
        {
          slot: 2,
          busy: false,
          health: 'healthy',
          consecutive_errors: 0,
          last_task_id: 'vid_s2_old',
          last_task_status: 'failed',
          last_finished_at: 1795916833,
          quota: { plan: '免费版', additional_left: '剩余 10 亿个口令', fetched_at: 1795922916 },
          quota_at: 1795922916,
        },
        {
          slot: 3,
          busy: false,
          health: 'healthy',
          consecutive_errors: 1,
          last_task_id: 'vid_s3_recent',
          last_task_status: 'failed',
          last_finished_at: 1795925000,
          quota: { plan: 'Free plan', additional_left: '1B tokens left', fetched_at: 1795919000 },
          quota_at: 1795919000,
        },
        {
          slot: 4,
          busy: false,
          health: 'healthy',
          consecutive_errors: 1,
          last_task_id: 'vid_s4_refreshed',
          last_task_status: 'failed',
          last_finished_at: 1795916000,
          quota: { plan: 'Free plan', additional_left: '1B tokens left', fetched_at: 1795922000 },
          quota_at: 1795922000,
        },
        {
          slot: 5,
          busy: false,
          health: 'auth_expired',
          isolation_reason: '登录已过期',
          consecutive_errors: 0,
          last_task_id: 'vid_s5_fail',
          last_task_status: 'failed',
          last_finished_at: 1795922000,
        },
      ],
    }));
  });

  const db = makeAliasmodeDb(dbPath, profilesDir);
  for (const s of [2, 3, 4, 5]) {
    const port = s === 5 ? deadPort : proxy.address().port;
    db.prepare('INSERT INTO profiles (id, engine, name, proxy_json, cookies_json, last_open_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(`prof-${s}`, 'chromium', `Muse-${s}`, JSON.stringify({ type: 'http', host: '127.0.0.1', port }), JSON.stringify([{ domain: '.muse.ai', name: 'hatch_sess' }]), 1795850000, s);
  }
  db.close();

  fs.writeFileSync(manifestPath, JSON.stringify({
    accounts: [
      { slot: 1, name: 'Muse-1', env: 'ccbag', proxyPort: proxy.address().port },
      { slot: 2, name: 'Muse-2', env: 'aliasmode', profileId: 'prof-2', proxyPort: proxy.address().port },
      { slot: 3, name: 'Muse-3', env: 'aliasmode', profileId: 'prof-3', proxyPort: proxy.address().port },
      { slot: 4, name: 'Muse-4', env: 'aliasmode', profileId: 'prof-4', proxyPort: proxy.address().port },
      { slot: 5, name: 'Muse-5', env: 'aliasmode', profileId: 'prof-5', proxyPort: deadPort },
    ],
  }));

  fs.writeFileSync(tasksPath, JSON.stringify({
    vid_s1_old: { id: 'vid_s1_old', object: 'video', status: 'failed', slot: 1, created_at: 1795915900, error: { message: '旧超时错误1' } },
    vid_s2_old: { id: 'vid_s2_old', object: 'video', status: 'failed', slot: 2, created_at: 1795916750, error: { message: 'muse.ai 页面加载或网关就绪超时' } },
    vid_s3_recent: { id: 'vid_s3_recent', object: 'video', status: 'failed', slot: 3, created_at: 1795924900, error: { message: '刚刚失败的超时' } },
    vid_s4_refreshed: { id: 'vid_s4_refreshed', object: 'video', status: 'failed', slot: 4, created_at: 1795915900, error: { message: '刷新额度前的超时' } },
    vid_s5_fail: { id: 'vid_s5_fail', object: 'video', status: 'failed', slot: 5, created_at: 1795921900, error: { message: '任务失败' } },
  }));

  t.after(async () => {
    for (const s of [proxy, bridgeSrv]) await new Promise((r) => s.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const res = await collectMuseAccountsStatus({}, {
    manifestPath,
    aliasmodeDbPath: dbPath,
    aliasmodeProfilesDir: profilesDir,
    aliasmodeApiUrl: 'http://127.0.0.1:65511',
    bridgeUrl: `http://127.0.0.1:${bridgeSrv.address().port}`,
    bridgeTasksPath: tasksPath,
    ccbagSockPath: sockPath,
  });

  assert.equal(res.accounts[0].error, '');
  assert.equal(res.accounts[1].error, '');
  assert.equal(res.accounts[2].error, '刚刚失败的超时');
  assert.equal(res.accounts[3].error, '');
  assert.match(res.accounts[4].error, /不通/);

  // Verify board.html shows bonus quota instead of stale error for Muse-2
  const boardSrc = [...fs.readFileSync(path.join(ROOT, 'src/web/board.html'), 'utf8').matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)]
    .map(x => x[1]).join('\n').replace(/^load\(\); setInterval[^\n]*/m, '');
  const bCtx = vm.createContext({
    console, Date, URLSearchParams, innerWidth: 1300, performance, requestAnimationFrame() {},
    matchMedia: () => ({ matches: false }), setInterval() {}, clearInterval() {}, addEventListener() {},
    location: { search: '' },
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    document: { querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, body: { classList: { add() {} } } },
  });
  vm.runInContext(boardSrc, bCtx);
  bCtx.__testMuse = res;
  const html = vm.runInContext('museSectionHTML(__testMuse)', bCtx);
  assert.doesNotMatch(html, /muse\.ai 页面加载或网关就绪超时/);
  assert.match(html, /赠送剩 10 亿/);
  assert.match(html, /最近失败/);
});

test('home.html and pages.html hide Muse recent completed/failed list, task keys, and local paths', () => {
  const mtJs = fs.readFileSync(path.join(ROOT, 'src/web/mt.js'), 'utf8');
  const inviteJs = fs.readFileSync(path.join(ROOT, 'src/web/muse-invite.js'), 'utf8');
  const homeScript = fs.readFileSync(path.join(ROOT, 'src/web/home.html'), 'utf8')
    .match(/<script>([\s\S]*?)<\/script>/)[1]
    .replace(/^csRender\(\); csLoad\(\); load\(\); setInterval[^\n]*/m, '');
  const makeEl = () => ({ className: '', innerHTML: '', dataset: {}, querySelector: () => ({ addEventListener() {} }), querySelectorAll: () => [], addEventListener() {}, contains: () => false });
  const hCtx = vm.createContext({
    console, Date, Math, Set, Map, Object, Array, Number, String, Boolean, JSON,
    setInterval() {}, clearInterval() {}, addEventListener() {},
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    document: { createElement: makeEl, querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, body: { append() {} } },
  });
  hCtx.window = hCtx;
  vm.runInContext(mtJs, hCtx);
  vm.runInContext(inviteJs, hCtx);
  vm.runInContext(homeScript, hCtx);
  hCtx.__jobs = {
    ok: true,
    running: [{ id: 'img_1', kind: '图片', status: 'running', project: 'autoremake-blackcat-1130-v3-kf_s10_c02', account: 'Muse-3', createdAt: Date.now() - 60000, error: '' }],
    queued: [],
    today: { completed: 5, failed: 2, videos: 3, capped: false },
    recent: [{ id: 'img_2', kind: '图片', status: 'failed', project: 'autoremake-blackcat-1130-v3-kf_s10_c02', account: 'Muse-5', createdAt: Date.now() - 120000, error: 'Muse 未返回媒体附件' }],
  };
  hCtx.__quota = [
    { slot: 1, label: 'Muse-1', loginState: 'ok', loginLabel: '已登录', bonusUsedPct: 2, bonusLeft: '300 亿', fetchedAt: Date.now(), invite: { code: 'ABC123', usesLeft: 10 } },
  ];
  const homeHtml = vm.runInContext('museCards(__jobs, __quota)', hCtx);
  assert.doesNotMatch(homeHtml, /最近完成和失败|autoremake-blackcat-1130-v3-kf_s10_c02|Muse 未返回媒体附件/);
  assert.match(homeHtml, /正在生成和排队/);
  assert.match(homeHtml, /Muse-3/);
  assert.match(homeHtml, /每个号赠送额度/);
  assert.match(homeHtml, /剩 300 亿/);

  const pagesScript = fs.readFileSync(path.join(ROOT, 'src/web/pages.html'), 'utf8')
    .match(/<script>([\s\S]*?)<\/script>/)[1]
    .replace(/^load\(\); setInterval[^\n]*/m, '');
  const pCtx = vm.createContext({
    console, Date, Math, Set, Map, Object, Array, Number, String, Boolean, JSON,
    location: { hash: '#/system', search: '' },
    setInterval() {}, clearInterval() {}, setTimeout() {}, addEventListener() {},
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    document: { createElement: makeEl, querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, body: { append() {} } },
  });
  pCtx.window = pCtx;
  vm.runInContext(mtJs, pCtx);
  vm.runInContext(inviteJs, pCtx);
  vm.runInContext(pagesScript, pCtx);
  pCtx.__sysMuse = {
    summary: { total: 5, configured: 5, readyOrLoggedIn: 5, windowOpen: 1, proxyOk: 5, proxyConfigured: 5, busy: 1 },
    bridge: { ok: true, pool: true },
    aliasmode: { apiUp: true },
    manifest: { found: true },
    accounts: [
      {
        slot: 1, name: 'Muse-1', env: 'ccbag', envLabel: 'CCBaga-B',
        loginState: 'ok', loginLabel: '已登录', workState: 'busy', workLabel: '忙碌中',
        profileId: 'automation-profile', debugPort: 39642, onVirtualScreen: true,
        activeTaskId: 'img_secret_123', activeTaskProgress: 40,
        lastTask: { id: 'img_old_456', status: 'failed' },
        proxy: { host: '127.0.0.1', port: 17897, reachable: true, latencyMs: 1, nodeName: 'Oracle' },
        quota: { plan: 'Free plan', bonusLeft: '300 亿' },
        error: 'ccbag-browser MCP socket unavailable: /Users/xinyangzhai/.claude/ccbag-browser/automation-run/mcp.sock',
      },
      {
        slot: 2, name: 'Muse-2', env: 'aliasmode', envLabel: 'AliasMode',
        loginState: 'ok', loginLabel: '已登录', workState: 'idle', workLabel: '空闲',
        profileId: '6h0btp86', proxy: { host: '127.0.0.1', port: 17902, reachable: true, nodeName: '新加坡' },
        quota: { plan: '免费版', bonusLeft: '28 亿' },
        error: 'Muse 未返回媒体附件，回复内容：I cannot attach it',
      },
    ],
  };
  const sysHtml = vm.runInContext('museSystemSectionHTML(__sysMuse)', pCtx);
  assert.doesNotMatch(sysHtml, /automation-profile|6h0btp86|CDP :39642|img_secret_123|img_old_456|最近任务|清单|\/Users\/|Muse 未返回媒体附件/);
  assert.match(sysHtml, /正在生成 \(40%\)/);
  assert.match(sysHtml, /浏览器未连上/);
  assert.match(sysHtml, /赠送剩 300 亿/);
});
