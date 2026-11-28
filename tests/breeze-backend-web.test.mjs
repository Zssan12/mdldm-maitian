import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const close = srv => new Promise(resolve => srv.close(() => resolve()));

test('breeze backend API proxies the loopback gateway without hiding failures', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'maitian-breeze-web-'));
  const configFile = path.join(dir, 'config.json'), dbFile = path.join(dir, 'test.db');
  process.env.MAITIAN_CONFIG = configFile;
  process.env.MAITIAN_DB = dbFile;
  await writeFile(configFile, JSON.stringify({ rootPath: dir, web: { port: 0, key: 'test-breeze-key' } }));

  let backend = 'local';
  const choices = { local: 'Mac 本机', win3060: 'Win 3060 笔记本', colab: 'Colab' };
  const posts = [];
  const upstream = http.createServer((req, res) => {
    const sendJson = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.url !== '/backend') return sendJson(404, { error: 'not found' });
    if (req.method === 'GET') return sendJson(200, { default: backend, choices });
    if (req.method !== 'POST') return sendJson(405, { error: 'method' });
    let raw = '';
    req.on('data', chunk => raw += chunk);
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      posts.push(body);
      if (!choices[body.backend]) return sendJson(400, { error: `backend 只能是 ${Object.keys(choices)}` });
      backend = body.backend;
      sendJson(200, { default: backend, choices });
    });
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  process.env.BREEZE_GATEWAY_URL = `http://127.0.0.1:${upstream.address().port}`;

  const { db } = await import('../src/db.mjs');
  const { startWeb } = await import('../src/web.mjs');
  const srv = startWeb();
  t.after(async () => {
    if (srv.listening) await close(srv);
    if (upstream.listening) await close(upstream);
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  await once(srv, 'listening');

  const endpoint = `http://127.0.0.1:${srv.address().port}/api/breeze-backend`;
  const headers = { cookie: 'mt_key=test-breeze-key' };
  assert.equal((await fetch(endpoint)).status, 401);

  const initial = await fetch(endpoint, { headers }).then(r => r.json());
  assert.equal(initial.default, 'local');
  assert.equal(initial.choices.win3060, 'Win 3060 笔记本');

  const post = body => fetch(endpoint, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const invalid = await post({ backend: 'mars' });
  assert.equal(invalid.status, 400);
  assert.match((await invalid.json()).error, /backend 只能是/);

  const switched = await post({ backend: 'win3060' }).then(r => r.json());
  assert.equal(switched.default, 'win3060');
  assert.deepEqual(posts.at(-1), { backend: 'win3060' });
  assert.equal((await fetch(endpoint, { headers }).then(r => r.json())).default, 'win3060');

  assert.equal((await fetch(endpoint, { method: 'PUT', headers })).status, 405);
  assert.equal((await fetch(endpoint, { method: 'POST', headers, body: '{}' })).status, 415);

  await close(upstream);
  const unreachable = await fetch(endpoint, { headers });
  assert.equal(unreachable.status, 502);
  assert.match((await unreachable.json()).error, /Breeze 配音网关不可达/);
});
