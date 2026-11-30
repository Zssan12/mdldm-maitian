import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';

test('http-utils enforces methods, content-type, JSON/raw size limits, and same-origin', async (t) => {
  const { send, requireMethod, requireJsonContentType, readJson, readRawBody, sameOriginOk } = await import('../src/http-utils.mjs');
  const srv = http.createServer(async (req, res) => {
    if (req.url === '/only-post') {
      if (!requireMethod(req, res, 'POST')) return;
      if (!requireJsonContentType(req, res)) return;
      const body = await readJson(req, { strict: true }).catch(() => null);
      if (!body) return send(res, 400, { error: 'bad json' });
      return send(res, 200, { ok: true, got: body, sameOrigin: sameOriginOk(req) });
    }
    if (req.url === '/raw') {
      const { tooBig, buffer } = await readRawBody(req, 8);
      return send(res, tooBig ? 413 : 200, { tooBig, size: buffer.length });
    }
    send(res, 404, { error: 'not found' });
  });
  srv.listen(0, '127.0.0.1');
  t.after(() => srv.close());
  await once(srv, 'listening');
  const base = `http://127.0.0.1:${srv.address().port}`;

  const r405 = await fetch(`${base}/only-post`);
  assert.equal(r405.status, 405);
  assert.equal(r405.headers.get('allow'), 'POST');

  const r415 = await fetch(`${base}/only-post`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' });
  assert.equal(r415.status, 415);

  const r400 = await fetch(`${base}/only-post`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{bad' });
  assert.equal(r400.status, 400);

  const r200 = await fetch(`${base}/only-post`, { method: 'POST', headers: { 'content-type': 'application/json; charset=utf-8', origin: 'https://evil.example' }, body: '{"x":1}' });
  assert.equal(r200.status, 200);
  const j200 = await r200.json();
  assert.deepEqual(j200, { ok: true, got: { x: 1 }, sameOrigin: false });

  const rRawOk = await fetch(`${base}/raw`, { method: 'POST', body: '1234' });
  assert.equal(rRawOk.status, 200);
  assert.deepEqual(await rRawOk.json(), { tooBig: false, size: 4 });

  const rRawBig = await fetch(`${base}/raw`, { method: 'POST', body: '1234567890' });
  assert.equal(rRawBig.status, 413);
});

test('bridge-client parses management config.toml and fetches JSON with bearer auth', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-bridge-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tomlPath = path.join(dir, 'config.toml');
  fs.writeFileSync(tomlPath, '[management]\nport = 9921\ntoken = "secret-tok"\n[other]\nfoo = "bar"\n');

  const { bridgeConfigOf, readBridgeManagement, bridgeToken, fetchBridgeJson, readJsonFile } = await import('../src/bridge-client.mjs');
  const cfg = { gateway: { bridgeHome: dir, bridgeConfig: tomlPath } };
  const resolved = bridgeConfigOf(cfg);
  assert.equal(resolved.bridgeConfig, tomlPath);
  assert.equal(bridgeToken(tomlPath), 'secret-tok');
  assert.deepEqual(readBridgeManagement(cfg), { url: 'http://127.0.0.1:9921', token: 'secret-tok' });
  assert.deepEqual(readJsonFile(path.join(dir, 'missing.json'), { empty: true }), { empty: true });

  let seenAuth = '';
  const mockFetch = async (url, init) => {
    seenAuth = init.headers.authorization;
    return { ok: true, status: 200, json: async () => ({ data: { roles: [{ name: 'gjiang' }] } }) };
  };
  const out = await fetchBridgeJson(cfg, '/api/v1/roles', { fetchFn: mockFetch });
  assert.equal(seenAuth, 'Bearer secret-tok');
  assert.equal(out.ok, true);
  assert.equal(out.data.data.roles[0].name, 'gjiang');
});

test('muse-bridge proxies JSON and normalizes upstream error & unreachable 502', async (t) => {
  const srv = http.createServer((req, res) => {
    if (req.url === '/v1/ok') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ready: 2 }));
      return;
    }
    res.writeHead(422, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ detail: { error: { message: '格式不对' } } }));
  });
  srv.listen(0, '127.0.0.1');
  t.after(() => srv.close());
  await once(srv, 'listening');
  const prevUrl = process.env.MAITIAN_MUSE_BRIDGE_URL;
  process.env.MAITIAN_MUSE_BRIDGE_URL = `http://127.0.0.1:${srv.address().port}`;
  t.after(() => {
    if (prevUrl === undefined) delete process.env.MAITIAN_MUSE_BRIDGE_URL;
    else process.env.MAITIAN_MUSE_BRIDGE_URL = prevUrl;
  });

  const { proxyMuseBridge } = await import('../src/muse-bridge.mjs');
  const r1 = await proxyMuseBridge({ method: 'GET', apiPath: '/v1/ok' });
  assert.deepEqual(r1, { status: 200, body: { ready: 2 } });

  const r2 = await proxyMuseBridge({ method: 'POST', apiPath: '/v1/bad', body: { text: 'x' } });
  assert.deepEqual(r2, { status: 422, body: { error: '格式不对' } });

  process.env.MAITIAN_MUSE_BRIDGE_URL = 'http://127.0.0.1:1';
  const r3 = await proxyMuseBridge({ method: 'GET', apiPath: '/v1/ok', timeoutMs: 500 });
  assert.equal(r3.status, 502);
  assert.match(r3.body.error, /连不上 MuseBridge/);
});

test('account-common shares port/profile reservation across bilibili, douyin, and xhs', async () => {
  const { collectReservedResources, normalizeSocialAccounts, resolveSocialTarget } = await import('../src/account-common.mjs');
  const cfg = {
    chromePort: 9333,
    chromeProfile: '/tmp/main-prof',
    bilibiliAccounts: [{ id: 'b2', name: 'B2', chromePort: 25001, chromeProfile: '/tmp/b2' }],
    douyinAccounts: [{ id: 'd2', name: 'D2', chromePort: 25002, chromeProfile: '/tmp/d2' }],
  };
  const res = collectReservedResources(cfg, { exclude: 'xhs' });
  assert.ok(res.ports.has(9333));
  assert.ok(res.ports.has(25001));
  assert.ok(res.ports.has(25002));
  assert.ok(res.profiles.has(path.resolve('/tmp/b2')));
  assert.ok(res.profiles.has(path.resolve('/tmp/d2')));

  assert.throws(() => normalizeSocialAccounts(cfg, [{ id: 'x2', name: 'X2', chromePort: 25002 }], { platform: 'xhs', label: '小红书' }), /端口与其他账号冲突/);
  const list = normalizeSocialAccounts(cfg, [{ id: 'x2', name: 'X2' }], { platform: 'xhs', label: '小红书' });
  assert.equal(list.length, 1);
  assert.equal(resolveSocialTarget([{ id: 'xhs@x2', accountId: 'x2', shortName: 'X2', name: '小红书 · X2' }], 'X2', { emptyError: 'empty', notFoundLabel: '小红书账号' }).id, 'xhs@x2');
});

test('discoverColabHomes auto-discovers and numerically sorts .colab-acct*-home dirs, with explicit config override and fallback', async (t) => {
  const { discoverColabHomes, bridgeConfigOf, colabAccountLabel } = await import('../src/bridge-client.mjs');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-colab-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  // 无扩展目录时仅返回主目录；不存在的目录也安全回退
  assert.deepEqual(discoverColabHomes(home), [home]);
  assert.deepEqual(discoverColabHomes(path.join(home, 'missing')), [path.join(home, 'missing')]);

  // 创建多个账号目录（含两位数编号）以及非账号目录/普通文件干扰项
  fs.mkdirSync(path.join(home, '.colab-acct10-home'));
  fs.mkdirSync(path.join(home, '.colab-acct3-home'));
  fs.mkdirSync(path.join(home, '.colab-acct2-home'));
  fs.mkdirSync(path.join(home, '.colab-render'));
  fs.mkdirSync(path.join(home, '.colab-watchdog'));
  fs.writeFileSync(path.join(home, '.colab-acct4-home'), 'not-a-dir');

  const expected = [
    home,
    path.join(home, '.colab-acct2-home'),
    path.join(home, '.colab-acct3-home'),
    path.join(home, '.colab-acct10-home'),
  ];
  assert.deepEqual(discoverColabHomes(home), expected);
  assert.deepEqual(bridgeConfigOf({}, { homeDir: home }).colabHomes, expected);

  // 显式 config.gateway.colabHomes 优先
  const custom = [path.join(home, '.colab-acct3-home')];
  assert.deepEqual(bridgeConfigOf({ gateway: { colabHomes: custom } }, { homeDir: home }).colabHomes, custom);

  // 展示名：主目录为「主号」，扩展目录为 acctN
  assert.equal(colabAccountLabel(home, home), '主号');
  assert.equal(colabAccountLabel(path.join(home, '.colab-acct3-home'), home), 'acct3');
});
