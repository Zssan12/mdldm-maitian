// MuseBridge、Breeze 配音网关代理与 z家 总览网关路由
import { config } from './feishu.mjs';
import { collectMuseAccountsStatus } from './muse-status.mjs';
import { gatewayData, gatewayProfitData, bothouseJump } from './gateway.mjs';
import { proxyMuseBridge } from './muse-bridge.mjs';
import { send, readJson, requireMethod, requireJsonContentType } from './http-utils.mjs';
import { platformList } from './web-views.mjs';

const breezeGatewayUrl = () => (process.env.BREEZE_GATEWAY_URL || 'http://127.0.0.1:8798').replace(/\/+$/, '');
const BREEZE_TIMEOUT_MS = 1500; // 来源：沿用 service-health.mjs 本机回环 1500ms

async function breezeBackendProxy(method, payload) {
  let upstream;
  try {
    upstream = await fetch(`${breezeGatewayUrl()}/backend`, {
      method,
      headers: payload ? { 'content-type': 'application/json' } : undefined,
      body: payload ? JSON.stringify(payload) : undefined,
      signal: AbortSignal.timeout(BREEZE_TIMEOUT_MS),
    });
  } catch (e) {
    // SPEC：HTTP 502 表示网关或代理拿不到上游服务。
    return { status: 502, body: { error: 'Breeze 配音网关不可达：' + e.message } };
  }
  const data = await upstream.json().catch(() => null);
  if (!upstream.ok) return { status: upstream.status, body: { error: data?.error || `Breeze 配音网关返回 ${upstream.status}` } };
  if (!data || typeof data.default !== 'string' || !data.choices || typeof data.choices !== 'object') {
    // SPEC：HTTP 502 表示网关或代理收到的上游响应不能正常使用。
    return { status: 502, body: { error: 'Breeze 配音网关返回格式不对' } };
  }
  return { status: upstream.status, body: data };
}

export async function handleMediaRoutes(req, res, u) {
  if (u.pathname === '/api/muse-backup') {
    if (!requireMethod(req, res, ['GET', 'POST'])) return true;
    let body;
    if (req.method === 'POST') {
      if (!requireJsonContentType(req, res)) return true;
      const j = await readJson(req);
      if (typeof j.text !== 'string' || !j.text.trim()) { send(res, 400, { error: '把发货文本整段贴进来' }); return true; }
      body = { text: j.text };
    }
    const out = await proxyMuseBridge({ method: req.method, apiPath: '/v1/backup-accounts', body, config });
    send(res, out.status, out.body);
    return true;
  }

  if (u.pathname === '/api/muse-parse') {
    if (!requireMethod(req, res, 'POST')) return true;
    if (!requireJsonContentType(req, res)) return true;
    const j = await readJson(req);
    if (typeof j.text !== 'string' || !j.text.trim()) { send(res, 400, { error: '把发货文本整段贴进来' }); return true; }
    const out = await proxyMuseBridge({ method: 'POST', apiPath: '/v1/backup-accounts/parse', body: { text: j.text }, config });
    send(res, out.status, out.body);
    return true;
  }

  if (u.pathname === '/api/muse-relogin' || u.pathname === '/api/muse-slot-creds') {
    const creds = u.pathname === '/api/muse-slot-creds';
    if (!requireMethod(req, res, creds ? ['POST', 'DELETE'] : ['POST'])) return true;
    if (!requireJsonContentType(req, res)) return true;
    const j = await readJson(req);
    const slot = Number(j.slot);
    if (!Number.isInteger(slot) || slot < 1) { send(res, 400, { error: '要说是几号' }); return true; }
    let body = {};
    if (creds && req.method === 'POST') {
      if (typeof j.email === 'string') {
        if (!j.email.includes('@')) { send(res, 400, { error: '邮箱不对' }); return true; }
        body = { email: j.email, password: String(j.password || ''), totp_secret: String(j.totp_secret || ''), ...(typeof j.totp_url === 'string' ? { totp_url: j.totp_url } : {}) };
      } else if (typeof j.text === 'string' && j.text.trim()) {
        body = { text: j.text };
      } else {
        send(res, 400, { error: '把这个号的邮箱、密码、2FA密钥贴进来' });
        return true;
      }
    }
    const out = await proxyMuseBridge({
      method: req.method,
      apiPath: `/v1/pool/slots/${slot}/${creds ? 'credentials' : 'relogin'}`,
      body: req.method === 'POST' ? body : undefined,
      config,
    });
    send(res, out.status, out.body);
    return true;
  }

  if (u.pathname === '/api/muse-accounts') {
    if (!requireMethod(req, res, 'GET')) return true;
    send(res, 200, await collectMuseAccountsStatus(config));
    return true;
  }

  if (u.pathname === '/api/breeze-backend') {
    if (!requireMethod(req, res, ['GET', 'POST'])) return true;
    let payload;
    if (req.method === 'POST') {
      if (!requireJsonContentType(req, res)) return true;
      const body = await readJson(req);
      if (typeof body.backend !== 'string' || !body.backend.trim()) {
        // SPEC：HTTP 400 表示请求参数无效。
        send(res, 400, { error: '要切换的配音后端不能为空' });
        return true;
      }
      payload = { backend: body.backend.trim() };
    }
    const out = await breezeBackendProxy(req.method, payload);
    send(res, out.status, out.body);
    return true;
  }

  if (u.pathname === '/api/gateway') {
    if (!requireMethod(req, res, 'GET')) return true;
    const refresh = u.searchParams.get('refresh') === '1' || u.searchParams.get('refresh') === 'true';
    send(res, 200, await gatewayData(config, { platforms: platformList(), refresh }));
    return true;
  }

  if (u.pathname === '/api/newapi/profit') {
    if (!requireMethod(req, res, 'GET')) return true;
    const win = u.searchParams.get('window') === '24h' ? '24h' : 'today';
    const refresh = u.searchParams.get('refresh') === '1' || u.searchParams.get('refresh') === 'true';
    send(res, 200, await gatewayProfitData(config, { window: win, refresh }));
    return true;
  }

  if (u.pathname === '/go/bothouse') {
    const to = bothouseJump(config);
    if (to) send(res, 302, '', 'text/plain', { location: to, 'cache-control': 'no-store' });
    else send(res, 404, '<meta charset="utf-8">没配 config.gateway.bothouseUrl', 'text/html; charset=utf-8');
    return true;
  }

  return false;
}
