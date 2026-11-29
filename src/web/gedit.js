// 改分组名和内容定位（用户 11-29 21:17「矩阵账号分组 分组名字我不能改或者设置吗」）：点名字旁的铅笔当场改。存的还是 config.groups，走现成的整表保存接口；保存前现读一遍全部分组，只换这一组的名字和定位，别的原样送回
(() => {
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const api = async (p) => { const r = await fetch(p); if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || r.status); return r.json(); };
document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-group-edit]'); if (!b) return;
  e.preventDefault(); e.stopPropagation();
  const id = b.dataset.groupEdit, cur = ((await api('/api/groups')).groups || []).find(g => g.id === id);
  if (!cur) return alert('没找到这个分组，刷新后再试');
  const d = document.createElement('dialog'); d.className = 'gdlg';
  d.innerHTML = `<form method="dialog"><h3>改分组名字</h3>
    <label>分组名字<input name="name" maxlength="40" required value="${esc(cur.name)}"></label>
    <label>内容定位（名字旁的小标签，可留空）<input name="topic" maxlength="100" value="${esc(cur.topic || '')}"></label>
    <div class="err" role="status"></div>
    <div class="btns"><button type="button" class="btn" data-x>取消</button><button type="submit" class="btn pri">保存</button></div></form>`;
  document.body.append(d); d.showModal(); d.querySelector('[name=name]').select();
  d.addEventListener('close', () => d.remove());
  d.querySelector('[data-x]').onclick = () => d.close();
  d.querySelector('form').onsubmit = async (ev) => {
    ev.preventDefault();
    const name = d.querySelector('[name=name]').value.trim(), topic = d.querySelector('[name=topic]').value.trim(), err = d.querySelector('.err'), ok = d.querySelector('[type=submit]');
    if (!name) return;
    ok.disabled = true;
    try {
      const all = (await api('/api/groups')).groups || [];
      const groups = all.map(g => ({ id: g.id, name: g.id === id ? name : g.name, topic: g.id === id ? topic : (g.topic || ''), note: g.note || '', enabled: g.enabled !== false, accounts: g.accounts || {} }));
      const r = await fetch('/api/groups', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'replace', groups }) });
      const j = await r.json().catch(() => null);
      if (!r.ok || !j) throw new Error(j?.error || '保存失败');
      location.reload();
    } catch (x) { err.textContent = x.message; ok.disabled = false; }
  };
}, true);
})();
