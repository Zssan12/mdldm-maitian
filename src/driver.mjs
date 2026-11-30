// 驱动选择：direct = 中控在 CCBagB 浏览器里操作（默认，见 chrome-shim.mjs）；plugin = 通过插件面板的开发桥
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { config } from './feishu.mjs';
import * as bridge from './bridge.mjs';
import { pluginDir, pluginInfo } from './plugin.mjs';

export const mode = (process.env.HUB_DRIVER || config.driver || 'direct');
export const sleep = bridge.sleep;
let lib = null;   // 插件的 publish.js / cdp.js（direct 模式下在本进程里加载）
async function load() {
  if (lib) return lib;
  const shim = await import('./chrome-shim.mjs');
  globalThis.chrome = shim.chrome;
  const dir = pluginDir();
  const pub = await import(pathToFileURL(path.join(dir, 'lib/publish.js')).href);
  const cdp = await import(pathToFileURL(path.join(dir, 'lib/cdp.js')).href);
  return (lib = { shim, pub, cdp });
}

export async function ensure() { if (mode === 'plugin') return bridge.ensureBridge(); const l = await load(); await l.shim.launchChrome(); }
// 只读页面的 evaluate 不需要插件：直连 CDP Runtime.evaluate（登录态探测、流量采集都靠它，装没装发布助手都该能跑）
async function directEvaluate(tabId, expr) {
  const shim = await shimMod();
  const r = await shim.chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  if (r?.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || '页面脚本执行出错');
  return r?.result?.value;
}
export async function evaluate(tabId, expr, timeout) { if (mode === 'plugin') return bridge.evaluate(tabId, expr, timeout); return directEvaluate(tabId, expr); }
// 点击：滚到元素、补齐 pointer/mouse 事件再 click()（CCBagB 里不依赖发布助手插件，采集翻页也能点）
const clickExpr = (expr) => `(()=>{const e=${expr};if(!e)return false;e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect(),o={bubbles:true,cancelable:true,clientX:r.x+r.width/2,clientY:r.y+r.height/2,button:0};
  for(const k of ['pointerdown','mousedown','pointerup','mouseup'])e.dispatchEvent(new (k.startsWith('pointer')?PointerEvent:MouseEvent)(k,o));e.click();return true})()`;
export async function click(tabId, expr) {
  if (mode === 'plugin') return bridge.evaluate(tabId, `(()=>{const e=${expr};if(!e)return false;e.click();return true})()`);
  return directEvaluate(tabId, clickExpr(expr));
}
// 认领已开着的页面（hub submit 用）；插件方式不支持
export async function adoptTabs(re) { if (mode === 'plugin') throw new Error('插件方式不支持认领页面，请用专用 Chrome（driver: direct）'); return (await load()).shim.adoptTargets(re); }
export async function findExistingTabs(match) {
  if (mode === 'plugin') return [];
  const shim = await shimMod();
  return shim.findExistingTabs(match);
}
export async function releaseAdoptedTab(id) {
  if (mode === 'plugin') return;
  const shim = await shimMod();
  shim.releaseAdoptedTab(id);
}
export async function withTab(url, fn, { wait = 8000, background = false, interactive = false, reuseMatch = null, reuseWait = 0 } = {}) { // 来源：wait/reuseWait 沿用原有参数，未新增数值
  if (mode === 'plugin') return bridge.withTab(url, fn, { wait });
  const shim = await shimMod();
  if (reuseMatch) {
    const existing = await shim.findExistingTab(reuseMatch).catch(() => null);
    if (existing) {
      try {
        if (reuseWait > 0) await sleep(reuseWait);
        return await fn(existing.id, { reused: true, url: existing.url });
      } finally {
        shim.releaseAdoptedTab(existing.id);
      }
    }
  }
  const t = await shim.chrome.tabs.create({ url, active: false, background, interactive });
  try { await sleep(wait); return await fn(t.id, { reused: false, url }); } finally { await shim.chrome.tabs.remove(t.id).catch(() => {}); }
}
export async function busy() { if (mode !== 'plugin') return false; const j = await bridge.panel('job', [], 30000); return !!(j && j.running); }

// 商店里的插件版本还没有某个平台的适配器（比如新平台刚加、商店还在审核）：这几个平台先跳过并说明
const split = (pub, ids) => [ids.filter(id => pub.ADAPTERS[id]), ids.filter(id => !pub.ADAPTERS[id])];
const tooOld = (id) => { const p = pluginInfo(); return `麦田发布助手 ${p.version || ''}（${p.source === 'store' ? '商店版' : '本地'}）还不支持 ${id}，等插件更新`; };

// 跑一批平台；onState(st) 在每次状态变化时调用，st = {id, status, logs, tabId}
export async function runBatch(project, batch, onState, onStall) {
  if (mode !== 'plugin') {
    const { pub } = await load();
    const [ok, missing] = split(pub, batch);
    const gone = missing.map(id => ({ id, status: '异常', logs: [{ kind: 'err', msg: tooOld(id) }] }));
    gone.forEach(onState);
    if (!ok.length) return gone;
    const states = await pub.run(project, { rootPath: config.rootPath, platforms: ok, onChange: (st) => onState(st), shouldStop: () => false });
    return [...Object.values(states), ...gone];
  }
  const r = await bridge.panel('startRaw', [project, batch, config.rootPath]);
  if (!r || !r.ok) throw new Error(`插件没能开始：${r ? r.error : '没有响应'}`);
  for (let miss = 0, warned = false; ;) {
    await sleep(20000);
    let j; try { j = await bridge.panel('job', [], 30000); miss = 0; } catch { miss++; }
    if (miss >= 6 && !warned) { warned = true; onStall && onStall(); }
    if (!j) continue;
    const st = Array.isArray(j.states) ? j.states : Object.values(j.states || {});
    for (const s of st) if (batch.includes(s.id)) onState(s);
    if (!j.running) return st;
  }
}
export async function checkLogin(ids) {
  if (mode === 'plugin') { const r = await bridge.panel('checkLogin', [ids], 120000); return r && r.ok ? r.result : {}; }
  const { pub } = await load(); const [ok, missing] = split(pub, ids);
  const r = ok.length ? await pub.preflight(ok, { keepTabs: false }) : {};
  for (const id of missing) r[id] = { ok: false, reason: tooOld(id) };
  return r;
}
export async function links(project, ids) {
  if (mode === 'plugin') { const r = await bridge.panel('links', [project, ids], 600000); if (!r || !r.ok) throw new Error(r ? r.error : '没有响应'); return r.result; }
  return (await load()).pub.collectLinks(project, ids, {});
}
let loadedShim = null;
async function shimMod() { return (loadedShim ||= await import('./chrome-shim.mjs')); }
// 人主动点「去登录」时在 CCBagB 主屏单开窗口并置前，人在窗口里登录一次，之后 z家 和 AI 都用这份登录
async function openHumanUrls(urls) {
  const shim = await shimMod();
  await shim.launchChrome();
  for (let i = 0; i < urls.length; i++) {
    await shim.chrome.tabs.create({ url: urls[i], active: true, forHuman: true });
  }
  shim.bringToFront();
  return shim.currentAccount();
}
export async function openForLogin(urls, { force = false } = {}) {
  const shim = await shimMod();
  if (mode !== 'plugin' && !shim.inBrowserSession()) {
    const def = shim.defaultCcbagAccount();
    if (def) return shim.withBrowser(def, () => openHumanUrls(urls), { stay: true, force });
  }
  return openHumanUrls(urls);
}
export async function close() { if (lib) lib.shim.closeConnection(); else if (loadedShim) loadedShim.closeConnection(); }
// 页面截图（存档用），返回 JPEG Buffer
export async function screenshot(tabId) {
  const params = { format: 'jpeg', quality: 70 };
  const r = mode === 'plugin' ? await bridge.call({ op: 'cdp', tabId, method: 'Page.captureScreenshot', params }) : await (await load()).cdp.send(tabId, 'Page.captureScreenshot', params);
  return Buffer.from(r.data, 'base64');
}

export async function withDefaultBrowser(fn, opts = {}) {
  if (mode === 'plugin') { await ensure(); return fn(); }
  const shim = await shimMod();
  return shim.withBrowser(shim.defaultCcbagAccount(), async () => { await shim.launchChrome(); return fn(); }, opts);
}

// Scope target operations (multi-Douyin publishing/doctor/metrics/followers or
// multi-Bilibili account traffic) to that account's isolated Chrome profile.
export async function withTargetBrowser(target, fn) {
  if (!target || (!target.chromePort && !target.chromeProfile)) {
    return withDefaultBrowser(fn);
  }
  const isCustom = (target.accountId && target.accountId !== 'default') || (target.chromePort && target.chromePort !== (config.chromePort || 9333));
  if (mode === 'plugin') {
    if (isCustom) throw new Error(`${target.name || target.id} 多账号隔离需要 direct 模式`);
    await ensure();
    return fn();
  }
  // 只起浏览器，不装插件：体检、采集这些只读流程不该被「还没装麦田发布助手」卡住；发布流程自己会加载插件
  const shim = await import('./chrome-shim.mjs');
  return shim.withBrowser(target, async () => { await shim.launchChrome(); return fn(); });
}

export async function runByBrowser(items, fn, getTarget = x => x) {
  if (mode === 'plugin') {
    await ensure();
    for (const item of items) await fn(item, null);
    return;
  }
  const shim = await shimMod();
  return shim.runBrowserGroups(items, getTarget, fn);
}

export async function openDefaultLogin(urls, { force = false } = {}) {
  if (mode === 'plugin') return openForLogin(urls);
  const shim = await shimMod();
  return shim.withBrowser(shim.defaultCcbagAccount(), () => openForLogin(urls), { stay: true, force });
}

export async function withTrafficBrowser(target, fn) {
  if (mode === 'plugin') {
    if (target.accountId && target.accountId !== 'default') throw new Error(`${target.platform === 'douyin' ? '抖音' : 'B站'}多账号需要 direct 模式`);
    await ensure();
    return fn();
  }
  const shim = await import('./chrome-shim.mjs');
  return shim.withBrowser(target, async () => { await shim.launchChrome(); return fn(); });
}

export async function openTargetLogin(target, urls, { force = false } = {}) {
  if (mode === 'plugin') throw new Error('多账号隔离登录请使用 direct 模式');
  const shim = await import('./chrome-shim.mjs');
  return shim.withBrowser(target, () => openForLogin(urls), { stay: true, force });
}

export async function openTrafficLogin(target, { force = false, url: explicitUrl = '' } = {}) {
  if (mode === 'plugin') throw new Error('账号流量登录请使用 direct 模式（CCBagB）');
  const shim = await import('./chrome-shim.mjs');
  const url = explicitUrl || { douyin: 'https://creator.douyin.com/creator-micro/content/upload', xhs: 'https://creator.xiaohongshu.com/' }[target.platform] || 'https://member.bilibili.com/';
  return shim.withBrowser(target, () => openForLogin([url]), { stay: true, force });
}
