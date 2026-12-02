// z家（原麦田）：本地网页 HTTP 网关入口（鉴权、静态资源分发、路由编排与服务监听）
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './feishu.mjs';
import { accessEmail } from './access.mjs';
import { initLogin, sessionOk, handleLogin } from './login.mjs';
import { proxyMediaHub } from './media-hub-proxy.mjs';
import { send } from './http-utils.mjs';
import { SRC_DIR, ROOT_DIR, lanAddrs, thumb, latestPublished, readEpisodeProject, widgetScript, widgetData, widgetPage } from './web-views.mjs';
import { handleAdminRoutes } from './web-routes-admin.mjs';
import { handleMediaRoutes } from './web-routes-media.mjs';
import { handleRemakeRoutes } from './web-routes-remake.mjs';
import { handlePublishRoutes } from './web-routes-publish.mjs';
import { handleStudyRoutes } from './web-routes-study.mjs';
import { handleKanbanRoutes } from './web-routes-kanban.mjs';

const tokenEq = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

const HTML_PAGES = {
  '/p': 'pages.html',
  '/assets': 'assets.html',
  '/assets/': 'assets.html',
  '/home': 'home.html',
  '/study': 'study.html',
  '/kanban': 'kanban.html',
  '/board': 'board.html',
  '/': 'board.html',
};

function createWebContext() {
  let W = config.web || { port: 8787, key: '' };
  return {
    actions: [],
    get W() { return W; },
    syncW() { W = config.web || W; },
  };
}

async function handlePublicAndAuth(req, res, u, ctx) {
  const W = ctx.W;
  if (/^\/static\/icon-\d+\.png$/.test(u.pathname)) {
    send(res, 200, fs.readFileSync(path.join(SRC_DIR, 'web', path.basename(u.pathname))), 'image/png', { 'cache-control': 'max-age=86400' });
    return true;
  }
  if (u.pathname === '/api/widget/img') {
    if (!W.widgetToken || !tokenEq(u.searchParams.get('t'), W.widgetToken)) { send(res, 401, ''); return true; }
    let f = null;
    if (u.searchParams.get('k') === 'avatar') f = W.avatar && path.resolve(ROOT_DIR, W.avatar);
    else { const ep = latestPublished(); const pj = ep && (readEpisodeProject(ep.dir) || {}); const rel = pj && ((pj.covers || {})[u.searchParams.get('k') || '4x3'] || Object.values(pj.covers || {})[0]); f = rel && path.join(ep.dir, rel); }
    if (!f || !fs.existsSync(f)) { send(res, 404, ''); return true; }
    const t = thumb(f, Math.min(800, +u.searchParams.get('w') || 400));
    send(res, 200, fs.readFileSync(t || f), t ? 'image/jpeg' : 'image/png', { 'cache-control': 'max-age=1800' });
    return true;
  }
  if (u.pathname === '/api/widget/code') {
    if (W.widgetToken && tokenEq(u.searchParams.get('t'), W.widgetToken)) send(res, 200, widgetScript(req, 'maitian-widget.js', W), 'text/javascript; charset=utf-8');
    else send(res, 401, '');
    return true;
  }
  if (u.pathname === '/api/widget') {
    if (W.widgetToken && tokenEq(u.searchParams.get('t') || req.headers['x-widget-token'], W.widgetToken)) send(res, 200, widgetData(W));
    else send(res, 401, { error: '小组件口令不对' });
    return true;
  }
  if (u.pathname === '/manifest.webmanifest') {
    send(res, 200, { name: config.name || 'z家', short_name: config.name || 'z家', start_url: '/', display: 'standalone', background_color: '#f4f3ef', theme_color: '#f4f3ef', icons: [{ src: '/static/icon-512.png', sizes: '512x512', type: 'image/png' }] }, 'application/manifest+json');
    return true;
  }
  const LOGIN = W.login === 'feishu' && config.feishuWebhook;
  if (LOGIN && await handleLogin(req, res, u, send)) return true;
  const cookieKey = ((req.headers.cookie || '').match(/mt_key=([^;]+)/) || [])[1];
  if (W.key && cookieKey !== W.key && !(LOGIN && sessionOk(req)) && !(await accessEmail(req, W.access))) {
    if (u.searchParams.get('key') === W.key) {
      const dest = (u.pathname === '/p' || u.pathname === '/board' || u.pathname === '/assets' || u.pathname === '/home' || u.pathname === '/study' || u.pathname === '/kanban') ? u.pathname : '/';
      send(res, 302, '', 'text/plain', { 'set-cookie': `mt_key=${W.key}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax`, location: dest });
      return true;
    }
    const isApi = u.pathname.startsWith('/api/') || u.pathname.startsWith('/assets/api/');
    if (LOGIN) { isApi ? send(res, 401, { error: '需要登录' }) : send(res, 302, '', 'text/plain', { location: '/login' }); return true; }
    if (isApi) { send(res, 401, { error: '需要访问口令' }); return true; }
    send(res, 401, '<meta charset="utf-8"><body style="font:16px system-ui;padding:40px">需要访问口令。请用带 <code>?key=…</code> 的地址打开一次。</body>', 'text/html; charset=utf-8');
    return true;
  }
  return false;
}

function handleStaticAndPages(req, res, u, ctx) {
  if (u.pathname.startsWith('/static/')) {
    const f = path.join(SRC_DIR, 'web', path.basename(u.pathname));
    if (!/\.(css|js|png|svg)$/.test(f) || !fs.existsSync(f)) { send(res, 404, ''); return true; }
    const type = f.endsWith('.css') ? 'text/css; charset=utf-8' : f.endsWith('.png') ? 'image/png' : f.endsWith('.svg') ? 'image/svg+xml' : 'text/javascript; charset=utf-8';
    send(res, 200, fs.readFileSync(f), type);
    return true;
  }
  const htmlFile = HTML_PAGES[u.pathname];
  if (htmlFile) {
    send(res, 200, fs.readFileSync(path.join(SRC_DIR, 'web', htmlFile)), 'text/html; charset=utf-8');
    return true;
  }
  if (u.pathname === '/widget') {
    if (!ctx.W.widgetToken) { send(res, 404, '<meta charset="utf-8">没配 config.web.widgetToken', 'text/html; charset=utf-8'); return true; }
    send(res, 200, widgetPage(widgetScript(req, 'maitian-loader.js', ctx.W)), 'text/html; charset=utf-8');
    return true;
  }
  return false;
}

async function handle(req, res, ctx) {
  const u = new URL(req.url, 'http://x');
  if (await handlePublicAndAuth(req, res, u, ctx)) return;
  if (u.pathname.startsWith('/assets/api/')) { await proxyMediaHub(req, res, u, config); return; }
  if (handleStaticAndPages(req, res, u, ctx)) return;
  for (const router of [handleAdminRoutes, handleMediaRoutes, handleRemakeRoutes, handlePublishRoutes, handleStudyRoutes, handleKanbanRoutes]) {
    if (await router(req, res, u, ctx)) return;
  }
  send(res, 404, { error: 'not found' });
}

export function startWeb({ retryBind = false, onFatalError = null } = {}) {
  const ctx = createWebContext();
  const reqHandler = (req, res) => { handle(req, res, ctx).catch((e) => { try { send(res, 500, { error: e.message }); } catch {} }); };
  const srv = http.createServer(reqHandler);
  // 手机经 Tailscale 上传大视频进云盘，Node 默认 300 秒收完请求体的限制会掐断，放宽到 1 小时
  const REQUEST_TIMEOUT_MS = 3600_000;
  srv.requestTimeout = REQUEST_TIMEOUT_MS;
  const extraServers = [];
  initLogin(ROOT_DIR);
  let attempts = 0;
  let fallbackTried = false;
  srv.once('listening', () => console.log(`z家网页：http://localhost:${ctx.W.port}/?key=${ctx.W.key}`));

  const trySplitBind = () => {
    fallbackTried = true;
    // 若仅因 Tailscale Serve 等占用特定虚拟网卡地址导致 0.0.0.0 EADDRINUSE，则回退到 127.0.0.1 + 局域网 IP 分别监听
    srv.listen(ctx.W.port, '127.0.0.1', () => {
      for (const ip of lanAddrs()) {
        const s2 = http.createServer(reqHandler);
        s2.requestTimeout = REQUEST_TIMEOUT_MS;
        s2.on('error', () => {});
        s2.listen(ctx.W.port, ip);
        extraServers.push(s2);
      }
    });
  };

  const origClose = srv.close.bind(srv);
  srv.close = (cb) => {
    for (const s2 of extraServers) { try { s2.closeAllConnections?.(); s2.close(); } catch {} }
    return origClose(cb);
  };
  const origCloseAll = srv.closeAllConnections?.bind(srv);
  srv.closeAllConnections = () => {
    for (const s2 of extraServers) { try { s2.closeAllConnections?.(); } catch {} }
    origCloseAll?.();
  };

  const listen = () => srv.listen(ctx.W.port, '0.0.0.0');
  srv.on('error', (e) => {
    if (e.code === 'EADDRINUSE' && !fallbackTried && Number(ctx.W.port) > 0 && (!retryBind || attempts >= 3)) {
      trySplitBind();
      return;
    }
    if (retryBind && e.code === 'EADDRINUSE' && attempts < 15) {
      attempts++;
      setTimeout(fallbackTried ? () => srv.listen(ctx.W.port, '127.0.0.1') : listen, 500);
      return;
    }
    console.error('z家网页没起来：' + e.message);
    if (onFatalError) onFatalError(e);
    else if (retryBind) process.exit(1);
  });
  listen();
  return srv;
}
