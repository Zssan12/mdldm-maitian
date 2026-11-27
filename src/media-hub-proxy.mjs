// 麦田媒体素材服务反向代理：将 /assets/api/* 安全透传到本机回环 127.0.0.1:8790 的 media-asset-hub
import http from 'node:http';
import https from 'node:https';

const ALLOWED_METHODS = new Set(['GET', 'HEAD', 'POST', 'PATCH']);
const FORWARD_REQ_HEADERS = ['content-type', 'content-length', 'range', 'if-range', 'if-modified-since', 'if-none-match', 'accept'];
const FORWARD_RES_HEADERS = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'cache-control', 'etag', 'last-modified', 'content-disposition'];

function sendJson(res, status, payload) {
  if (res.headersSent || res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

/** 解析媒体素材管理后端地址（优先环境变量，其次 config.mediaHub，默认本机回环 8790）。 */
export function resolveMediaHubUrl(config = {}) {
  if (process.env.MAITIAN_MEDIA_HUB_URL) return process.env.MAITIAN_MEDIA_HUB_URL.replace(/\/+$/, '');
  if (config.mediaHub?.url) return String(config.mediaHub.url).replace(/\/+$/, '');
  const host = config.mediaHub?.host || '127.0.0.1';
  const port = Number(config.mediaHub?.port) || 8790;
  return `http://${host}:${port}`;
}

/** 从媒体素材库查询已设为定稿的最终版本列表，供发片流程直接认这版。 */
export async function fetchFinalAssets({ project = '', stackKey = '', config = {} } = {}) {
  const base = resolveMediaHubUrl(config);
  const qs = new URLSearchParams();
  if (project) qs.set('project', project);
  if (stackKey) qs.set('stack_key', stackKey);
  const url = `${base}/api/finals${qs.toString() ? `?${qs.toString()}` : ''}`;
  // 来源：沿用 media-hub-supervisor.mjs 第39行 1500ms 本地回环超时
  const res = await fetch(url, { signal: AbortSignal.timeout(1500) });
  if (!res.ok) throw new Error(`媒体素材定稿查询失败: HTTP ${res.status}`);
  const data = await res.json();
  return Array.isArray(data.finals) ? data.finals : [];
}

function sameOriginOk(req) {
  if (req.headers['sec-fetch-site'] === 'cross-site') return false;
  const origin = req.headers.origin;
  if (!origin) return true;
  const proto = req.headers['x-forwarded-proto'] || (req.socket?.encrypted || /https/.test(req.headers['cf-visitor'] || '') ? 'https' : 'http');
  return origin === `${proto}://${req.headers.host}`;
}

/**
 * 将已鉴权的 /assets/api/* 请求流式代理至本地媒体素材后端 /api/*。
 * 保持 Range / 206 分段传输与低内存流式转发，不传递麦田口令 Cookie。
 */
export function proxyMediaHub(req, res, u, config = {}) {
  return new Promise((resolve) => {
    const method = (req.method || 'GET').toUpperCase();
    if (!ALLOWED_METHODS.has(method)) {
      res.writeHead(405, { 'content-type': 'application/json; charset=utf-8', allow: 'GET, HEAD, POST, PATCH' });
      res.end(JSON.stringify({ error: '不支持的请求方法' }));
      return resolve();
    }
    if ((method === 'POST' || method === 'PATCH') && !sameOriginOk(req)) {
      sendJson(res, 403, { error: '不接受其他网站发起的操作' });
      return resolve();
    }

    let upstreamBase;
    try {
      upstreamBase = new URL(resolveMediaHubUrl(config));
    } catch {
      sendJson(res, 500, { error: '媒体素材服务地址配置无效' });
      return resolve();
    }

    const upstreamPath = u.pathname.replace(/^\/assets\/api(?=\/|$)/, '/api') + (u.search || '');
    const headers = {};
    for (const key of FORWARD_REQ_HEADERS) {
      if (req.headers[key] !== undefined) headers[key] = req.headers[key];
    }
    headers.host = upstreamBase.host;

    const client = upstreamBase.protocol === 'https:' ? https : http;
    const proxyReq = client.request({
      protocol: upstreamBase.protocol,
      hostname: upstreamBase.hostname,
      port: upstreamBase.port || (upstreamBase.protocol === 'https:' ? 443 : 80),
      path: upstreamPath,
      method,
      headers,
    }, (proxyRes) => {
      const outHeaders = { 'x-content-type-options': 'nosniff' };
      for (const key of FORWARD_RES_HEADERS) {
        if (proxyRes.headers[key] !== undefined) outHeaders[key] = proxyRes.headers[key];
      }
      if (!outHeaders['cache-control']) outHeaders['cache-control'] = 'no-store';
      res.writeHead(proxyRes.statusCode || 502, outHeaders);
      proxyRes.pipe(res);
      proxyRes.on('end', resolve);
      proxyRes.on('error', () => {
        if (!res.writableEnded) res.destroy();
        resolve();
      });
    });

    const abortUpstream = () => {
      if (!proxyReq.destroyed) proxyReq.destroy();
      resolve();
    };
    req.on('aborted', abortUpstream);
    res.on('close', () => {
      if (!res.writableFinished) abortUpstream();
    });

    proxyReq.on('error', () => {
      sendJson(res, 502, { error: '媒体素材服务未启动或暂时不可用' });
      resolve();
    });

    if (method === 'GET' || method === 'HEAD') proxyReq.end();
    else req.pipe(proxyReq);
  });
}
