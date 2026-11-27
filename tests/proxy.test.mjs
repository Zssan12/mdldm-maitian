import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { upstreamPort, startSplitProxy, normalizeProxyConfig } from '../src/proxy.mjs';

test('split proxy routes domestic creator hosts to domesticPort and overseas hosts to overseasPort', () => {
  const cfg = normalizeProxyConfig({ enabled: true, domesticPort: 7897, overseasPort: 17897 });
  for (const host of ['creator.douyin.com', 'DOUYIN.COM.', 'member.bilibili.com', 'creator.xiaohongshu.com', 'channels.weixin.qq.com']) {
    assert.equal(upstreamPort(host, cfg), 7897, `${host} should route to domestic`);
  }
  for (const host of ['studio.youtube.com', 'x.com', 'www.instagram.com', 'www.threads.com', 'chromewebstore.google.com']) {
    assert.equal(upstreamPort(host, cfg), 17897, `${host} should route to overseas`);
  }
  const withSuffix = normalizeProxyConfig({ enabled: true, domesticPort: 7897, overseasPort: 17897, domesticSuffixes: ['.douyin.com'] });
  assert.equal(upstreamPort('live.douyin.com', withSuffix), 7897);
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

  const r1 = await httpGet('http://creator.douyin.com/creator-micro/home');
  assert.equal(r1.status, 200);
  assert.equal(r1.body, 'domestic:http://creator.douyin.com/creator-micro/home');

  const r2 = await httpGet('http://studio.youtube.com/channel/test');
  assert.equal(r2.status, 200);
  assert.equal(r2.body, 'overseas:http://studio.youtube.com/channel/test');

  const c1 = await connectReq('creator.douyin.com:443');
  assert.match(c1, /X-Upstream: domestic/);

  const c2 = await connectReq('x.com:443');
  assert.match(c2, /X-Upstream: overseas/);

  assert.equal(hits.length, 4);
});
