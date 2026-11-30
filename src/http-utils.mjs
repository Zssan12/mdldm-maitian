// 共享 HTTP 请求/响应与同源校验工具，统一各路由模块的状态码、JSON 解析与体长限制
const DEFAULT_MAX_JSON_BYTES = 20000; // 来源：沿用原 web.mjs readJson 20000 字节上限

/** 发送原始文本、Buffer 或 JSON 响应（默认禁用缓存）。 */
export function send(res, code, body, type = 'application/json; charset=utf-8', extra = {}) {
  if (res.headersSent || res.writableEnded) return;
  res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', ...extra });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

/** 发送 JSON 响应。 */
export function sendJson(res, status, payload, extra = {}) {
  send(res, status, payload, 'application/json; charset=utf-8', extra);
}

/** 校验请求方法是否允许；不通过时直接回复 405 与 Allow 头。 */
export function requireMethod(req, res, allowed) {
  const list = Array.isArray(allowed) ? allowed : [allowed];
  if (list.includes(req.method)) return true;
  send(res, 405, { error: '请求方法不支持' }, undefined, { allow: list.join(', ') });
  return false;
}

/** 校验请求 Content-Type 是否为 application/json；不通过时直接回复 415。 */
export function requireJsonContentType(req, res) {
  if (/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) return true;
  send(res, 415, { error: '请发送 JSON' });
  return false;
}

/** 读取并解析 JSON 请求体；strict=true 时格式错误抛 SyntaxError，否则回退 {}。 */
export function readJson(req, { maxBytes = DEFAULT_MAX_JSON_BYTES, strict = false } = {}) {
  return new Promise((res, rej) => {
    let b = '';
    req.on('data', (d) => {
      b += d;
      if (b.length > maxBytes) req.destroy();
    });
    req.on('end', () => {
      try { res(JSON.parse(b || '{}')); }
      catch (e) { strict ? rej(e) : res({}); }
    });
    req.on('error', rej);
  });
}

/** 读取有大小上限的原始二进制请求体。 */
export function readRawBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let tooBig = false;
    req.on('data', (d) => {
      total += d.length;
      if (total > maxBytes) {
        tooBig = true;
        req.resume();
        return;
      }
      chunks.push(d);
    });
    req.on('end', () => resolve({ tooBig, buffer: tooBig ? Buffer.alloc(0) : Buffer.concat(chunks) }));
    req.on('error', reject);
  });
}

/** 校验浏览器写操作是否同源（防跨站请求伪造）。 */
export function sameOriginOk(req) {
  if (req.headers['sec-fetch-site'] === 'cross-site') return false;
  const origin = req.headers.origin;
  if (!origin) return true;
  const proto = req.headers['x-forwarded-proto']
    || (req.socket?.encrypted || /https/.test(req.headers['cf-visitor'] || '') ? 'https' : 'http');
  return origin === `${proto}://${req.headers.host}`;
}
