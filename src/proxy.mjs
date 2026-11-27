// 本机分流代理：国内创作者平台走 Clash 国内直连端口（默认 7897），其余流量走海外专用代理（默认 17897）。
// 与本机 ~/.claude/ccbag-browser/automation-proxy.mjs 保持同一套域名路由语义：
// 两条分支都走本地 Clash 监听，不做代理失效时的直连回退，避免海外或风控流量串线。
import http from 'node:http';
import net from 'node:net';

// 来源：沿用本机 ~/.claude/ccbag-browser/automation-proxy.mjs 的已验证国内直连域名清单，补充视频号与公众号后台域名
export const DEFAULT_DOMESTIC_HOSTS = [
  'bilibili.com', 'www.bilibili.com', 'member.bilibili.com', 'api.bilibili.com',
  'openupos.bilivideo.com',
  'douyin.com', 'www.douyin.com', 'creator.douyin.com',
  'xiaohongshu.com', 'www.xiaohongshu.com', 'creator.xiaohongshu.com',
  'channels.weixin.qq.com', 'mp.weixin.qq.com',
  'zhihu.com', 'www.zhihu.com', 'zhuanlan.zhihu.com',
];

const DEFAULT_DOMESTIC_PORT = 7897; // 沿用本机 Clash 国内直连端口（~/.claude/ccbag-browser/automation-proxy.mjs）
const DEFAULT_OVERSEAS_PORT = 17897; // 沿用本机悉尼专用代理端口（~/.claude/ccbag-browser/automation-proxy.mjs）
const CONNECT_TIMEOUT_MS = 5000; // 沿用 automation-proxy.mjs CONNECT 建连超时（毫秒）

export function normalizeProxyConfig(raw = {}) {
  const domesticPort = Number.isInteger(raw.domesticPort) ? raw.domesticPort : DEFAULT_DOMESTIC_PORT;
  const overseasPort = Number.isInteger(raw.overseasPort) ? raw.overseasPort : DEFAULT_OVERSEAS_PORT;
  if (domesticPort < 1 || domesticPort > 65535 || overseasPort < 1 || overseasPort > 65535) {
    throw new Error('代理端口无效');
  }
  const hosts = Array.isArray(raw.domesticHosts) && raw.domesticHosts.length ? raw.domesticHosts : DEFAULT_DOMESTIC_HOSTS;
  const suffixes = Array.isArray(raw.domesticSuffixes) ? raw.domesticSuffixes : [];
  return {
    enabled: raw.enabled === true,
    listenPort: Number.isInteger(raw.listenPort) && raw.listenPort >= 0 && raw.listenPort <= 65535 ? raw.listenPort : 0,
    domesticPort,
    overseasPort,
    domesticHosts: new Set(hosts.map(h => String(h).trim().toLowerCase().replace(/\.$/, '')).filter(Boolean)),
    domesticSuffixes: suffixes.map(s => String(s).trim().toLowerCase().replace(/^\./, '').replace(/\.$/, '')).filter(Boolean),
  };
}

export function upstreamPort(host, proxyCfg) {
  const cfg = proxyCfg instanceof Set ? { domesticHosts: proxyCfg, domesticSuffixes: [], domesticPort: DEFAULT_DOMESTIC_PORT, overseasPort: DEFAULT_OVERSEAS_PORT }
    : (proxyCfg?.domesticHosts instanceof Set ? proxyCfg : normalizeProxyConfig(proxyCfg));
  const clean = String(host || '').trim().toLowerCase().replace(/\.$/, '');
  if (cfg.domesticHosts.has(clean)) return cfg.domesticPort;
  if (cfg.domesticSuffixes.some(s => clean === s || clean.endsWith('.' + s))) return cfg.domesticPort;
  return cfg.overseasPort;
}

function endToEndHeaders(headers) {
  const excluded = new Set([
    'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
    'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade',
    ...String(headers.connection ?? '').toLowerCase().split(',').map(name => name.trim()),
  ]);
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !excluded.has(name)));
}

export async function startSplitProxy(rawConfig = {}) {
  const cfg = normalizeProxyConfig(rawConfig);
  const server = http.createServer((request, response) => {
    let target;
    try {
      target = new URL(request.url);
      if (target.protocol !== 'http:' || target.username || target.password) throw new Error();
    } catch {
      response.writeHead(400).end();
      return;
    }
    const upstream = http.request({
      hostname: '127.0.0.1',
      port: upstreamPort(target.hostname, cfg),
      method: request.method,
      path: target.href,
      headers: { ...endToEndHeaders(request.headers), host: target.host },
    }, reply => {
      response.writeHead(reply.statusCode, endToEndHeaders(reply.headers));
      reply.pipe(response);
    });
    upstream.on('error', () => {
      if (response.headersSent) response.destroy();
      else response.writeHead(502).end();
    });
    response.on('close', () => { if (!response.writableFinished) upstream.destroy(); });
    request.pipe(upstream);
  });

  server.on('connect', (request, client, head) => {
    const match = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+):(\d{1,5})$/i.exec(request.url);
    if (!match || !Number(match[2]) || Number(match[2]) > 65535) {
      client.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      return;
    }
    const upstream = net.connect(upstreamPort(match[1], cfg), '127.0.0.1');
    upstream.on('error', () => client.destroy());
    client.on('error', () => upstream.destroy());
    upstream.on('close', () => client.destroy());
    client.on('close', () => upstream.destroy());
    upstream.setTimeout(CONNECT_TIMEOUT_MS, () => upstream.destroy());
    upstream.once('connect', () => {
      upstream.setTimeout(0);
      upstream.write(`CONNECT ${request.url} HTTP/1.1\r\nHost: ${request.url}\r\n\r\n`);
      if (head.length) upstream.write(head);
      client.pipe(upstream).pipe(client);
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(cfg.listenPort, '127.0.0.1', resolve);
  });
  server.unref();
  const addr = server.address();
  return {
    server,
    port: addr.port,
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise(resolve => server.close(() => resolve())),
  };
}
