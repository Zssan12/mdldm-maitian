// 浏览器驱动：z家 所有要登录的操作都在 CCBagB（用户授权给 AI 的那个浏览器）里做，不再自己起 Chrome。
// 这里用 CCBagB 的浏览器工具实现插件代码依赖的那几个 chrome.* 接口，麦田发布助手 lib 下的适配器和
// z家 自己的采集代码不用改。各平台、各号的登录状态都存在 CCBagB 里：一个 CCBagB 号（一个资料夹）
// 装着这一组的抖音、B站、小红书登录，操作哪个号就先把 CCBagB 切到它（src/ccbag.mjs）。
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { config } from './feishu.mjs';
import { CCBagClient, PROFILE as CCBAG_PROFILE, accountsTable, activeAccount, switchAccount, bringCcbagWindowToFront } from './ccbag.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MS_PER_MIN = 60000;          // 来源：1 分钟 = 60000 毫秒
const UNIX_SEC_LIMIT = 1e12;       // 来源：Unix 秒时间戳在 10 位量级，毫秒在 13 位量级
const NON_BROWSER_ACTIONS = new Set(['mark', 'login', 'metricsLogin', 'preflight-fix']);

// 只读现有数据（MuseBridge tasks.json、z家 hub.db 进行中发布任务、z家内存动作）判断 CCBagB 是否真在干活，不新造心跳
export function findActiveCcbagJobs({ tasksPath, dbPath, db, actions, now = Date.now() } = {}) {
  const jobs = [];
  const musePath = tasksPath ?? process.env.MAITIAN_MUSE_TASKS ?? config.muse?.bridgeTasksPath ?? path.join(os.homedir(), 'Applications', 'MuseBridge', 'tasks.json');
  if (musePath && fs.existsSync(musePath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(musePath, 'utf8'));
      const list = Array.isArray(raw) ? raw : (raw && typeof raw === 'object' ? Object.values(raw) : []);
      for (const t of list) {
        if (!t || typeof t !== 'object') continue;
        if (t.status !== 'running' && t.status !== 'in_progress' && t.status !== 'queued') continue;
        // 只有 1 号槽位（slot=1 或未指定槽位）共用 CCBagB，2–5 号在独立 AliasMode 浏览器里
        if (t.slot != null && Number(t.slot) !== 1) continue;
        const kind = (t.object === 'video' || t.model === 'muse-video') ? '视频' : '图片';
        const rawTs = Number(t.created_at);
        const createdMs = Number.isFinite(rawTs) && rawTs > 0 ? (rawTs < UNIX_SEC_LIMIT ? rawTs * 1000 : rawTs) : 0;
        const mins = createdMs ? Math.max(1, Math.round((now - createdMs) / MS_PER_MIN)) : 0;
        const prog = Number.isFinite(t.progress) && t.progress > 0 && t.progress < 100 ? `进度 ${Math.round(t.progress)}%` : '';
        const detail = [mins ? `已跑 ${mins} 分钟` : '', prog].filter(Boolean).join('，');
        const label = t.status === 'queued'
          ? `Muse 正在排队生成${kind}${detail ? `（${detail}）` : ''}`
          : `Muse 正在生成${kind}${detail ? `（${detail}）` : ''}`;
        jobs.push({ source: 'muse', id: t.id || '', label });
      }
    } catch {}
  }

  let openedDb = null;
  try {
    let conn = db;
    if (!conn) {
      const p = dbPath ?? process.env.MAITIAN_DB ?? path.join(REPO_ROOT, 'data', 'hub.db');
      if (p && fs.existsSync(p)) conn = openedDb = new DatabaseSync(p, { readOnly: true });
    }
    if (conn) {
      const rows = conn.prepare("SELECT t.platform, e.name FROM tasks t LEFT JOIN episodes e ON e.id = t.episode_id WHERE t.state = 'running'").all();
      for (const r of rows) {
        jobs.push({ source: 'publish', label: `z家 正在发布（${r.name || r.platform} · ${r.platform}）` });
      }
    }
  } catch {} finally {
    try { openedDb?.close(); } catch {}
  }

  if (Array.isArray(actions)) {
    for (const a of actions) {
      if (!a || a.done || NON_BROWSER_ACTIONS.has(a.type)) continue;
      jobs.push({ source: 'action', label: `z家 正在执行「${a.label || a.type}」` });
    }
  }
  return jobs;
}

export function checkCcbagSwitchConflict(targetAccount, opts = {}) {
  const current = activeAccount();
  if (!targetAccount || current === targetAccount) return null;
  const jobs = findActiveCcbagJobs(opts);
  if (!jobs.length) return null;
  return {
    code: 'CCBAG_BUSY',
    currentAccount: current,
    targetAccount,
    jobs,
    error: `CCBagB 正在被占用（${jobs.map(j => j.label).join('；')}），切到「${targetAccount}」会重启浏览器并中断它`,
  };
}

export const PROFILE = CCBAG_PROFILE;
const context = new AsyncLocalStorage();
const client = new CCBagClient();
const tabs = new Map();      // z家 tabId -> { pageId, initScript }
let nextTab = 1000;
client.onClose = () => tabs.clear();

// 目标（某平台某个号）对应 CCBagB 里的哪个号：账号配置里写的 ccbagAccount，没写就按同名对应；
// 没有指定账号（默认浏览器）时用 CCBagB 当前号，不切换。
const LISTS = { douyin: 'douyinAccounts', bilibili: 'bilibiliAccounts', xhs: 'xhsAccounts' };
export function ccbagAccountOf(target, cfg = config) {
  if (!target || target === cfg) return null;
  if (typeof target.ccbagAccount === 'string' && target.ccbagAccount.trim()) return target.ccbagAccount.trim();
  const list = cfg[LISTS[target.platform]];
  if (!Array.isArray(list) || !list.length) return null;
  const id = target.accountId || 'default';
  const a = list.find(x => x?.id === id) || (id === 'default' ? list[0] : null);
  if (!a) return null;
  const name = (typeof a.ccbagAccount === 'string' && a.ccbagAccount.trim()) || (typeof a.name === 'string' && a.name.trim()) || '';
  return name && accountsTable().accounts?.[name] ? name : null;
}

// 默认浏览器平台（视频号/YouTube/X/IG/Threads/知识站）归属主组 CCBagB 号，避免前一次别的号扫码停住后后台任务误跑进别的号。
export function defaultCcbagAccount(cfg = config) {
  const accounts = accountsTable().accounts || {};
  if (typeof cfg?.ccbagAccount === 'string' && cfg.ccbagAccount.trim() && accounts[cfg.ccbagAccount.trim()]) return cfg.ccbagAccount.trim();
  for (const key of ['douyinAccounts', 'bilibiliAccounts', 'xhsAccounts']) {
    const list = cfg?.[key];
    if (!Array.isArray(list) || !list.length) continue;
    const def = list.find(x => x?.id === 'default' || x?.id === 'jieguang') || list[0];
    const name = (typeof def?.ccbagAccount === 'string' && def.ccbagAccount.trim()) || (typeof def?.name === 'string' && def.name.trim()) || '';
    if (name && accounts[name]) return name;
  }
  if (accounts['借光']) return '借光';
  return Object.keys(accounts)[0] || null;
}

// CCBagB 同一时间只开一个号：不同号的操作排队，同一个号的可以并行。
// 为了别的号的活切走了，做完视 restore 切回原来的号（批量换号时整批结束后切回一次）。
let lease = { account: null, count: 0, home: null }, waiters = [], restoring = null;
async function acquire(account, { stay = false, force = false, restore = true } = {}) {
  for (;;) {
    if (restoring) { await restoring; continue; }
    if (lease.count > 0 && account && lease.account && lease.account !== account) { await new Promise(r => waiters.push(r)); continue; }
    break;
  }
  lease.count++;
  if (account) lease.account = account;
  try { const prev = await ensureAccount(account, { stay, force }); if (prev && !lease.home && !stay && restore) lease.home = prev; }
  catch (e) { await release(); throw e; }
}
async function release() {
  if (--lease.count > 0) return;
  const home = lease.home;
  lease = { account: null, count: 0, home: null };
  if (home && activeAccount() !== home) {
    restoring = (async () => {
      await ensureAccount(home);
      // 切回原号时 douyin-account.py --stop 会停掉 CCBagB；立刻静默拉起，避免共用 mcp.sock 的 Muse-1 长时间离线
      await client.connect();
    })().catch(e => console.error(`CCBagB 没切回「${home}」：${e.message}`)).finally(() => { restoring = null; });
    await restoring;
  }
  const w = waiters; waiters = []; w.forEach(r => r());
}
// 返回切换前的号；没切换返回 null
async function ensureAccount(account, { stay = false, force = false } = {}) {
  const current = activeAccount();
  if (!account || current === account) return null;
  if (!accountsTable().accounts?.[account]) throw new Error(`CCBagB 里没有「${account}」这个号`);
  if (!force) {
    // 无论人点登录还是后台自动切号，都先核对 Muse-1 / z家发布是否正在占用 CCBagB，避免切号重启直接中断在跑任务
    const conflict = checkCcbagSwitchConflict(account);
    if (conflict) throw Object.assign(new Error(conflict.error), conflict);
    if (!stay) {
      // 后台自动任务切号会重启 CCBagB 浏览器：还有别的活开着页面就不切，免得打断别人
      const busy = (await client.pages()).filter(p => !/^(about:blank|chrome:\/\/newtab\/?)$/.test(p.url));
      if (busy.length) throw new Error(`CCBagB 现在是「${current}」，还开着 ${busy.length} 个页面（${busy.map(p => p.url.slice(0, 60)).join('、')}），没切到「${account}」，等它们关了再试`);
    }
  }
  client.close();
  await switchAccount(account);
  return current;
}

// stay=true：做完留在这个号（打开登录页给人扫码时用，不切回）；force=true：用户二次确认后强制切号；restore=false：由批量调用方统一切回原号
export const inBrowserSession = () => Boolean(context.getStore());
export const withBrowser = async (options, fn, { stay = false, force = false, restore = true } = {}) => {
  const account = typeof options === 'string' ? options : ccbagAccountOf(options);
  await acquire(account, { stay, force, restore });
  try { return await context.run({ account }, fn); } finally { await release(); }
};
// 按 CCBagB 账号合并同一账号的多个目标，当前号先跑，号间直接切换不折返，整批结束切回原号一次
export async function runBrowserGroups(items, getTarget, fn) {
  if (!items.length) return;
  const startAccount = activeAccount();
  const defAccount = defaultCcbagAccount();
  const groups = new Map();
  for (const item of items) {
    const t = getTarget ? getTarget(item) : item;
    const isDefaultTarget = !t || (typeof t !== 'string' && !t.chromePort && !t.chromeProfile && (!t.accountId || t.accountId === 'default'));
    const acct = (typeof t === 'string' ? t : ccbagAccountOf(t)) || (isDefaultTarget ? defAccount : '') || '';
    if (!groups.has(acct)) groups.set(acct, []);
    groups.get(acct).push(item);
  }
  const ordered = [];
  if (startAccount && groups.has(startAccount)) { ordered.push([startAccount, groups.get(startAccount)]); groups.delete(startAccount); }
  for (const entry of groups) ordered.push(entry);
  try {
    for (const [acct, group] of ordered) {
      const started = new Set();
      try {
        await withBrowser(acct || null, async () => {
          await launchChrome();
          for (const item of group) { started.add(item); await fn(item, null); }
        }, { restore: false });
      } catch (err) {
        const unstarted = group.filter(item => !started.has(item));
        if (!unstarted.length) throw err;
        for (const item of unstarted) await fn(item, err);
      }
    }
  } finally {
    if (startAccount && activeAccount() !== startAccount) {
      await withBrowser(startAccount, async () => { await launchChrome(); }, { restore: false }).catch(e => console.error(`CCBagB 没切回「${startAccount}」：${e.message}`));
    }
  }
}
// 连上 CCBagB（没在跑会自动起）。foreground 参数保留兼容：CCBagB 一律不抢前台
export const launchChrome = async () => { await client.connect(); };
export const bringToFront = () => bringCcbagWindowToFront();
export const currentAccount = () => context.getStore()?.account || activeAccount();
export async function listPages() {
  return client.pages();
}
// 复用当前 CCBagB 号里已经打开的页面（按给定匹配器顺序挑最合适的），不新开标签、不抢前台、结束后不关原页
export async function findExistingTab(matchers) {
  const list = Array.isArray(matchers) ? matchers : [matchers];
  const pages = await client.pages();
  for (const m of list) {
    const fn = typeof m === 'function' ? m : (p) => m.test(p.url);
    const hit = pages.find(fn);
    if (!hit) continue;
    let id = [...tabs].find(([, t]) => t.pageId === hit.id)?.[0];
    if (id == null) { id = nextTab++; tabs.set(id, { pageId: hit.id, reused: true }); }
    return { id, url: hit.url, pageId: hit.id };
  }
  return null;
}
export async function findExistingTabs(match) {
  const fn = typeof match === 'function' ? match : (p) => match.test(p.url);
  const pages = await client.pages();
  const out = [];
  for (const p of pages) {
    if (!fn(p)) continue;
    let id = [...tabs].find(([, t]) => t.pageId === p.id)?.[0];
    if (id == null) { id = nextTab++; tabs.set(id, { pageId: p.id, reused: true }); }
    out.push({ id, url: p.url, pageId: p.id });
  }
  return out;
}
export function releaseAdoptedTab(id) {
  const t = tabs.get(id);
  if (t?.reused) tabs.delete(id);
}
export async function adoptTargets(re) {
  const out = [];
  for (const p of await client.pages()) {
    if (!re.test(p.url)) continue;
    let id = [...tabs].find(([, t]) => t.pageId === p.id)?.[0];
    if (id == null) { id = nextTab++; tabs.set(id, { pageId: p.id }); }
    out.push(id);
  }
  return out;
}
export function closeConnection() { client.close(); tabs.clear(); }

const tabOf = (id) => { const t = tabs.get(id); if (!t) throw new Error(`No tab with id: ${id}.`); return t; };
const point = (x, y) => `document.elementFromPoint(${Number(x)},${Number(y)})`;

// 插件和 z家 用到的 CDP 命令，在 CCBagB 工具上的对应做法
async function sendCommand(tabId, method, params = {}) {
  const t = tabOf(tabId);
  switch (method) {
    case 'Runtime.evaluate': {
      try { return { result: { value: await client.evaluate(t.pageId, params.expression) } }; }
      catch (e) { return { exceptionDetails: { text: e.message, exception: { description: e.message } } }; }
    }
    case 'Page.enable': case 'Runtime.enable': case 'DOM.enable': case 'Network.enable': return {};
    case 'Page.addScriptToEvaluateOnNewDocument': t.initScript = [t.initScript, params.source].filter(Boolean).join(';\n'); return { identifier: '1' };
    case 'Page.navigate': { const s = t.initScript; t.initScript = null; await client.navigate(t.pageId, params.url, s); return { frameId: String(t.pageId) }; }
    case 'Page.reload': await client.call('navigate_page', { pageId: t.pageId, type: 'reload' }); return {};
    case 'Page.captureScreenshot': return { data: await client.screenshot(t.pageId, { format: params.format === 'png' ? 'png' : 'jpeg', quality: params.quality ?? 70 }) };
    case 'Page.handleJavaScriptDialog': await client.call('handle_dialog', { pageId: t.pageId, action: params.accept === false ? 'dismiss' : 'accept' }); return {};
    case 'Target.getTargetInfo': {
      const info = await client.evaluate(t.pageId, '({url:location.href,title:document.title})');
      return { targetInfo: { targetId: String(t.pageId), type: 'page', ...info } };
    }
    case 'Input.dispatchMouseEvent': {
      // 按坐标点：在那个位置的元素上补齐 pointer/mouse/click 事件
      if (params.type !== 'mouseReleased') return {};
      await client.evaluate(t.pageId, `(()=>{const e=${point(params.x, params.y)};if(!e)return false;const o={bubbles:true,cancelable:true,clientX:${Number(params.x)},clientY:${Number(params.y)},button:0};
        for(const k of ['pointerdown','mousedown','pointerup','mouseup'])e.dispatchEvent(new (k.startsWith('pointer')?PointerEvent:MouseEvent)(k,o));e.click();return true})()`);
      return {};
    }
    case 'Input.insertText': await client.evaluate(t.pageId, `document.execCommand('insertText',false,${JSON.stringify(String(params.text ?? ''))})`); return {};
    default: throw new Error(`CCBagB 驱动还不支持 ${method}`);
  }
}

export const chrome = {
  runtime: { id: 'publish-hub' },
  scripting: { executeScript: async () => { throw new Error('CCBagB 里不支持 scripting'); } },
  tabs: {
    async create({ url, forHuman = false, background = false, interactive = false } = {}) {
      const pageId = await client.newPage(url, { forHuman, background, interactive });
      const id = nextTab++; tabs.set(id, { pageId });
      return { id, url, windowId: 1 };
    },
    async get(id) { const { targetInfo } = await sendCommand(id, 'Target.getTargetInfo'); return { id, url: targetInfo.url, title: targetInfo.title, windowId: 1 }; },
    query: async () => [],
    async update(id) { tabOf(id); return { id }; },   // CCBagB 不抢前台
    async remove(ids) {
      for (const id of [].concat(ids)) {
        const t = tabs.get(id);
        if (!t) continue;
        tabs.delete(id);
        try {
          await client.closePage(t.pageId);
        } catch {
          // 最后一页在 McpContext 里无法关闭：退回 about:blank，避免后续自动切号被原页面挡住
          await client.navigate(t.pageId, 'about:blank').catch(() => {});
        }
      }
    },
  },
  debugger: {
    onDetach: { addListener() {} },
    attach: async ({ tabId }) => { tabOf(tabId); },
    detach: async () => {},
    sendCommand: ({ tabId }, method, params) => sendCommand(tabId, method, params),
  },
};
