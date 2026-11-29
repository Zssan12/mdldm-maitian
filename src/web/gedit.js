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
// 每个分组单独开关平台（用户 11-29 21:20「我有的账号可能不准备走多平台 我要能选择开启一些平台」）：开关就是这个号在账号表里的 enabled
//（config.json 的 douyinAccounts / xhsAccounts / bilibiliAccounts 每条的 enabled），关掉的号不进 getTargets，体检、登录提醒、发布都不再管它。走现成的账号整表保存接口，只翻这一条
const ACC = { douyin: ['/api/douyin-accounts', 'douyinAccounts', ['id', 'name', 'nickname', 'uid', 'note', 'ccbagAccount', 'enabled']], xhs: ['/api/xhs-accounts', 'xhsAccounts', ['id', 'name', 'nickname', 'note', 'enabled']], bilibili: ['/api/bilibili-accounts', 'bilibiliAccounts', ['id', 'name', 'uid', 'enabled']] };
document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-plat-toggle]'); if (!b || b.disabled) return;
  e.preventDefault(); e.stopPropagation();
  const [url, key, fields] = ACC[b.dataset.platToggle], id = b.dataset.acc, on = b.dataset.on === '1';
  if (!on && !confirm(`关掉${b.dataset.label}？关掉后这个号不体检、不提醒登录、不发布，随时能再打开。`)) return;
  b.disabled = true;
  try {
    const list = (await api(url))[key] || [];
    if (!list.some(a => a.id === id)) throw new Error('账号表里没有这个号，先到系统页把它登记成独立账号');
    const rows = list.map(a => Object.fromEntries(fields.filter(f => a[f] != null).map(f => [f, f === 'enabled' ? (a.id === id ? on : a.enabled !== false) : a[f]])));
    for (const r of rows) { if (key === 'bilibiliAccounts' && r.uid == null) r.uid = ''; if (r.enabled == null) r.enabled = r.id === id ? on : true; }
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'replace', [key]: rows }) });
    const j = await r.json().catch(() => null);
    if (!r.ok || !j) throw new Error(j?.error || '保存失败');
    location.reload();
  } catch (x) { alert(x.message); b.disabled = false; }
}, true);
})();
