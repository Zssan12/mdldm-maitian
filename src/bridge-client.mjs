// Bothouse 桥配置读取、management token 解析与只读 JSON 工具
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOME = os.homedir();
const COLAB_ACCT_DIR_RE = /^\.colab-acct(\d+)-home$/;

/** 自动发现本机 Colab 账号主目录：主目录在前，其后按编号升序排列 .colab-acct<N>-home 目录。 */
export function discoverColabHomes(homeDir = HOME) {
  const found = [];
  try {
    for (const entry of fs.readdirSync(homeDir, { withFileTypes: true })) {
      const m = entry.name.match(COLAB_ACCT_DIR_RE);
      if (!m) continue;
      const fullPath = path.join(homeDir, entry.name);
      const isDir = entry.isDirectory() || (entry.isSymbolicLink() && (() => {
        try { return fs.statSync(fullPath).isDirectory(); } catch { return false; }
      })());
      if (isDir) found.push({ num: Number(m[1]), name: entry.name, path: fullPath });
    }
  } catch {
    return [homeDir];
  }
  found.sort((a, b) => (a.num - b.num) || a.name.localeCompare(b.name));
  return [homeDir, ...found.map(item => item.path)];
}

/** 将 Colab 主目录路径转为展示名（主目录显示「主号」，其余去掉 .colab- 前缀与 -home 后缀）。 */
export function colabAccountLabel(homePath, primaryHome = HOME) {
  const tag = path.basename(homePath);
  return tag === path.basename(primaryHome) ? '主号' : tag.replace(/^\.colab-|-home$/g, '');
}

/** 安全读取 JSON 文件，读取或解析失败返回 fallback。 */
export function readJsonFile(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return fallback; }
}

/** 解析 z家 网关与 Bothouse 桥路径及基础配置。 */
export function bridgeConfigOf(config = {}, { homeDir = HOME } = {}) {
  const g = config.gateway || {};
  const bridgeHome = g.bridgeHome || path.join(HOME, '.cc-connect-maomao');
  return {
    bridgeHome,
    bridgeConfig: g.bridgeConfig || path.join(bridgeHome, 'config.toml'),
    bridgeData: g.bridgeData || path.join(bridgeHome, 'data'),
    management: g.management || 'http://127.0.0.1:9820',
    nezha: g.nezha || 'ws://127.0.0.1:8008/api/v1/ws/server',
    nezhaUrl: g.nezhaUrl || '',
    bothouseUrl: g.bothouseUrl || '',
    inspirationUrl: g.inspirationUrl || '', // 灵感收藏箱（本机 Karakeep）的网址
    macName: g.macName || 'Mac mini',
    win: g.win === false ? null : {
      host: (g.win || {}).host || '100.97.84.11',
      user: (g.win || {}).user || 'zxy',
      name: (g.win || {}).name || 'Win3060 笔记本',
    }, // 来源：wiki win3060-laptop（Tailscale IP、SSH 用户 zxy）
    macbook: g.macbook === false ? null : {
      host: (g.macbook || {}).host || 'macbook',
      name: (g.macbook || {}).name || 'MacBook Pro',
    }, // 来源：wiki win3060-laptop 2026-11-29（本机 ~/.ssh/config 别名 macbook 登 MacBook Pro）
    auMac: g.auMac && typeof g.auMac === 'object' ? {
      host: g.auMac.host || '100.112.15.49',
      user: g.auMac.user || 'au-admin',
      key: g.auMac.key || '',
      name: g.auMac.name || '澳洲 Mac mini',
      remoteLabel: g.auMac.remoteLabel || '澳洲出口 · Tailscale',
    } : null,
    servers: Array.isArray(g.servers) ? g.servers.filter(s => s && s.host).map(s => ({
      name: s.name || s.host,
      host: s.host,
      user: s.user || '',
      port: s.port || '',
      key: s.key || '',
      country: s.country || '',
      order: Number.isFinite(+s.order) ? +s.order : 0,
      nezhaName: s.nezhaName || '',
    })) : [],
    retiredServers: Array.isArray(g.retiredServers) ? g.retiredServers.map(String) : [],
    colabHomes: Array.isArray(g.colabHomes) ? g.colabHomes : discoverColabHomes(homeDir),
    sharedAccounts: Array.isArray(g.sharedAccounts) ? g.sharedAccounts : [], // 和别人共用的号，如 colab:acct3、flow:<gflow 配置名>
    boardFile: g.boardFile || path.join(bridgeHome, 'team', 'board.jsonl'), // 桥的任务板（BOARD_DIR）
  };
}

/** 从 Bothouse config.toml 的 [management] 段读取管理端口和 Bearer token；文件不存在返回 null。 */
export function readBridgeManagement(config = {}) {
  const g = config.gateway || {};
  const cfg = bridgeConfigOf(config);
  try {
    const t = fs.readFileSync(cfg.bridgeConfig, 'utf8');
    const sec = t.split(/^\[management\]\s*$/m)[1] || '';
    const block = sec.split(/^\[/m)[0] || '';
    const token = (block.match(/^\s*token\s*=\s*"([^"]*)"/m) || [])[1] || '';
    const port = (block.match(/^\s*port\s*=\s*(\d+)/m) || [])[1] || '9820';
    return { url: (g.management || `http://127.0.0.1:${port}`).replace(/\/+$/, ''), token };
  } catch {
    return null;
  }
}

/** 仅读取管理接口 token 字符串（文件不存在返回空串）。 */
export function bridgeToken(bridgeConfigFile) {
  try {
    const t = fs.readFileSync(bridgeConfigFile, 'utf8');
    const sec = t.split(/^\[management\]\s*$/m)[1] || '';
    return ((sec.split(/^\[/m)[0]).match(/^\s*token\s*=\s*"([^"]*)"/m) || [])[1] || '';
  } catch {
    return '';
  }
}

/** 请求 Bothouse 桥管理 JSON 接口（自动附带 Bearer token 与超时）。 */
export async function fetchBridgeJson(config = {}, endpoint, { timeoutMs = 6000, fetchFn = fetch, token, baseUrl } = {}) {
  const info = readBridgeManagement(config);
  const urlBase = (baseUrl || info?.url || bridgeConfigOf(config).management).replace(/\/+$/, '');
  const tok = token ?? info?.token ?? '';
  try {
    const r = await fetchFn(`${urlBase}${endpoint}`, {
      headers: tok ? { authorization: 'Bearer ' + tok } : {},
      signal: AbortSignal.timeout(timeoutMs),
    });
    const data = await r.json().catch(() => null);
    if (!r.ok || !data) {
      return { ok: false, status: r.status, data, error: data?.error || ('HTTP ' + r.status) };
    }
    return { ok: true, status: r.status, data, error: '' };
  } catch (e) {
    return { ok: false, status: 0, data: null, error: e.message };
  }
}
