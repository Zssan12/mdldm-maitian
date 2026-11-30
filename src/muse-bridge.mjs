// MuseBridge 本机接口代理与凭据读取（密钥仅从本机 env 文件读，不进网页或配置表）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MUSE_BRIDGE_TIMEOUT_MS = 10000; // 来源：沿用原 web.mjs /api/muse-* 10 秒超时

/** 解析 MuseBridge 本机服务根地址。 */
export function museBridgeUrl(config = {}) {
  return (process.env.MAITIAN_MUSE_BRIDGE_URL ?? config.muse?.bridgeUrl ?? 'http://127.0.0.1:18610').replace(/\/$/, '');
}

/** 读取 MuseBridge 本地接口密钥（同 MuseBridge server.py ENV_FILE）。 */
export function museBridgeKey() {
  try {
    const raw = fs.readFileSync(path.join(os.homedir(), '.config/bothouse/muse-local.env'), 'utf8');
    return (raw.match(/^MUSE_LOCAL_API_KEY=(.+)$/m) || [])[1]?.trim() || '';
  } catch {
    return '';
  }
}

/** 统一转发请求至本机 MuseBridge 并规范化错误体。 */
export async function proxyMuseBridge({ method = 'GET', apiPath, body, timeoutMs = MUSE_BRIDGE_TIMEOUT_MS, config = {} }) {
  try {
    const r = await fetch(`${museBridgeUrl(config)}${apiPath}`, {
      method,
      ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
      headers: {
        authorization: `Bearer ${museBridgeKey()}`,
        ...(body !== undefined || method !== 'GET' ? { 'content-type': 'application/json' } : {}),
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      return { status: r.status, body: { error: data?.detail?.error?.message || data?.error || `MuseBridge HTTP ${r.status}` } };
    }
    return { status: 200, body: data };
  } catch (e) {
    return { status: 502, body: { error: `连不上 MuseBridge：${e.message}` } };
  }
}
