// 改分组名、内容定位与默认承接频道/题材（用户 11-29 21:17 + 11-30 04:52）：点名字旁的铅笔或「配置承接规则」当场改。存的还是 config.groups，走现成的整表保存接口
(() => {
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const api = async (p) => { const r = await fetch(p); if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || r.status); return r.json(); };
const splitList = (s, ch = false) => String(s || '').split(ch ? /[,，、;；\n\s]+/ : /[,，、;；\n]+/).map(x => x.trim()).filter(Boolean);
document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-group-edit]'); if (!b) return;
  e.preventDefault(); e.stopPropagation();
  const id = b.dataset.groupEdit, data = await api('/api/groups');
  const cur = (data.groups || []).find(g => g.id === id);
  if (!cur) return alert('没找到这个分组，刷新后再试');
  const known = data.knownChannels || ['#宣传', '#擦边', '#带货', '#宠物', '#日常'];
  const curCh = Array.isArray(cur.channels) ? cur.channels : [];
  const curTp = Array.isArray(cur.topics) ? cur.topics : [];
  const d = document.createElement('dialog'); d.className = 'gdlg';
  d.innerHTML = `<form method="dialog"><h3>编辑分组与自动承接规则</h3>
    <label>分组名字<input name="name" maxlength="40" required value="${esc(cur.name)}"></label>
    <label>内容定位（名字旁的小标签，可留空）<input name="topic" maxlength="100" value="${esc(cur.topic || '')}"></label>
    <label>默认承接来源频道（发起复刻时自动归到这组，逗号或空格分隔）<input name="channels" placeholder="如：#擦边, #宠物" value="${esc(curCh.join(', '))}"></label>
    <div class="g-ch-picks" data-dlg-picks>${known.map(ch => `<button type="button" class="g-ch-pick${curCh.includes(ch) ? ' on' : ''}" data-pick-ch="${esc(ch)}">${esc(ch)}</button>`).join('')}</div>
    <label>默认承接题材关键词（频道未命中时兜底，逗号或顿号分隔）<input name="topics" placeholder="如：宠物、猫咪、抽纸" value="${esc(curTp.join('、'))}"></label>
    <div class="err" role="status"></div>
    <div class="btns"><button type="button" class="btn" data-x>取消</button><button type="submit" class="btn pri">保存</button></div></form>`;
  document.body.append(d); d.showModal();
  const focusRules = b.dataset.groupEditFocus === 'rules';
  (focusRules ? d.querySelector('[name=channels]') : d.querySelector('[name=name]')).focus();
  if (!focusRules) d.querySelector('[name=name]').select();
  const syncPicks = () => {
    const vals = new Set(splitList(d.querySelector('[name=channels]').value, true).map(x => x.replace(/^#+/, '').toLowerCase()));
    for (const p of d.querySelectorAll('[data-pick-ch]')) p.classList.toggle('on', vals.has(p.dataset.pickCh.replace(/^#+/, '').toLowerCase()));
  };
  d.querySelector('[name=channels]').addEventListener('input', syncPicks);
  d.querySelector('[data-dlg-picks]').addEventListener('click', (ev) => {
    const p = ev.target.closest('[data-pick-ch]'); if (!p) return;
    const inp = d.querySelector('[name=channels]');
    const curList = splitList(inp.value, true);
    const key = p.dataset.pickCh.replace(/^#+/, '').toLowerCase();
    const exists = curList.some(x => x.replace(/^#+/, '').toLowerCase() === key);
    const next = exists ? curList.filter(x => x.replace(/^#+/, '').toLowerCase() !== key) : [...curList, p.dataset.pickCh];
    inp.value = next.join(', ');
    syncPicks();
  });
  d.addEventListener('close', () => d.remove());
  d.querySelector('[data-x]').onclick = () => d.close();
  d.querySelector('form').onsubmit = async (ev) => {
    ev.preventDefault();
    const name = d.querySelector('[name=name]').value.trim(), topic = d.querySelector('[name=topic]').value.trim();
    const channels = splitList(d.querySelector('[name=channels]').value, true);
    const topics = splitList(d.querySelector('[name=topics]').value, false);
    const err = d.querySelector('.err'), ok = d.querySelector('[type=submit]');
    if (!name) return;
    ok.disabled = true;
    try {
      const all = (await api('/api/groups')).groups || [];
      const groups = all.map(g => ({
        id: g.id,
        name: g.id === id ? name : g.name,
        topic: g.id === id ? topic : (g.topic || ''),
        note: g.note || '',
        channels: g.id === id ? channels : (g.channels || []),
        topics: g.id === id ? topics : (g.topics || []),
        enabled: g.enabled !== false,
        accounts: g.accounts || {},
      }));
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
