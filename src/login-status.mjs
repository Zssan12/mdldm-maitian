// 平台登录态探针：只凭「跳到登录页 / 页面登录表单」判未登录，只凭「上传控件真的出现」判已登录；
// 两类证据都没有时给 unknown，绝不拿旧结果继续当现在已登录。
import * as drv from './driver.mjs';

const LOGIN_URL = /login|passport|signin|accounts\.google\.com|\/i\/flow\/login/i;
const LOGIN_TEXT = /扫码登录|手机号登录|验证码登录|短信登录|密码登录|登录视频号助手|登录小红书|登录抖音|sign in|log in/i;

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

export function assessProbe(id, probe) {
  const url = probe?.url || '';
  if (LOGIN_URL.test(url)) return { id, ok: false, state: 'out', reason: '跳到了登录页', evidence: 'login-url', url };
  if (probe?.ready) return { id, ok: true, state: 'ok', reason: '', evidence: 'upload-control', url };
  if (probe?.loginText) return { id, ok: false, state: 'out', reason: '页面显示登录入口', evidence: 'login-form', url };
  return { id, ok: false, state: 'unknown', reason: '上传页没读到已登录证据', evidence: 'no-positive-evidence', url };
}

export async function probePlatformLogin(id, url, { waitMs = 12000 } = {}) {   // 12000 沿用原登录保活打开页面后的等待时间
  try {
    return await drv.withTab(PROBE_PAGES[id] || url, async tab => assessProbe(id, await drv.evaluate(tab, expressionFor(id))), { wait: waitMs });
  } catch (e) {
    return { id, ok: false, state: 'unknown', reason: e.message, evidence: 'probe-error', url: '' };
  }
}
