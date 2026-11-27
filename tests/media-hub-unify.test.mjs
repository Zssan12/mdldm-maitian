import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';

import { resolveMediaHubConfig, startMediaHubSupervisor } from '../src/media-hub-supervisor.mjs';

const ROOT = path.resolve(new URL('..', import.meta.url).pathname);

test('unified /assets page, auth gate, ?key redirect, Range streaming proxy, and CSRF guard work end-to-end', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-assets-unify-'));
  const cfgPath = path.join(tmp, 'config.json');
  const dbPath = path.join(tmp, 'hub.db');
  fs.mkdirSync(path.join(tmp, 'projects'), { recursive: true });

  // Fake upstream media-asset-hub server on loopback
  const seenRequests = [];
  const fakeVideo = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz');
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      seenRequests.push({
        method: req.method,
        url: req.url,
        cookie: req.headers.cookie || '',
        range: req.headers.range || '',
        body: Buffer.concat(chunks).toString('utf8'),
      });
      if (req.url === '/api/health') {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, rss_mb: 42.5, thumb_cache: { count: 1, bytes: 1024 } }));
        return;
      }
      if (req.url.startsWith('/api/items?') && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ total: 1, page: 1, page_size: 24, items: [{ id: 7, filename: 'demo.mp4', stage: '高清成片', size_bytes: 1024 }] }));
        return;
      }
      if (req.url === '/api/items/7' && req.method === 'PATCH') {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ item: { id: 7, ...JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') } }));
        return;
      }
      if (req.url === '/api/items/7/stream') {
        const range = req.headers.range;
        if (range === 'bytes=4-9') {
          res.writeHead(206, {
            'content-type': 'video/mp4',
            'accept-ranges': 'bytes',
            'content-range': `bytes 4-9/${fakeVideo.length}`,
            'content-length': '6',
          });
          res.end(fakeVideo.subarray(4, 10));
          return;
        }
        res.writeHead(200, { 'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'content-length': String(fakeVideo.length) });
        res.end(fakeVideo);
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const upstreamUrl = `http://127.0.0.1:${upstream.address().port}`;

  const prevCfg = process.env.MAITIAN_CONFIG;
  const prevDb = process.env.MAITIAN_DB;
  const prevUpstream = process.env.MAITIAN_MEDIA_HUB_URL;
  process.env.MAITIAN_CONFIG = cfgPath;
  process.env.MAITIAN_DB = dbPath;
  process.env.MAITIAN_MEDIA_HUB_URL = upstreamUrl;

  fs.writeFileSync(cfgPath, JSON.stringify({
    name: '麦田整合测试',
    web: { port: 0, key: 'assets-secret-key' },
    rootPath: path.join(tmp, 'projects'),
    chromeProfile: path.join(tmp, 'chrome-prof'),
    driver: 'direct',
  }, null, 2));

  const { db } = await import(`../src/db.mjs?t=${Date.now()}`);
  const { startWeb } = await import(`../src/web.mjs?t=${Date.now()}`);
  const srv = startWeb();
  t.after(async () => {
    await new Promise(r => srv.close(r));
    await new Promise(r => upstream.close(r));
    db.close();
    if (prevCfg === undefined) delete process.env.MAITIAN_CONFIG; else process.env.MAITIAN_CONFIG = prevCfg;
    if (prevDb === undefined) delete process.env.MAITIAN_DB; else process.env.MAITIAN_DB = prevDb;
    if (prevUpstream === undefined) delete process.env.MAITIAN_MEDIA_HUB_URL; else process.env.MAITIAN_MEDIA_HUB_URL = prevUpstream;
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  await once(srv, 'listening');
  const base = `http://127.0.0.1:${srv.address().port}`;
  const auth = { cookie: 'mt_key=assets-secret-key' };

  // 1. Unauthenticated access to /assets and /assets/api/* must return 401 and never hit upstream
  assert.equal((await fetch(`${base}/assets`)).status, 401);
  const apiUnauth = await fetch(`${base}/assets/api/health`);
  assert.equal(apiUnauth.status, 401);
  assert.equal((await apiUnauth.json()).error, '需要访问口令');
  assert.equal((await fetch(`${base}/assets/api/items/7/stream`)).status, 401);
  assert.equal(seenRequests.length, 0);

  // 2. /assets?key=... sets cookie and redirects to /assets
  const redir = await fetch(`${base}/assets?key=assets-secret-key`, { redirect: 'manual' });
  assert.equal(redir.status, 302);
  assert.equal(redir.headers.get('location'), '/assets');
  assert.match(redir.headers.get('set-cookie') || '', /mt_key=assets-secret-key/);

  // 3. Authenticated /assets HTML includes unified nav and relative /assets/api base (no hardcoded 8790 or 127.0.0.1)
  const pageRes = await fetch(`${base}/assets`, { headers: auth });
  assert.equal(pageRes.status, 200);
  const html = await pageRes.text();
  assert.match(html, /媒体素材库/);
  assert.match(html, /const API_BASE = '\/assets\/api'/);
  assert.doesNotMatch(html, /127\.0\.0\.1:8790/);

  // 4. board.html and mt.js both expose /assets navigation link
  const boardHtml = fs.readFileSync(path.join(ROOT, 'src/web/board.html'), 'utf8');
  const mtJs = fs.readFileSync(path.join(ROOT, 'src/web/mt.js'), 'utf8');
  assert.match(boardHtml, /href="\/assets">素材<\/a>/);
  assert.match(mtJs, /\['\/assets', '素材', 'assets'\]/);

  // 5. Proxied GET with query string & cookie stripping
  const listRes = await fetch(`${base}/assets/api/items?page=1&sort=smart`, { headers: auth });
  assert.equal(listRes.status, 200);
  const listJson = await listRes.json();
  assert.equal(listJson.items[0].filename, 'demo.mp4');
  assert.equal(seenRequests.at(-1).url, '/api/items?page=1&sort=smart');
  assert.equal(seenRequests.at(-1).cookie, '');

  // 6. Range 206 streaming proxy
  const rangeRes = await fetch(`${base}/assets/api/items/7/stream`, { headers: { ...auth, range: 'bytes=4-9' } });
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.headers.get('content-range'), `bytes 4-9/${fakeVideo.length}`);
  assert.equal(rangeRes.headers.get('accept-ranges'), 'bytes');
  assert.equal(await rangeRes.text(), '456789');

  // 7. Cross-site mutating request blocked; same-origin PATCH works
  const csrfRes = await fetch(`${base}/assets/api/items/7`, {
    method: 'PATCH',
    headers: { ...auth, 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' },
    body: JSON.stringify({ stage: '高清成片' }),
  });
  assert.equal(csrfRes.status, 403);

  const patchRes = await fetch(`${base}/assets/api/items/7`, {
    method: 'PATCH',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ stage: '高清成片', project: '测试项目' }),
  });
  assert.equal(patchRes.status, 200);
  const patchJson = await patchRes.json();
  assert.equal(patchJson.item.project, '测试项目');
});

test('media-hub supervisor enforces loopback 127.0.0.1 and manages child lifecycle', async (t) => {
  const cfg = resolveMediaHubConfig({ mediaHub: { host: '0.0.0.0', port: 19790 } });
  assert.equal(cfg.host, '127.0.0.1');
  assert.equal(cfg.port, 19790);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-media-sup-'));
  const pkgDir = path.join(tmp, 'media_hub');
  const hubHome = path.join(tmp, 'hub-home');
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(path.join(pkgDir, '__init__.py'), '');
  fs.writeFileSync(path.join(pkgDir, 'cli.py'), `
import argparse, json
from http.server import BaseHTTPRequestHandler, HTTPServer
p = argparse.ArgumentParser()
sub = p.add_subparsers(dest='cmd')
s = sub.add_parser('serve')
s.add_argument('--host', default='127.0.0.1')
s.add_argument('--port', type=int, default=8790)
a = p.parse_args()
class H(BaseHTTPRequestHandler):
    def log_message(self, *args): pass
    def do_GET(self):
        if self.path == '/api/health':
            b = json.dumps({'ok': True}).encode()
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(b)))
            self.end_headers()
            self.wfile.write(b)
HTTPServer((a.host, a.port), H).serve_forever()
`);

  // Find free port
  const probeSrv = http.createServer();
  probeSrv.listen(0, '127.0.0.1');
  await once(probeSrv, 'listening');
  const port = probeSrv.address().port;
  await new Promise(r => probeSrv.close(r));

  const prevNoMedia = process.env.HUB_NO_MEDIA_HUB;
  delete process.env.HUB_NO_MEDIA_HUB;
  const sup = await startMediaHubSupervisor({
    mediaHub: {
      dir: tmp,
      port,
      hubHome,
      python: '/usr/bin/python3',
    },
  }, { log() {}, error() {} });

  t.after(async () => {
    if (sup) await sup.stop();
    if (prevNoMedia !== undefined) process.env.HUB_NO_MEDIA_HUB = prevNoMedia;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  assert.ok(sup);
  assert.equal(await sup.ensureAlive(), true);
  const h = await fetch(`http://127.0.0.1:${port}/api/health`);
  assert.equal(h.status, 200);
  assert.equal((await h.json()).ok, true);

  await sup.stop();
  await assert.rejects(() => fetch(`http://127.0.0.1:${port}/api/health`));
});
