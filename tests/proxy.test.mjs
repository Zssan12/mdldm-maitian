import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import {
  upstreamPort,
  startSplitProxy,
  normalizeProxyConfig,
  ensurePersistentSplitProxy,
  probeSplitProxy,
  stopPersistentSplitProxy,
  resolveBrowserProxyPlan,
} from '../src/proxy.mjs';

const getFreePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.once('error', reject);
  s.listen(0, '127.0.0.1', () => {
    const port = s.address().port;
    s.close(() => resolve(port));
  });
});

test('split proxy routes domestic creator hosts + CDN/QR/upload suffixes to domesticPort and overseas hosts to overseasPort', () => {
  const cfg = normalizeProxyConfig({ enabled: true, domesticPort: 7897, overseasPort: 17897 });
  const domesticSamples = [
    'creator.douyin.com',
    'DOUYIN.COM.',
    'sso.douyin.com',
    'passport.douyin.com',
    'p3-pc.douyinpic.com',
    'lf3-cdn-tos.bytescm.com',
    'lf-ucenter-web.yhgfb-cn-static.com',
    'lf-zt.douyin.com',
    'lf3-static.bytegoofy.com',
    'mon.zijieapi.com',
    'v3-web.douyinvod.com',
    'sf1-cdn-tos.douyinstatic.com',
    'p9-sign.byteimg.com',
    'member.bilibili.com',
    'passport.bilibili.com',
    'i0.hdslb.com',
    'upos-sz-mirrorcos.bilivideo.com',
    'creator.xiaohongshu.com',
    'edith.xiaohongshu.com',
    'sns-webpic-qc.xhscdn.com',
    'channels.weixin.qq.com',
    'res.wx.qq.com',
    'mmbiz.qpic.cn',
    'zhuanlan.zhihu.com',
  ];
  for (const host of domesticSamples) {
    assert.equal(upstreamPort(host, cfg), 7897, `${host} should route to domestic`);
  }
  const overseasSamples = [
    'studio.youtube.com',
    'www.youtube.com',
    'x.com',
    'api.twitter.com',
    'www.instagram.com',
    'www.threads.com',
    'chromewebstore.google.com',
  ];
  for (const host of overseasSamples) {
    assert.equal(upstreamPort(host, cfg), 17897, `${host} should route to overseas`);
  }
  const customSuffix = normalizeProxyConfig({ enabled: true, domesticPort: 7897, overseasPort: 17897, domesticSuffixes: ['.example-cn.test'] });
  assert.equal(upstreamPort('cdn.example-cn.test', customSuffix), 7897);
  assert.equal(upstreamPort('p3-pc.douyinpic.com', customSuffix), 17897);
});

test('resolveBrowserProxyPlan routes isolated Douyin/Bilibili Chrome directly to persistent domesticPort and default Chrome to split daemon', () => {
  const proxyCfg = { enabled: true, listenPort: 17898, domesticPort: 7897, overseasPort: 17897 };
  const def = { chromePort: 9333, chromeProfile: '/tmp/hub/default' };

  const dy = resolveBrowserProxyPlan(proxyCfg, {
    id: 'douyin@jieguang', platform: 'douyin', chromePort: 27347, chromeProfile: '/tmp/hub/default-douyin/jieguang',
  }, def);
  assert.deepEqual(dy, { mode: 'domestic', url: 'http://127.0.0.1:7897', port: 7897 });

  const biliSub = resolveBrowserProxyPlan(proxyCfg, {
    id: 'bilibili@sub', platform: 'bilibili', chromePort: 24001, chromeProfile: '/tmp/hub/default-accounts/sub',
  }, def);
  assert.deepEqual(biliSub, { mode: 'domestic', url: 'http://127.0.0.1:7897', port: 7897 });

  // Legacy default single-account Douyin sharing default Chrome must keep split proxy for overseas platforms
  const sharedDefault = resolveBrowserProxyPlan(proxyCfg, {
    id: 'douyin', platform: 'douyin', chromePort: 9333, chromeProfile: '/tmp/hub/default',
  }, def);
  assert.equal(sharedDefault.mode, 'split-daemon');
  assert.equal(sharedDefault.port, 17898);

  const mainChrome = resolveBrowserProxyPlan(proxyCfg, { chromePort: 9333, chromeProfile: '/tmp/hub/default' }, def);
  assert.equal(mainChrome.mode, 'split-daemon');
  assert.equal(mainChrome.port, 17898);

  const disabled = resolveBrowserProxyPlan({ enabled: false }, { id: 'douyin@jieguang', platform: 'douyin' }, def);
  assert.deepEqual(disabled, { mode: 'none', url: null, port: null });
});

test('startSplitProxy forwards HTTP and CONNECT traffic to the matching local upstream port', async (t) => {
  const hits = [];
  const makeMockProxy = (label) => new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      hits.push([label, 'HTTP', req.url]);
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(`${label}:${req.url}`);
    });
    srv.on('connect', (req, client) => {
      hits.push([label, 'CONNECT', req.url]);
      client.write(`HTTP/1.1 200 Connection Established\r\nX-Upstream: ${label}\r\n\r\n`);
      client.end();
    });
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });

  const domestic = await makeMockProxy('domestic');
  const overseas = await makeMockProxy('overseas');
  const proxy = await startSplitProxy({
    enabled: true,
    domesticPort: domestic.address().port,
    overseasPort: overseas.address().port,
  });
  t.after(async () => {
    await proxy.close();
    await new Promise(r => domestic.close(r));
    await new Promise(r => overseas.close(r));
  });

  const httpGet = (targetUrl) => new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port: proxy.port, method: 'GET', path: targetUrl, headers: { host: new URL(targetUrl).host } }, res => {
      let body = '';
      res.on('data', d => body += d);
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.end();
  });

  const connectReq = (authority) => new Promise((resolve, reject) => {
    const sock = net.connect(proxy.port, '127.0.0.1', () => {
      sock.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
    });
    let data = '';
    sock.on('data', d => data += d.toString());
    sock.on('end', () => resolve(data));
    sock.on('error', reject);
  });

  const r1 = await httpGet('http://p3-pc.douyinpic.com/qr.png');
  assert.equal(r1.status, 200);
  assert.equal(r1.body, 'domestic:http://p3-pc.douyinpic.com/qr.png');

  const r2 = await httpGet('http://studio.youtube.com/channel/test');
  assert.equal(r2.status, 200);
  assert.equal(r2.body, 'overseas:http://studio.youtube.com/channel/test');

  const c1 = await connectReq('i0.hdslb.com:443');
  assert.match(c1, /X-Upstream: domestic/);

  const c2 = await connectReq('x.com:443');
  assert.match(c2, /X-Upstream: overseas/);

  assert.equal(hits.length, 4);
});

test('ensurePersistentSplitProxy spawns a detached reusable daemon that survives caller calls and stops cleanly', async (t) => {
  const makeMockProxy = (label) => new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(`${label}:${req.url}`);
    });
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });

  const domestic = await makeMockProxy('dom');
  const overseas = await makeMockProxy('ovr');
  const listenPort = await getFreePort();
  t.after(async () => {
    await stopPersistentSplitProxy(listenPort);
    await new Promise(r => domestic.close(r));
    await new Promise(r => overseas.close(r));
  });

  const cfg = {
    enabled: true,
    listenPort,
    domesticPort: domestic.address().port,
    overseasPort: overseas.address().port,
  };

  const first = await ensurePersistentSplitProxy(cfg);
  assert.equal(first.mode, 'split-daemon');
  assert.equal(first.reused, false);
  assert.equal(first.port, listenPort);
  assert.ok(Number.isInteger(first.pid) && first.pid !== process.pid);

  // Second call reuses the exact same daemon PID
  const second = await ensurePersistentSplitProxy(cfg);
  assert.equal(second.reused, true);
  assert.equal(second.pid, first.pid);

  // Health endpoint responds and traffic routes properly
  const health = await probeSplitProxy(listenPort);
  assert.equal(health?.pid, first.pid);
  const body = await new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1', port: listenPort, method: 'GET',
      path: 'http://sso.douyin.com/qr', headers: { host: 'sso.douyin.com' },
    }, res => {
      let s = '';
      res.on('data', d => s += d);
      res.on('end', () => resolve(s));
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(body, 'dom:http://sso.douyin.com/qr');

  assert.equal(await stopPersistentSplitProxy(listenPort), true);
  assert.equal(await probeSplitProxy(listenPort), null);
});
