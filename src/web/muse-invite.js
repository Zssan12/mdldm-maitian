// Muse 每个号自己的邀请码，点一下复制（用户 11-29「muse 邀请码可以也显示在z家吗 就是他们账号里的 方便我邀请别人这样」）
// 大屏、总览、系统页共用；码由 MuseBridge 读额度时顺手从 Muse 邀请面板读出来
(() => {
  const h = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  window.museInviteBtn = (label, inv) => inv?.code ? `<button type="button" class="ivc" data-copy-invite="${h(inv.code)}" data-copy-label="${h(label)}" title="点一下复制 ${h(label)} 的邀请码${inv.usesLeft != null ? '，还能邀请 ' + h(inv.usesLeft) + ' 人' : ''}"><span>邀请码</span><b>${h(inv.code)}</b><i>复制</i></button>` : '';
  // https 和本机用剪贴板接口；内网 http 地址没有这个接口，退回选中复制
  async function copyText(t) {
    try { await navigator.clipboard.writeText(t); return true; } catch {}
    const ta = document.createElement('textarea'); ta.value = t; ta.setAttribute('readonly', ''); ta.style.cssText = 'position:fixed;left:-9999px;top:0';
    document.body.append(ta); ta.select(); let ok = false; try { ok = document.execCommand('copy'); } catch {} ta.remove(); return ok;
  }
  const say = (t) => { if (typeof toast === 'function') return toast(t); const d = document.createElement('div'); d.className = 'toast'; d.role = 'status'; d.textContent = t; document.body.append(d); setTimeout(() => d.remove(), 2600); };
  document.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-copy-invite]'); if (!b) return;
    e.preventDefault(); e.stopPropagation();
    const ok = await copyText(b.dataset.copyInvite);
    say(ok ? `已复制 ${b.dataset.copyLabel || ''} 的邀请码 ${b.dataset.copyInvite}` : '复制没成功，长按邀请码手动复制');
  }, true);
})();
