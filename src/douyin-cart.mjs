// 抖音上传页商品挂车（添加标签 → 购物车 → 粘贴商品链接 → 10字短标题）与 AI 自主声明填表逻辑
// DOM 流程参照 social-auto-upload (uploader/douyin_uploader/main.py L408–560)；严格停在填表完成，绝不点发布。
import { verifyDouyinDraftTitle } from './douyin-accounts.mjs';

export const DOUYIN_PRODUCT_SHORT_TITLE_MAX = 10; // 来源：抖音创作者后台「请输入商品短标题」弹窗上限 10 字，见方案 4.3 节
export const AI_DECLARATION_TEXT = '内容由AI生成'; // 来源：抖音创作者后台「自主声明」单选文案（方案 4.3 节）
const DEFAULT_POLL_MS = 350; // 来源：网页 Semi Design 弹窗异步渲染轮询间隔，短于 1s 兼顾响应与低开销
const DEFAULT_WAIT_MS = 10000; // 来源：沿用 social-auto-upload 弹窗与选择器等待超时 10 秒
const SETTLE_PAUSE_MS = 500; // 来源：点击下拉/弹窗后等待动画与状态落稳
const DECLARE_ENTRY_TEXTS = ['请选择自主声明', '请选择声明类型', '添加自主声明', '自主声明', '作品声明'];

export function assessDouyinPageRisk({ url = '', text = '', hasCaptchaEl = false } = {}) {
  const s = String(text || '');
  if (hasCaptchaEl || /请完成安全验证|拖动滑块|拼图验证|滑动验证|安全验证|身份验证|接收短信验证码|为保护账号安全/.test(s)) {
    return {
      ok: false,
      code: 'CAPTCHA_REQUIRED',
      manualRequired: true,
      reason: '遇到抖音滑块/验证码或安全验证，已立即中止填表，请人工在浏览器处理（绝不自动绕过）',
    };
  }
  if (/\/login|passport|signin/i.test(url) || /扫码登录|验证码登录|请先登录/.test(s)) {
    return {
      ok: false,
      code: 'LOGIN_REQUIRED',
      manualRequired: true,
      reason: '抖音登录态失效或跳转登录页，已中止填表，请人工重新登录',
    };
  }
  return { ok: true };
}

// 在页面上下文读取风控标记、当前草稿标题/正文与「继续编辑」提示状态
const READ_DRAFT_AND_RISK_EXPR = `(() => {
  const text = (document.body && document.body.innerText) || '';
  const hasCaptchaEl = !!document.querySelector('[class*="captcha"],[id*="captcha"],[class*="secsdk-captcha"]');
  const titleInput = document.querySelector('input[placeholder*="填写作品标题"],input[placeholder*="作品标题"]');
  const bodyEl = document.querySelector('div.zone-container[contenteditable="true"],[contenteditable="true"][data-slate-editor="true"]');
  const resumeBtn = [...document.querySelectorAll('button')].find(b => b.innerText && b.innerText.trim() === '继续编辑' && b.offsetParent !== null);
  return {
    url: location.href,
    text,
    hasCaptchaEl,
    actualTitle: titleInput ? String(titleInput.value || '') : '',
    actualBody: bodyEl ? String(bodyEl.innerText || '') : '',
    hasDraftPrompt: !!resumeBtn,
  };
})()`;

export async function readDouyinUploadState(drv, tabId) {
  return drv.evaluate(tabId, READ_DRAFT_AND_RISK_EXPR);
}

export async function verifyDouyinUploadDraft(drv, tabId, { title = '', body = '' } = {}) {
  const state = await readDouyinUploadState(drv, tabId);
  const risk = assessDouyinPageRisk(state);
  if (!risk.ok) return risk;
  const draftCheck = verifyDouyinDraftTitle({
    actualTitle: state.actualTitle,
    actualBody: state.actualBody,
    expectedTitle: title,
    expectedBody: body,
    hasDraftPrompt: state.hasDraftPrompt,
  });
  if (!draftCheck.ok) {
    return { ok: false, code: 'DRAFT_MISMATCH', manualRequired: true, reason: draftCheck.reason };
  }
  return { ok: true, state };
}

// React/Semi Design 受控输入框赋值：走原生 setter + input/change 事件，确保受控组件感知值变更
function setInputExpr(selector, value) {
  return `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return { ok: false, reason: 'missing' };
    el.focus();
    const desc = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value');
    if (desc && desc.set) desc.set.call(el, ${JSON.stringify(String(value))});
    else el.value = ${JSON.stringify(String(value))};
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: true, value: el.value };
  })()`;
}

function clickTagDropdownExpr() {
  return `(() => {
    const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT);
    let node, labelEl = null;
    while ((node = walker.nextNode())) {
      if (node.nodeValue && node.nodeValue.includes('添加标签') && node.parentElement && node.parentElement.offsetParent !== null) {
        labelEl = node.parentElement;
        break;
      }
    }
    if (!labelEl) return { ok: false, reason: '未找到「添加标签」入口' };
    let cur = labelEl, select = null;
    for (let i = 0; i < 5 && cur; i++, cur = cur.parentElement) {
      select = cur.querySelector('.semi-select,[role="combobox"]');
      if (select) break;
    }
    if (!select) return { ok: false, reason: '未找到标签下拉框（.semi-select）' };
    select.scrollIntoView({ block: 'center' });
    select.click();
    return { ok: true };
  })()`;
}

function clickCartOptionExpr() {
  return `(() => {
    const boxes = [...document.querySelectorAll('[role="listbox"],.semi-select-option-list')];
    for (const box of boxes) {
      const opts = [...box.querySelectorAll('[role="option"],.semi-select-option')];
      const hit = opts.find(o => o.innerText && o.innerText.includes('购物车'));
      if (hit) {
        hit.scrollIntoView({ block: 'center' });
        hit.click();
        return { ok: true };
      }
    }
    return { ok: false };
  })()`;
}

function clickAddLinkExpr() {
  return `(() => {
    const cands = [...document.querySelectorAll('button,span,[role="button"]')]
      .filter(e => e.innerText && e.innerText.trim() === '添加链接' && e.offsetParent !== null);
    const target = cands.find(e => e.tagName === 'BUTTON') || cands[0];
    if (!target) return { ok: false, code: 'MISSING', reason: '未找到「添加链接」按钮' };
    const btn = target.closest('button') || target;
    const cls = String(target.className || '') + ' ' + String(btn.className || '');
    if (btn.disabled || btn.getAttribute('aria-disabled') === 'true' || /disable/i.test(cls)) {
      return { ok: false, code: 'DISABLED', reason: '「添加链接」按钮当前不可点击，请人工核对商品链接' };
    }
    btn.scrollIntoView({ block: 'center' });
    btn.click();
    return { ok: true };
  })()`;
}

function pollProductResultExpr() {
  return `(() => {
    const text = (document.body && document.body.innerText) || '';
    const hasCaptchaEl = !!document.querySelector('[class*="captcha"],[id*="captcha"],[class*="secsdk-captcha"]');
    const shortInput = document.querySelector('input[placeholder*="请输入商品短标题"]');
    const notFound = /未搜索到对应商品|商品链接无效|无法添加该商品|不支持推广/.test(text);
    const okBtn = notFound
      ? [...document.querySelectorAll('button')].find(b => b.innerText && b.innerText.trim() === '确定' && b.offsetParent !== null)
      : null;
    if (okBtn) okBtn.click();
    return {
      url: location.href,
      text,
      hasCaptchaEl,
      notFound,
      hasShortTitleInput: !!(shortInput && shortInput.offsetParent !== null),
    };
  })()`;
}

function saveShortTitleExpr() {
  return `(() => {
    const btn = [...document.querySelectorAll('button')].find(b => b.innerText && b.innerText.trim() === '完成编辑' && b.offsetParent !== null);
    if (!btn) return { ok: false, code: 'MISSING', reason: '未找到「完成编辑」按钮' };
    const cls = String(btn.className || '');
    if (btn.disabled || btn.getAttribute('aria-disabled') === 'true' || /disable/i.test(cls)) {
      const cancel = [...document.querySelectorAll('button')].find(b => b.innerText && b.innerText.trim() === '取消' && b.offsetParent !== null);
      if (cancel) cancel.click();
      return { ok: false, code: 'DISABLED', reason: '「完成编辑」按钮不可点击，已关闭弹窗，请人工核对短标题' };
    }
    btn.click();
    return { ok: true };
  })()`;
}

function openDeclareModalExpr() {
  return `(() => {
    try {
      if (document.activeElement && typeof document.activeElement.blur === 'function') document.activeElement.blur();
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
    } catch {}
    const texts = ${JSON.stringify(DECLARE_ENTRY_TEXTS)};
    const all = [...document.querySelectorAll('button,span,div,a,label')].filter(e => e.offsetParent !== null);
    for (const t of texts) {
      const hit = all.find(e => e.childElementCount <= 2 && e.innerText && e.innerText.trim() === t)
        || all.find(e => e.innerText && e.innerText.includes(t) && e.innerText.length <= 24);
      if (hit) {
        hit.scrollIntoView({ block: 'center' });
        hit.click();
        return { ok: true, matched: t };
      }
    }
    return { ok: false, reason: '未找到「自主声明」入口按钮' };
  })()`;
}

function selectDeclareOptionExpr(declaration) {
  return `(() => {
    const modals = [...document.querySelectorAll('.semi-modal-content,.semi-modal-body')]
      .filter(m => m.offsetParent !== null && m.innerText && m.innerText.includes('请选择声明类型'));
    const dlg = modals[0];
    if (!dlg) return { ready: false };
    const radios = [...dlg.querySelectorAll('label.semi-radio')];
    let opt = radios.find(r => {
      const addon = r.querySelector('.semi-radio-addon');
      return addon && addon.innerText && addon.innerText.trim() === ${JSON.stringify(declaration)};
    }) || radios.find(r => r.innerText && r.innerText.includes(${JSON.stringify(declaration)}));
    if (!opt) {
      const exact = [...dlg.querySelectorAll('*')].find(e => e.innerText && e.innerText.trim() === ${JSON.stringify(declaration)});
      opt = exact || null;
    }
    if (!opt) return { ready: true, ok: false, reason: '自主声明弹窗内未找到「' + ${JSON.stringify(declaration)} + '」选项' };
    opt.scrollIntoView({ block: 'center' });
    opt.click();
    const confirmBtn = dlg.querySelector('button.semi-button-primary')
      || [...dlg.querySelectorAll('button')].find(b => b.innerText && b.innerText.trim() === '确定')
      || [...document.querySelectorAll('.semi-modal-footer button')].find(b => b.innerText && b.innerText.trim() === '确定');
    if (!confirmBtn) return { ready: true, ok: false, reason: '自主声明弹窗内未找到「确定」按钮' };
    confirmBtn.click();
    return { ready: true, ok: true };
  })()`;
}

async function pollUntil(fn, { pollMs = DEFAULT_POLL_MS, maxWaitMs = DEFAULT_WAIT_MS, sleepFn }) {
  const deadline = Date.now() + maxWaitMs;
  for (;;) {
    const res = await fn();
    if (res && res.done) return res.value;
    if (Date.now() >= deadline) return null;
    await sleepFn(pollMs);
  }
}

export async function fillDouyinCartAndDeclare({
  drv,
  tabId,
  product = null,
  declareAi = undefined,
  expectedTitle = '',
  expectedBody = '',
  pollMs = DEFAULT_POLL_MS,
  maxWaitMs = DEFAULT_WAIT_MS,
} = {}) {
  const sleepFn = drv.sleep || (ms => new Promise(r => setTimeout(r, ms)));
  const hasCart = Boolean(product && typeof product === 'object' && String(product.link || '').trim());
  const effectiveDeclareAi = declareAi !== undefined
    ? Boolean(declareAi)
    : (product?.declareAi !== undefined ? Boolean(product.declareAi) : hasCart); // 来源：带货默认开启 AI 自主声明（方案 4.3 节）

  if (!hasCart && !effectiveDeclareAi) {
    return { ok: true, skipped: true, cartAttached: false, aiDeclared: false };
  }

  // 1. 前置风控与防串稿检查
  const preCheck = await verifyDouyinUploadDraft(drv, tabId, { title: expectedTitle, body: expectedBody });
  if (!preCheck.ok) return preCheck;

  let clippedShortTitle = '';
  if (hasCart) {
    const link = String(product.link).trim();
    const rawShort = String(product.shortTitle || '').trim();
    clippedShortTitle = [...rawShort].slice(0, DOUYIN_PRODUCT_SHORT_TITLE_MAX).join('');

    const dd = await drv.evaluate(tabId, clickTagDropdownExpr());
    if (!dd?.ok) {
      return { ok: false, code: 'TAG_DROPDOWN_MISSING', manualRequired: true, reason: dd?.reason || '未找到标签下拉框，请人工挂车' };
    }
    await sleepFn(SETTLE_PAUSE_MS);

    const optHit = await pollUntil(async () => {
      const r = await drv.evaluate(tabId, clickCartOptionExpr());
      return r?.ok ? { done: true, value: r } : null;
    }, { pollMs, maxWaitMs, sleepFn });
    if (!optHit) {
      return { ok: false, code: 'CART_OPTION_MISSING', manualRequired: true, reason: '未在标签列表找到「购物车」选项，请人工挂车（可能账号未开通商品橱窗）' };
    }
    await sleepFn(SETTLE_PAUSE_MS);

    const linkBox = await pollUntil(async () => {
      const r = await drv.evaluate(tabId, setInputExpr('input[placeholder*="粘贴商品链接"]', link));
      return r?.ok ? { done: true, value: r } : null;
    }, { pollMs, maxWaitMs, sleepFn });
    if (!linkBox?.ok) {
      return { ok: false, code: 'LINK_INPUT_MISSING', manualRequired: true, reason: '未找到「粘贴商品链接」输入框，请人工挂车' };
    }

    const addClick = await drv.evaluate(tabId, clickAddLinkExpr());
    if (!addClick?.ok) {
      return { ok: false, code: addClick?.code || 'ADD_LINK_FAILED', manualRequired: true, reason: addClick?.reason || '无法点击「添加链接」' };
    }

    const linkResult = await pollUntil(async () => {
      const st = await drv.evaluate(tabId, pollProductResultExpr());
      const risk = assessDouyinPageRisk(st);
      if (!risk.ok) return { done: true, value: { type: 'risk', risk } };
      if (st?.notFound) return { done: true, value: { type: 'not_found' } };
      if (st?.hasShortTitleInput) return { done: true, value: { type: 'short_title' } };
      return null;
    }, { pollMs, maxWaitMs, sleepFn });

    if (!linkResult) {
      return { ok: false, code: 'PRODUCT_DIALOG_TIMEOUT', manualRequired: true, reason: '点击「添加链接」后未弹出短标题窗口，请人工在浏览器核对' };
    }
    if (linkResult.type === 'risk') return linkResult.risk;
    if (linkResult.type === 'not_found') {
      return { ok: false, code: 'PRODUCT_NOT_FOUND', manualRequired: true, reason: '未搜索到对应商品，已中止挂车，请人工核对商品链接或精选联盟状态' };
    }

    const fillShort = await drv.evaluate(tabId, setInputExpr('input[placeholder*="请输入商品短标题"]', clippedShortTitle));
    if (!fillShort?.ok) {
      return { ok: false, code: 'SHORT_TITLE_INPUT_MISSING', manualRequired: true, reason: '未找到「请输入商品短标题」输入框，请人工完成挂车' };
    }
    await sleepFn(SETTLE_PAUSE_MS);

    const saveRes = await drv.evaluate(tabId, saveShortTitleExpr());
    if (!saveRes?.ok) {
      return { ok: false, code: saveRes?.code || 'SHORT_TITLE_SAVE_FAILED', manualRequired: true, reason: saveRes?.reason || '商品短标题保存失败，请人工处理' };
    }

    const closed = await pollUntil(async () => {
      const open = await drv.evaluate(tabId, `!!document.querySelector('input[placeholder*="请输入商品短标题"]')`);
      return !open ? { done: true, value: true } : null;
    }, { pollMs, maxWaitMs, sleepFn });
    if (!closed) {
      return { ok: false, code: 'PRODUCT_MODAL_STUCK', manualRequired: true, reason: '商品短标题弹窗未自动关闭，请人工确认挂车状态' };
    }
  }

  let aiDeclared = false;
  if (effectiveDeclareAi) {
    const openRes = await drv.evaluate(tabId, openDeclareModalExpr());
    if (!openRes?.ok) {
      return { ok: false, code: 'DECLARE_ENTRY_MISSING', manualRequired: true, reason: openRes?.reason || '未找到「自主声明」入口，请人工勾选「内容由AI生成」', cartAttached: hasCart };
    }
    await sleepFn(SETTLE_PAUSE_MS);

    const pickRes = await pollUntil(async () => {
      const st = await drv.evaluate(tabId, selectDeclareOptionExpr(AI_DECLARATION_TEXT));
      if (st?.ready) return { done: true, value: st };
      const risk = assessDouyinPageRisk(await readDouyinUploadState(drv, tabId));
      if (!risk.ok) return { done: true, value: { ok: false, risk } };
      return null;
    }, { pollMs, maxWaitMs, sleepFn });

    if (!pickRes) {
      return { ok: false, code: 'DECLARE_MODAL_MISSING', manualRequired: true, reason: '未弹出「请选择声明类型」窗口，请人工勾选「内容由AI生成」', cartAttached: hasCart };
    }
    if (pickRes.risk) return { ...pickRes.risk, cartAttached: hasCart };
    if (!pickRes.ok) {
      return { ok: false, code: 'DECLARE_OPTION_FAILED', manualRequired: true, reason: pickRes.reason || '勾选「内容由AI生成」失败，请人工处理', cartAttached: hasCart };
    }

    await pollUntil(async () => {
      const stillOpen = await drv.evaluate(tabId, `!![...document.querySelectorAll('.semi-modal-content,.semi-modal-body')].find(m => m.offsetParent !== null && m.innerText && m.innerText.includes('请选择声明类型'))`);
      return !stillOpen ? { done: true, value: true } : null;
    }, { pollMs, maxWaitMs, sleepFn });
    aiDeclared = true;
  }

  // 最终风控自查：确保流程结束时没有弹出滑块/验证码
  const postRisk = assessDouyinPageRisk(await readDouyinUploadState(drv, tabId));
  if (!postRisk.ok) return { ...postRisk, cartAttached: hasCart, aiDeclared };

  return {
    ok: true,
    cartAttached: hasCart,
    shortTitle: clippedShortTitle,
    aiDeclared,
  };
}
