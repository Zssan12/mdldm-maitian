// 本机分流代理：国内创作者平台及静态资源/上传域名走 Clash 国内直连规则端口（默认 7897），
// 海外平台走海外专用代理（默认 17897）。
// 两条分支都走本地 Clash 监听，不做代理失效时的直连回退，避免海外或风控流量串线。
//
// 生命周期说明：
// - 抖音/B站专用隔离 Chrome 只访问国内平台，直接连常驻 127.0.0.1:7897，不经本进程。
// - 多平台默认 Chrome 需要国内外分流时，通过 ensurePersistentSplitProxy 复用或拉起独立常驻进程
//   （固定本地端口，默认 17898），CLI 退出时不关闭，确保留给用户扫码或人工点发布的窗口不断网。
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PROXY_SERVICE_NAME = 'maitian-split-proxy';
export const HEALTH_PATH = '/__maitian_proxy_health';

// 来源：沿用本机 ~/.claude/ccbag-browser/automation-proxy.mjs 与实测 Clash Verge DIRECT 规则
export const DEFAULT_DOMESTIC_HOSTS = [
  'bilibili.com', 'www.bilibili.com', 'member.bilibili.com', 'api.bilibili.com',
  'openupos.bilivideo.com',
  'douyin.com', 'www.douyin.com', 'creator.douyin.com',
  'xiaohongshu.com', 'www.xiaohongshu.com', 'creator.xiaohongshu.com',
  'channels.weixin.qq.com', 'channels.wechat.com', 'mp.weixin.qq.com', 'res.wx.qq.com',
  'zhihu.com', 'www.zhihu.com', 'zhuanlan.zhihu.com',
];

// 来源：核对本机 Clash Verge 运行规则（clash-verge.yaml DIRECT 列表）及四大国内平台二维码/静态资源/上传后缀
export const DEFAULT_DOMESTIC_SUFFIXES = [
  // 抖音 / 字节系（创作者后台、登录扫码、风控检测静态页、图片/静态资源、视频上传与点播）
  'douyin.com', 'douyincdn.com', 'douyinpic.com', 'douyinstatic.com',
  'douyinvod.com', 'douyinliving.com', 'douyinfe.com', 'douyinec.com',
  'iesdouyin.com', 'amemv.com', 'snssdk.com',
  'byteimg.com', 'bytedance.com', 'byted-static.com', 'bytescm.com', 'bytetos.com',
  'yhgfb-cn-static.com', 'bytegoofy.com', 'zijieapi.com', 'ibytedapm.com',
  'pstatp.com', 'zjcdn.com', 'toutiao.com', 'toutiaocdn.com', 'toutiaovod.com',
  // B站（创作者后台、登录、封面静态资源、分片上传）
  'bilibili.com', 'bilibili.cn', 'biliapi.com', 'biliapi.net',
  'bilivideo.com', 'bilivideo.cn', 'bilivideo.net',
  'hdslb.com', 'biliimg.com', 'b23.tv', 'acgvideo.com',
  'bilicdn1.com', 'bilicdn2.com', 'bilicdn3.com', 'bilicdn4.com', 'bilicdn5.com',
  // 小红书
  'xiaohongshu.com', 'xhscdn.com', 'xhscdn.net', 'xhslink.com',
  // 视频号 / 公众号
  'weixin.qq.com', 'wechat.com', 'wx.qq.com', 'qpic.cn', 'qlogo.cn',
  // 知乎
  'zhihu.com', 'zhimg.com',
];

export const DEFAULT_DOMESTIC_PORT = 7897; // 沿用本机 Clash 国内直连规则端口（~/.claude/ccbag-browser/automation-proxy.mjs）
export const DEFAULT_OVERSEAS_PORT = 17897; // 沿用本机悉尼专用代理端口（~/.claude/ccbag-browser/automation-proxy.mjs）
export const DEFAULT_SPLIT_PROXY_PORT = 17898; // 来源：紧邻本机 Clash 17897 端口且实测空闲，供多平台默认 Chrome 复用
const CONNECT_TIMEOUT_MS = 5000; // 沿用 automation-proxy.mjs CONNECT 建连超时（毫秒）
const HEALTH_TIMEOUT_MS = 1000;
const DAEMON_START_WAIT_MS = 4000;
const DAEMON_STOP_WAIT_MS = 2000;
const POLL_STEP_MS = 80; // 轮询间隔（毫秒）；来源：本地 loopback 探测兼顾响应速度与低开销

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const cleanDomain = (s) => String(s || '').trim().toLowerCase().replace(/^\./, '').replace(/\.$/, '');

export function normalizeProxyConfig(raw = {}, { defaultListenPort = 0 } = {}) {
  const domesticPort = Number.isInteger(raw.domesticPort) ? raw.domesticPort : DEFAULT_DOMESTIC_PORT;
  const overseasPort = Number.isInteger(raw.overseasPort) ? raw.overseasPort : DEFAULT_OVERSEAS_PORT;
  if (domesticPort < 1 || domesticPort > 65535 || overseasPort < 1 || overseasPort > 65535) {
    throw new Error('代理端口无效');
  }
  const hasListen = Number.isInteger(raw.listenPort) && raw.listenPort >= 0 && raw.listenPort <= 65535;
  const listenPort = hasListen ? raw.listenPort : defaultListenPort;
  const hosts = Array.isArray(raw.domesticHosts) && raw.domesticHosts.length ? raw.domesticHosts : DEFAULT_DOMESTIC_HOSTS;
  const suffixes = Array.isArray(raw.domesticSuffixes) ? raw.domesticSuffixes : DEFAULT_DOMESTIC_SUFFIXES;
  const cleanHosts = [...new Set(hosts.map(cleanDomain).filter(Boolean))].sort();
  const cleanSuffixes = [...new Set(suffixes.map(cleanDomain).filter(Boolean))].sort();
  const rulesDigest = createHash('sha256')
    .update(JSON.stringify({ domesticPort, overseasPort, hosts: cleanHosts, suffixes: cleanSuffixes }))
    .digest('hex')
    .slice(0, 16);
  return {
    enabled: raw.enabled === true,
    listenPort,
    domesticPort,
    overseasPort,
    domesticHosts: new Set(cleanHosts),
    domesticSuffixes: cleanSuffixes,
    rulesDigest,
  };
}

export function upstreamPort(host, proxyCfg) {
  const cfg = proxyCfg instanceof Set
    ? { domesticHosts: proxyCfg, domesticSuffixes: [], domesticPort: DEFAULT_DOMESTIC_PORT, overseasPort: DEFAULT_OVERSEAS_PORT }
    : (proxyCfg?.domesticHosts instanceof Set ? proxyCfg : normalizeProxyConfig(proxyCfg));
  const clean = cleanDomain(host);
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

export async function startSplitProxy(rawConfig = {}, { keepAlive = false } = {}) {
  const cfg = normalizeProxyConfig(rawConfig, { defaultListenPort: 0 });
  let listeningPort = cfg.listenPort;

  const server = http.createServer((request, response) => {
    if (request.method === 'GET' && request.url === HEALTH_PATH) {
      response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      response.end(JSON.stringify({
        ok: true,
        service: PROXY_SERVICE_NAME,
        pid: process.pid,
        port: listeningPort,
        domesticPort: cfg.domesticPort,
        overseasPort: cfg.overseasPort,
        rulesDigest: cfg.rulesDigest,
      }));
      return;
    }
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
  if (!keepAlive) server.unref();
  const addr = server.address();
  listeningPort = addr.port;
  return {
    server,
    port: addr.port,
    url: `http://127.0.0.1:${addr.port}`,
    rulesDigest: cfg.rulesDigest,
    close: () => new Promise(resolve => server.close(() => resolve())),
  };
}

export async function probeSplitProxy(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  try {
    const res = await fetch(`http://127.0.0.1:${port}${HEALTH_PATH}`, {
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
      redirect: 'error',
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (data?.ok === true && data?.service === PROXY_SERVICE_NAME && Number.isInteger(data?.pid)) return data;
    return null;
  } catch {
    return null;
  }
}

export async function stopPersistentSplitProxy(port) {
  const info = await probeSplitProxy(port);
  if (!info) return false;
  try { process.kill(info.pid, 'SIGTERM'); } catch { /* 已退出 */ }
  const deadline = Date.now() + DAEMON_STOP_WAIT_MS;
  while (Date.now() < deadline) {
    if (!(await probeSplitProxy(port))) return true;
    await sleep(POLL_STEP_MS);
  }
  return !(await probeSplitProxy(port));
}

// 供多平台默认 Chrome 复用或拉起独立常驻分流代理：
// 1. 若国内与海外端口相同，直接返回该上游端口，不再起额外进程；
// 2. 先探测固定端口上是否已有同配置的分流代理，有则直接复用；
// 3. 若配置已变更则平滑重启，否则 detached 启动独立进程，CLI 退出不断网。
export async function ensurePersistentSplitProxy(rawConfig = {}) {
  const cfg = normalizeProxyConfig(rawConfig, { defaultListenPort: DEFAULT_SPLIT_PROXY_PORT });
  if (cfg.domesticPort === cfg.overseasPort) {
    return {
      url: `http://127.0.0.1:${cfg.domesticPort}`,
      port: cfg.domesticPort,
      pid: null,
      mode: 'direct-upstream',
      persistent: true,
      reused: true,
    };
  }
  const port = cfg.listenPort || DEFAULT_SPLIT_PROXY_PORT;
  const existing = await probeSplitProxy(port);
  if (existing) {
    if (existing.domesticPort === cfg.domesticPort && existing.overseasPort === cfg.overseasPort && existing.rulesDigest === cfg.rulesDigest) {
      return {
        url: `http://127.0.0.1:${port}`,
        port,
        pid: existing.pid,
        mode: 'split-daemon',
        persistent: true,
        reused: true,
      };
    }
    await stopPersistentSplitProxy(port);
  }

  const payload = {
    enabled: true,
    listenPort: port,
    domesticPort: cfg.domesticPort,
    overseasPort: cfg.overseasPort,
    domesticHosts: [...cfg.domesticHosts],
    domesticSuffixes: cfg.domesticSuffixes,
  };
  const selfPath = fileURLToPath(import.meta.url);
  const proc = spawn(process.execPath, [selfPath, '--daemon'], {
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, MAITIAN_PROXY_CONFIG: JSON.stringify(payload) },
  });
  let spawnErr = null, exited = null;
  proc.on('error', e => { spawnErr = e; });
  proc.on('exit', code => { exited = code; });
  proc.unref();

  const deadline = Date.now() + DAEMON_START_WAIT_MS;
  while (Date.now() < deadline) {
    if (spawnErr) throw new Error(`本地分流代理启动失败：${spawnErr.message}`);
    const info = await probeSplitProxy(port);
    if (info && info.rulesDigest === cfg.rulesDigest) {
      return {
        url: `http://127.0.0.1:${port}`,
        port,
        pid: info.pid,
        mode: 'split-daemon',
        persistent: true,
        reused: false,
      };
    }
    if (exited !== null) break;
    await sleep(POLL_STEP_MS);
  }
  throw new Error(`本地分流代理端口 ${port} 启动失败（可能被其他程序占用，请在 config.json 的 proxy.listenPort 更换端口）`);
}

// 决定单个浏览器连接应使用的代理策略：
// - 独立隔离的国内平台浏览器（douyin@* / bilibili@*）直连常驻国内规则端口（7897），不依赖分流子进程
// - 多平台默认浏览器走常驻可复用分流代理（默认 17898 -> 国内 7897 / 海外 17897）
export function resolveBrowserProxyPlan(proxyConfig, options = {}, defaultBrowser = {}) {
  if (!proxyConfig?.enabled || options.proxyMode === 'none') {
    return { mode: 'none', url: null, port: null };
  }
  const cfg = normalizeProxyConfig(proxyConfig, { defaultListenPort: DEFAULT_SPLIT_PROXY_PORT });
  const targetPort = options.chromePort || defaultBrowser.chromePort || 9333;
  const targetProfile = options.chromeProfile ? path.resolve(options.chromeProfile) : defaultBrowser.chromeProfile;
  const isIsolated = (defaultBrowser.chromePort && targetPort !== defaultBrowser.chromePort)
    || (defaultBrowser.chromeProfile && targetProfile && targetProfile !== defaultBrowser.chromeProfile);
  const id = String(options.id || '');
  const isDomesticOnlyPlatform = options.platform === 'douyin' || options.platform === 'bilibili' || options.platform === 'xhs'
    || id.startsWith('douyin@') || id.startsWith('bilibili@') || id.startsWith('xhs@');
  const useDomesticDirect = options.proxyMode === 'domestic'
    || (options.proxyMode !== 'split' && isIsolated && isDomesticOnlyPlatform);

  if (useDomesticDirect || cfg.domesticPort === cfg.overseasPort) {
    return { mode: 'domestic', url: `http://127.0.0.1:${cfg.domesticPort}`, port: cfg.domesticPort };
  }
  return { mode: 'split-daemon', port: cfg.listenPort || DEFAULT_SPLIT_PROXY_PORT, config: proxyConfig };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain && process.argv.includes('--daemon')) {
  const raw = JSON.parse(process.env.MAITIAN_PROXY_CONFIG || '{}');
  const proxy = await startSplitProxy(raw, { keepAlive: true });
  const shutdown = () => { proxy.close().finally(() => process.exit(0)); };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
