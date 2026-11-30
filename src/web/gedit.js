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
  const curOff = new Set(Array.isArray(cur.disabledPlatforms) ? cur.disabledPlatforms : []);
  const platOpts = (Array.isArray(cur.slots) && cur.slots.length ? cur.slots.map(s => [s.platform, s.platformName]) : [['douyin', '抖音'], ['xhs', '小红书'], ['bilibili', 'B站']]);
  const d = document.createElement('dialog'); d.className = 'gdlg';
  d.innerHTML = `<form method="dialog"><h3>编辑分组与启用平台</h3>
    <label>分组名字<input name="name" maxlength="40" required value="${esc(cur.name)}"></label>
    <label>内容定位（名字旁的小标签，可留空）<input name="topic" maxlength="100" value="${esc(cur.topic || '')}"></label>
    <div class="g-plat-checks"><span>启用的平台（取消勾选即暂不启用）</span><div class="g-plat-check-list">${platOpts.map(([pid, pname]) => `<label class="g-plat-chk"><input type="checkbox" name="platOn" value="${esc(pid)}" ${!curOff.has(pid) ? 'checked' : ''}>${esc(pname)}</label>`).join('')}</div></div>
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
    const disabledPlatforms = [...d.querySelectorAll('[name=platOn]')].filter(cb => !cb.checked).map(cb => cb.value);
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
        disabledPlatforms: g.id === id ? disabledPlatforms : (g.disabledPlatforms || []),
        enabled: g.enabled !== false,
        accounts: g.accounts || {},
      }));
      const r = await fetch('/api/groups', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'replace', groups }) });
      const j = await r.json().catch(() => null);
      if (!r.ok || !j) throw new Error(j?.error || '保存失败');
      d.close();
      if (typeof globalThis.__refreshGroupsView === 'function') await globalThis.__refreshGroupsView();
      else location.reload();
    } catch (x) { err.textContent = x.message; ok.disabled = false; }
  };
}, true);
// 每个分组单独开关平台：写入分组的 disabledPlatforms（同时兼容重新启用旧版账号表里的 enabled:false），跳过体检、采集、告警、要你动手和发布
document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-plat-toggle]'); if (!b || b.disabled) return;
  e.preventDefault(); e.stopPropagation();
  const groupId = b.dataset.group, platform = b.dataset.platToggle, on = b.dataset.on === '1';
  if (!groupId) return;
  b.disabled = true;
  try {
    const r = await fetch('/api/groups', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'toggle-platform', groupId, platform, enabled: on }),
    });
    const j = await r.json().catch(() => null);
    if (!r.ok || !j) throw new Error(j?.error || '保存失败');
    if (typeof toast === 'function') toast(on ? `已启用 ${b.dataset.label || platform}` : `已暂不启用 ${b.dataset.label || platform}（跳过检查与告警）`);
    if (typeof globalThis.__refreshGroupsView === 'function') await globalThis.__refreshGroupsView();
    else location.reload();
  } catch (x) { alert(x.message); b.disabled = false; }
}, true);
})();
