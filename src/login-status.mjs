// 平台登录态探针：只凭「跳到登录页 / 页面登录表单」判未登录，只凭「上传控件真的出现」判已登录；
// 两类证据都没有时给 unknown，绝不拿旧结果继续当现在已登录。
import * as drv from './driver.mjs';
import {
  getXhsSiteOrigin,
  normalizeXhsOrigin,
  setXhsSiteOrigin,
  xhsAlternativeOrigin,
  xhsUrlsForOrigin,
} from './xhs-accounts.mjs';

const LOGIN_URL = /login|passport|signin|accounts\.google\.com|\/i\/flow\/login/i;
const LOGIN_TEXT = /扫码登录|手机号登录|验证码登录|短信登录|密码登录|登录视频号助手|登录小红书|登录抖音|sign in|log in/i;
const POLL_STEP_MS = 1000;   // 来源：沿用 account-xhs.mjs 每 1 秒轮询页面就绪状态
const INITIAL_WAIT_MS = 1500;   // 来源：沿用本机 SPA 页面冷开后首次探测前的短等待

// 上传控件探针沿用麦田发布助手各平台适配器的 ready 表达式；没有把握的平台留空，宁可未确认也不误报已登录。
const READY = {
  bilibili: `!!document.querySelector('.bcc-upload-wrapper input[type=file]')`,
  xhs: `!!document.querySelector('input[type=file]')`,
  douyin: `!!document.querySelector('input[type=file]')`,
  channels: `!!(document.querySelector('wujie-app')?.shadowRoot?.querySelector('input[type=file][accept^=video]'))`,
  youtube: `!!document.querySelector('input[type=file][name=Filedata]')`,
  x: `!!document.querySelector('[data-testid=tweetTextarea_0]') && !!document.querySelector('input[data-testid=fileInput]')`,
  instagram: `!!(["新帖子","New post"].map(l=>[...document.querySelectorAll('svg[aria-label="'+l+'"]')].filter(e=>e.getClientRects().length).at(-1)).find(Boolean))`,
  threads: '',
  wechat: '',
};

// 检查用的是上传页；系统页给人打开的登录入口可以保持原样。
export const PROBE_PAGES = {
  youtube: 'https://www.youtube.com/upload',
  x: 'https://x.com/compose/post',
};

const expressionFor = (id) => `(()=>{
  const shadows=[];const walk=(root,depth)=>{if(depth>3)return;for(const e of root.querySelectorAll('*')){if(e.shadowRoot){shadows.push(e.shadowRoot);walk(e.shadowRoot,depth+1)}}};walk(document,0);
  const text=((document.body&&document.body.innerText)||'')+'\\n'+shadows.map(r=>r.textContent||'').join('\\n');
  return {url:location.href,loginText:${LOGIN_TEXT}.test(text),ready:!!(${READY[id] || 'false'})};
})()`;

// 小红书创作者后台探针：同时读当前 URL、上传控件、页面昵称与同源 /api/galaxy/user/info，支持国内版与海外版 rednote
const XHS_PROBE_EXPR = `(async ()=>{
  const text = (document.body && document.body.innerText) || '';
  const ready = !!document.querySelector('input[type=file]');
  let domNickname = '';
  for (const sel of ['.user-info .name-box', '.name-box', '[class*="user-info"] [class*="name"]']) {
    const el = document.querySelector(sel);
    const t = (el?.innerText || '').trim().split('\\n')[0].trim();
    if (t && !/创作服务平台|登录|Sign in|Log in/i.test(t)) { domNickname = t; break; }
  }
  let api = null;
  try {
    const r = await fetch('/api/galaxy/user/info', { credentials: 'include' });
    const j = await r.json().catch(() => null);
    if (j && typeof j === 'object') {
      api = {
        ok: r.ok,
        code: j.code,
        success: j.success,
        userName: String(j.data?.userName || '').trim(),
        userId: String(j.data?.userId || '').trim(),
      };
    }
  } catch {}
  return { url: location.href, readyState: document.readyState, loginText: ${LOGIN_TEXT}.test(text), ready, domNickname, api };
})()`;

export function assessProbe(id, probe) {
  const url = probe?.url || '';
  if (LOGIN_URL.test(url)) return { id, ok: false, state: 'out', reason: '跳到了登录页', evidence: 'login-url', url };
  if (probe?.ready) return { id, ok: true, state: 'ok', reason: '', evidence: 'upload-control', url };
  if (probe?.loginText) return { id, ok: false, state: 'out', reason: '页面显示登录入口', evidence: 'login-form', url };
  return { id, ok: false, state: 'unknown', reason: '上传页没读到已登录证据', evidence: 'no-positive-evidence', url };
}

export function assessXhsProbe(probe) {
  const url = probe?.url || '';
  const siteOrigin = normalizeXhsOrigin(url);
  const api = probe?.api || null;
  const apiLoggedIn = Boolean(api && (api.code === 0 || api.success === true) && (api.userName || api.userId));
  const nickname = String(api?.userName || probe?.domNickname || '').trim();
  const uid = String(api?.userId || '').trim();
  if (LOGIN_URL.test(url)) {
    if (apiLoggedIn) {
      return { id: 'xhs', ok: true, state: 'ok', reason: '', evidence: 'user-api', url, siteOrigin, nickname, uid };
    }
    return { id: 'xhs', ok: false, state: 'out', reason: '跳到了登录页', evidence: 'login-url', url, siteOrigin, nickname: '', uid: '' };
  }
  if (probe?.ready || apiLoggedIn) {
    return { id: 'xhs', ok: true, state: 'ok', reason: '', evidence: probe?.ready ? 'upload-control' : 'user-api', url, siteOrigin, nickname, uid };
  }
  if (probe?.loginText) {
    return { id: 'xhs', ok: false, state: 'out', reason: '页面显示登录入口', evidence: 'login-form', url, siteOrigin, nickname: '', uid: '' };
  }
  return { id: 'xhs', ok: false, state: 'unknown', reason: '上传页没读到已登录证据', evidence: 'no-positive-evidence', url, siteOrigin, nickname: '', uid: '' };
}

const XHS_CREATOR_PAGE_RE = /^https:\/\/creator\.(?:xiaohongshu|rednote)\.com\//i;

function rankXhsTab(tab, preferredOrigin) {
  const origin = normalizeXhsOrigin(tab.url);
  let score = 0;
  if (!LOGIN_URL.test(tab.url)) score += 4;   // 来源：优先级权重（非登录页 > 记住的站点 > 上传页）
  if (origin && origin === preferredOrigin) score += 2;
  if (/\/publish\//i.test(tab.url)) score += 1;
  return score;
}

export async function probeXhsLogin(targetId, { getMetaFn = null, setMetaFn = null, waitMs = 12000 } = {}) {   // 12000 沿用原登录保活打开页面后的等待时间
  const preferred = getXhsSiteOrigin(targetId, getMetaFn);
  const alt = xhsAlternativeOrigin(preferred);
  const probedOrigins = new Set();
  let firstOut = null;
  let firstUnknown = null;

  // 1) 优先复用当前 CCBagB 号里已打开的小红书创作者页面，不新开标签、不抢前台、结束后不关闭原页
  try {
    const existingTabs = (await drv.findExistingTabs(p => XHS_CREATOR_PAGE_RE.test(p.url)))
      .sort((a, b) => rankXhsTab(b, preferred) - rankXhsTab(a, preferred));
    for (const tab of existingTabs) {
      let res;
      try {
        res = assessXhsProbe(await drv.evaluate(tab.id, XHS_PROBE_EXPR));
      } catch (e) {
        res = { id: 'xhs', ok: false, state: 'unknown', reason: e.message, evidence: 'probe-error', url: tab.url, siteOrigin: normalizeXhsOrigin(tab.url), nickname: '', uid: '' };
      } finally {
        await drv.releaseAdoptedTab(tab.id);
      }
      const tabOrigin = res.siteOrigin || normalizeXhsOrigin(tab.url);
      if (res.state === 'ok') {
        if (tabOrigin) setXhsSiteOrigin(targetId, tabOrigin, setMetaFn);
        return { ...res, siteOrigin: tabOrigin, reusedTab: true };
      }
      if (res.state === 'out') {
        if (tabOrigin) probedOrigins.add(tabOrigin);
        firstOut ||= res;
      } else {
        firstUnknown ||= res;
      }
    }
  } catch {}

  // 2) 没有已开着的可用页面时，按「记住站点优先 → 另一站点兜底」在后台静默检查，不弹前台窗口
  for (const origin of [preferred, alt]) {
    if (probedOrigins.has(origin)) continue;
    const url = xhsUrlsForOrigin(origin).login;
    let res;
    try {
      res = await drv.withTab(url, async (tab) => {
        const deadline = Date.now() + Math.max(0, waitMs - INITIAL_WAIT_MS);
        let latest = assessXhsProbe(await drv.evaluate(tab, XHS_PROBE_EXPR));
        while (latest.state === 'unknown' && Date.now() < deadline) {
          await drv.sleep(POLL_STEP_MS);
          latest = assessXhsProbe(await drv.evaluate(tab, XHS_PROBE_EXPR));
        }
        return latest;
      }, { wait: Math.min(INITIAL_WAIT_MS, waitMs), background: true });
    } catch (e) {
      res = { id: 'xhs', ok: false, state: 'unknown', reason: e.message, evidence: 'probe-error', url: '', siteOrigin: origin, nickname: '', uid: '' };
    }
    const actualOrigin = res.siteOrigin || normalizeXhsOrigin(res.url) || origin;
    probedOrigins.add(origin);
    probedOrigins.add(actualOrigin);
    if (res.state === 'ok') {
      setXhsSiteOrigin(targetId, actualOrigin, setMetaFn);
      return { ...res, siteOrigin: actualOrigin, reusedTab: false };
    }
    if (res.state === 'out') firstOut ||= res;
    else firstUnknown ||= res;
  }

  return firstOut || firstUnknown || { id: 'xhs', ok: false, state: 'out', reason: '未登录', evidence: 'no-session', url: '', siteOrigin: preferred, nickname: '', uid: '' };
}

export async function probePlatformLogin(id, url, { waitMs = 12000, background = true, reuseMatch = null } = {}) {   // 12000 沿用原登录保活打开页面后的等待时间
  try {
    return await drv.withTab(PROBE_PAGES[id] || url, async tab => assessProbe(id, await drv.evaluate(tab, expressionFor(id))), { wait: waitMs, background, reuseMatch });
  } catch (e) {
    return { id, ok: false, state: 'unknown', reason: e.message, evidence: 'probe-error', url: '' };
  }
}
