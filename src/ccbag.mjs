// CCBagB 浏览器客户端：z家 的所有浏览器操作都走用户授权给 AI 的 CCBagB（~/.claude/ccbag-browser），
// 不再自己起 Chrome。通道是 CCBagB 自带的 MCP 中继（ccbag-mcp.py，经本机守卫启动/连接共用的浏览器服务），
// 账号切换用 CCBagB 的 douyin-account.py（一号一资料夹，整夹对调）。
import { spawn, execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';

export const ROOT = process.env.CCBAG_ROOT || path.join(os.homedir(), '.claude', 'ccbag-browser');
export const PROFILE = path.join(ROOT, 'automation-profile');
const PY = '/usr/bin/python3';
const CALL_TIMEOUT = 180000;   // 沿用原 chrome-shim 单条 CDP 命令的 180 秒超时
const NEW_PAGE_TIMEOUT = 30000; // 沿用 MuseBridge 实测：经代理冷开页面 10 秒会超时，放宽到 30 秒

const currentRoot = () => process.env.CCBAG_ROOT || ROOT;

export function accountsTable(root = currentRoot()) {
  try { return JSON.parse(fs.readFileSync(path.join(root, 'accounts.json'), 'utf8')); }
  catch { return { active: '', accounts: {} }; }
}
export const activeAccount = () => accountsTable().active || '';

export function sanitizeCcbagName(raw) {
  return String(raw || '').replace(/\//g, '-').replace(/^\.+/, '').trim();
}

export function ensureCcbagAccount(preferredName, note = '', { fallbackId = '', usedNames = new Set(), root = currentRoot() } = {}) {
  const script = path.join(root, 'douyin-account.py');
  if (!fs.existsSync(script)) throw new Error(`找不到 CCBagB 账号脚本：${script}`);
  const tableAccounts = accountsTable(root).accounts || {};
  const base = sanitizeCcbagName(preferredName) || sanitizeCcbagName(fallbackId) || 'douyin';
  const alt = sanitizeCcbagName(fallbackId);
  const candidates = [base, ...(alt && alt !== base ? [alt] : [])];
  let name = candidates.find(c => !usedNames.has(c));
  if (!name) {
    let n = 2;
    while (usedNames.has(`${base}-${n}`) || tableAccounts[`${base}-${n}`]) n++;
    name = `${base}-${n}`;
  }
  const existed = !!tableAccounts[name];
  if (!existed) {
    try {
      execFileSync(PY, ['-I', script, 'add', name, String(note || '').slice(0, 200)], {
        env: { ...process.env, CCBAG_ROOT: root },
        encoding: 'utf8',
        timeout: 15000, // 来源：本机新建空资料夹与写入 accounts.json 通常毫秒级完成，15 秒足够兜底
      });
    } catch (e) {
      const msg = (e.stderr || e.stdout || e.message || '').toString().trim().split('\n').pop();
      throw new Error(`创建 CCBagB 资料夹「${name}」失败：${msg}`);
    }
  }
  return { name, created: !existed };
}

// 一条 MCP 会话（一个中继子进程）。断了下次调用自动重连。
export class CCBagClient {
  constructor() { this.proc = null; this.ready = null; this.seq = 0; this.waiting = new Map(); }
  connect() { return (this.ready ||= this.#start().catch(e => { this.ready = null; throw e; })); }
  async #start() {
    const proc = spawn(PY, ['-IB', path.join(ROOT, 'ccbag-mcp.py')], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc = proc;
    let buf = '', err = '';
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', d => {
      buf += d;
      for (let i; (i = buf.indexOf('\n')) >= 0;) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        let m; try { m = JSON.parse(line); } catch { continue; }
        const w = m.id != null && this.waiting.get(m.id);
        if (!w) continue;
        this.waiting.delete(m.id); clearTimeout(w.timer);
        m.error ? w.reject(new Error(`CCBagB：${m.error.message || JSON.stringify(m.error)}`)) : w.resolve(m.result);
      }
    });
    proc.stderr.on('data', d => { err = (err + d).slice(-2000); });
    const gone = () => {
      if (this.proc !== proc) return;
      this.proc = null; this.ready = null;
      const why = err.trim().split('\n').pop() || 'CCBagB 浏览器连接断开了';
      for (const w of this.waiting.values()) { clearTimeout(w.timer); w.reject(new Error(why)); }
      this.waiting.clear();
      this.onClose?.();
    };
    proc.on('exit', gone); proc.on('error', e => { err += e.message; gone(); });
    proc.stdin.on('error', () => {});
    await this.#rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'maitian', version: '1' } }, 30000);
    this.#send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  }
  #send(msg) { this.proc.stdin.write(JSON.stringify(msg) + '\n'); }
  #rpc(method, params, timeout = CALL_TIMEOUT) {
    if (!this.proc) return Promise.reject(new Error('CCBagB 浏览器连接断开了'));
    return new Promise((resolve, reject) => {
      const id = ++this.seq;
      const timer = setTimeout(() => { if (this.waiting.delete(id)) reject(new Error(`CCBagB ${params?.name || method} 超时`)); }, timeout);
      timer.unref();
      this.waiting.set(id, { resolve, reject, timer });
      try { this.#send({ jsonrpc: '2.0', id, method, params }); } catch (e) { this.waiting.delete(id); clearTimeout(timer); reject(e); }
    });
  }
  // 调一个浏览器工具，返回 { text, images, isError }
  async tool(name, args = {}, timeout) {
    await this.connect();
    const r = await this.#rpc('tools/call', { name, arguments: args }, timeout);
    const content = r?.content || [];
    return {
      text: content.filter(c => c.type === 'text').map(c => c.text).join('\n'),
      images: content.filter(c => c.type === 'image').map(c => ({ data: c.data, mimeType: c.mimeType })),
      isError: !!r?.isError,
    };
  }
  async call(name, args, timeout) {
    const r = await this.tool(name, args, timeout);
    if (r.isError) throw new Error(`CCBagB ${name} 失败：${r.text.split('\n').find(Boolean) || ''}`);
    return r;
  }
  close() {
    const p = this.proc; this.proc = null; this.ready = null;
    for (const w of this.waiting.values()) { clearTimeout(w.timer); w.reject(new Error('CCBagB 连接已关闭')); }
    this.waiting.clear();
    if (p) { try { p.stdin.end(); } catch {} p.kill(); }
  }
  // ---- 页面 ----
  async pages() {
    const { text } = await this.call('list_pages');
    return parsePages(text);
  }
  async #openInteractive(targetUrl, { background = false } = {}) {
    const DOM_WAIT_MS = 10000; // 来源：11-30 实测 creator.douyin.com 2 秒内达 readyState=interactive，10 秒足够重型 SPA 挂载 DOM/Cookie
    const DOM_POLL_MS = 400; // 来源：本地 loopback 状态检查间隔，沿用 11-30 traffic-browser 修复
    const pid = await this.newPage('about:blank', { background });
    try {
      await this.evaluate(pid, `location.replace(${JSON.stringify(targetUrl)})`).catch(() => {});
      const deadline = Date.now() + DOM_WAIT_MS;
      while (Date.now() < deadline) {
        await new Promise(r => setTimeout(r, DOM_POLL_MS));
        const state = await this.evaluate(pid, '({href:location.href,rs:document.readyState})').catch(() => null);
        if (state && /^https?:/i.test(state.href) && state.rs !== 'loading') return pid;
      }
      throw new Error(`CCBagB 页面未进入可用状态：${targetUrl}`);
    } catch (err) {
      try { await this.closePage(pid); }
      catch { await this.navigate(pid, 'about:blank').catch(() => {}); }
      throw err;
    }
  }
  async newPage(url, { forHuman = false, background = false, interactive = false } = {}) {
    // 默认 background:false = 窗口里的活动标签但不抢前台（CCBagB 已改成不拉窗口到前面），页面照常渲染、能点；
    // 后台登录探针与只读采集可传 background:true 避免在已打开窗口里切走用户正在看的标签；
    // 仅人主动点「去登录」时传 forHuman:true：由 CCBagB 单开主屏窗口并置前（沿用 11-30 #1536）。
    const targetUrl = url || 'about:blank';
    if (interactive && !forHuman && /^https?:/i.test(targetUrl)) return this.#openInteractive(targetUrl, { background });
    let beforeIds = null;
    try { beforeIds = new Set((await this.pages()).map(p => p.id)); } catch {}
    const args = { url: url || 'about:blank', background: forHuman ? false : Boolean(background), timeout: NEW_PAGE_TIMEOUT, ...(forHuman ? { forHuman: true } : {}) };
    try {
      const r = await this.call('new_page', args, NEW_PAGE_TIMEOUT + 15000);
      const pages = parsePages(r.text);
      const added = beforeIds ? pages.find(p => !beforeIds.has(p.id)) : null;
      const sel = added || pages.find(p => p.selected);
      if (!sel) throw new Error('CCBagB 开了页面但没拿到页面编号');
      return sel.id;
    } catch (e) {
      // new_page 在 goto 超时时仍可能已经把标签页建出来了：关闭孤儿页或退回 about:blank，避免阻塞后续自动切号
      if (beforeIds) {
        const after = await this.pages().catch(() => []);
        for (const p of after) {
          if (beforeIds.has(p.id)) continue;
          try { await this.closePage(p.id); }
          catch { await this.navigate(p.id, 'about:blank').catch(() => {}); }
        }
      }
      throw e;
    }
  }
  async closePage(pageId) {
    const r = await this.call('close_page', { pageId });
    // 关最后一页时工具只回这句文字、不标 isError（11-30 实测），要当失败抛出，调用方才会退回 about:blank
    if (/last open page cannot be closed/i.test(r.text)) throw new Error('CCBagB 最后一页关不了');
    return r;
  }
  navigate(pageId, url, initScript) { return this.call('navigate_page', { pageId, type: 'url', url, ...(initScript ? { initScript } : {}) }, CALL_TIMEOUT); }
  // 在页面里求一个 JS 表达式的值（等价 Runtime.evaluate + awaitPromise + returnByValue）
  async evaluate(pageId, expression) {
    const fn = `async () => { const __v = await (\n${expression}\n); return __v === undefined ? { __undef: 1 } : __v; }`;
    const r = await this.tool('evaluate_script', { pageId, function: fn, waitForStableDom: false });
    if (r.isError) throw new Error(r.text.replace(/^#+ .*\n?/gm, '').trim().split('\n')[0] || '页面脚本执行出错');
    const v = parseEvaluate(r.text);
    return v && typeof v === 'object' && v.__undef === 1 && Object.keys(v).length === 1 ? undefined : v;
  }
  async screenshot(pageId, { format = 'jpeg', quality = 70 } = {}) {
    const r = await this.call('take_screenshot', { pageId, format, quality });
    if (!r.images[0]) throw new Error('CCBagB 截图没返回图片');
    return r.images[0].data;
  }
}

export function parsePages(text) {
  return String(text || '').split('\n').map(l => {
    const m = l.match(/^(\d+):\s*(.+)$/);
    if (!m) return null;
    const id = Number(m[1]);
    const rest = m[2].trim();
    const selected = /\[selected\]/.test(rest);
    const body = rest.replace(/\s*\[selected\]\s*$/, '').trim();
    const paren = body.match(/\(((?:https?|about|chrome|chrome-extension|file|data):[^)\s]*)\)$/);
    const url = paren ? paren[1] : (body.split(/\s+/)[0] || '');
    return { id, url, selected };
  }).filter(Boolean);
}

// 仅在人主动点「去登录」时把 CCBagB 自己的 Chromium 进程提到最前（按 --user-data-dir 精确匹配，不碰其他 Chromium 实例；用 AppKit NSRunningApplication 避免依赖辅助功能权限）
export function bringCcbagWindowToFront(profileDir = path.join(currentRoot(), 'automation-profile')) {
  if (process.platform !== 'darwin') return false;
  try {
    const out = execFileSync('/bin/ps', ['-axo', 'pid=,command='], { encoding: 'utf8', timeout: 5000 });
    const needle = `--user-data-dir=${profileDir}`;
    for (const line of out.split('\n')) {
      const m = line.trim().match(/^(\d+)\s+(.+)$/);
      if (!m) continue;
      const [, pid, cmd] = m;
      if (cmd.includes(needle) && cmd.includes('Chromium') && !cmd.includes('--type=')) {
        execFileSync('/usr/bin/osascript', [
          '-e', 'use framework "AppKit"',
          '-e', `set appInst to current application's NSRunningApplication's runningApplicationWithProcessIdentifier:(${pid} as integer)`,
          '-e', 'if appInst is not missing value then appInst\'s activateWithOptions:3',
        ], { timeout: 5000 });
        return true;
      }
    }
  } catch {}
  return false;
}
export function parseEvaluate(text) {
  const m = String(text || '').match(/```(?:json)?\n([\s\S]*?)\n```/);
  const body = (m ? m[1] : String(text || '')).trim();
  if (body === '' || body === 'undefined') return undefined;
  try { return JSON.parse(body); } catch { return body; }
}

// 切 CCBagB 当前号（整夹对调；浏览器在跑会先停，下次调用自动起）
export function switchAccount(name) {
  return new Promise((resolve, reject) => {
    execFile(PY, ['-I', path.join(ROOT, 'douyin-account.py'), 'use', name, '--stop'], { timeout: 60000 }, (e, out, err) => {
      if (e) return reject(new Error(`CCBagB 切到「${name}」失败：${(err || out || e.message).trim().split('\n').pop()}`));
      resolve(out.trim());
    });
  });
}
