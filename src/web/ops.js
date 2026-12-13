// z家公共运维与监控卡片渲染（机器、Colab、z家服务、额度、中转站运行概况与上游钱包、异常收集）
// 由 home.html（总览告警摘要）与 pages.html（系统页运维监控区）共用，避免重复实现

const OPS_MB_GIB = 2 ** 30; // 来源：按 1024^3 字节换算本机 GiB，与系统设置/Stats 一致
const OPS_WARN_PCT = 75;    // 来源：沿用 home.html 既有占用率 75% 橙色预警档
const OPS_CRIT_PCT = 90;    // 来源：沿用 home.html 既有占用率 90% 红色告警档
const OPS_LOW_LEFT = 10;    // 来源：沿用 home.html 既有剩余额度 10% 以下标红档
const OPS_MID_LEFT = 30;    // 来源：沿用 home.html 既有剩余额度 30% 以下标橙档
const OPS_MIN_BAR_PCT = 2;  // 来源：沿用 home.html 既有最小进度条可见宽度 2%
const OPS_MACHINE_CORE_LEAD = 3; // 来源：用户原话「展示前3个和raksmart就好」

const GB = (n) => n == null ? '–' : n >= 1e12 ? (n / 1e12).toFixed(1) + ' TB' : (n / 1e9).toFixed(n >= 1e11 ? 0 : 1) + ' GB';
const dur = (s) => s == null ? '' : s >= 86400 ? Math.floor(s / 86400) + ' 天' : s >= 3600 ? Math.floor(s / 3600) + ' 小时' : Math.max(1, Math.round(s / 60)) + ' 分钟';
const opsTone = (left) => left <= OPS_LOW_LEFT ? 'low' : left <= OPS_MID_LEFT ? 'mid' : '';
const pairGiB = (used, total) => `${(used / OPS_MB_GIB).toFixed(1)}/${Math.round(total / OPS_MB_GIB)} GB`;
const opsRg = (r, name, sub = '', title = '', cls = '') => `<div class="rg ${cls}"${title ? ` title="${esc(title)}"` : ''}>${r}<b>${name}</b>${sub ? `<small>${sub}</small>` : ''}</div>`;
const opsRgOff = (name, sub, title = '') => opsRg(ring(0, { tone: 'off', mid: '–' }), esc(name), esc(sub), title, 'dim');
const opsPair = (used, total) => { const [a, ua] = GB(used).split(' '), b = GB(total); return (ua === b.split(' ')[1] ? a : a + ' ' + ua) + '/' + b; };
const opsLeftRing = (left, name, sub, title = '', size = '') => {
  const l = Math.max(0, Math.min(100, Math.round(left)));
  return opsRg(ring(l, { tone: opsTone(l), mid: `${l}<i>%</i>`, size }), name, sub, title);
};
const opsMeter = (lab, p, val, { kind = '', lvl = '', title = '' } = {}) => `<div class="mrow"${title ? ` title="${esc(title)}"` : ''}><span>${lab}</span><b class="${lvl === 'low' ? 'low' : ''}">${val}</b><span class="mtr ${kind}">${p > 0 ? `<i class="${lvl}" style="width:${Math.max(OPS_MIN_BAR_PCT, Math.min(100, p)).toFixed(1)}%"></i>` : ''}</span></div>`;
const opsBarOff = (lab, val, title = '') => `<div class="mrow none"${title ? ` title="${esc(title)}"` : ''}><span>${esc(lab)}</span><b>${esc(val)}</b><span class="mtr"></span></div>`;
const opsUseBar = (lab, used, total, what = '', title = '') => {
  if (used == null || !total) return opsBarOff(lab, '没拿到');
  const p = Math.min(100, used / total * 100);
  return opsMeter(lab, p, what || opsPair(used, total), { kind: 'u', lvl: p >= OPS_CRIT_PCT ? 'low' : p >= OPS_WARN_PCT ? 'mid' : '', title: title || `${lab} ${GB(used)} / ${GB(total)}` });
};
const opsLeftBar = (lab, left, val, title = '') => {
  const l = Math.max(0, Math.min(100, left));
  return opsMeter(lab, l, val, { lvl: opsTone(Math.round(l)), title });
};
const opsPips = (on, total, cls = '', bad = 0) => `<span class="pips ${cls}">${Array.from({ length: total }, (_, i) => `<i class="${i < on ? 'on' : i >= total - bad ? 'bad' : ''}"></i>`).join('')}</span>`;
const opsPts = (n) => n.toLocaleString('en-US');
const opsUsedTip = (name, c) => `${name} 剩 ${opsPts(c.balance)} 积分，本月${c.shared ? '整个账号合计用了' : '已用'} ${opsPts(c.used)}（${c.shared ? '和朋友共用，两边用的都算；' : ''}从 ${when(c.since)} 起按余额下降累加，估算${c.added ? `；期间余额回升 ${opsPts(c.added)}` : ''}）`;
const usd = (n) => n == null || !Number.isFinite(Number(n)) ? '–' : '$' + Number(n).toFixed(2);
const usdSigned = (n) => n == null || !Number.isFinite(Number(n)) ? '–' : (Number(n) > 0 ? '+$' + Number(n).toFixed(2) : Number(n) < 0 ? '-$' + Math.abs(Number(n)).toFixed(2) : '$0.00');
const opsHms = (iso) => { if (!iso) return ''; const d = new Date(iso); return isNaN(d) ? '' : `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`; };
const opsWhenWithSec = (iso) => { if (!iso) return ''; const d = new Date(iso); return isNaN(d) ? esc(iso) : `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`; };

const roleStatusTuple = (r) => !r.online ? ['bad', '离线'] : r.paused ? ['', '暂停'] : r.busy ? ['busy', '在忙'] : ['ok', '空闲'];
const quotaBarLabel = (label) => {
  const raw = String(label || '').trim();
  if (!raw) return '额度';
  if (raw === '5h') return '5h 额度';
  if (raw === '周') return '周额度';
  return `${raw} 额度`;
};

function aiRoleRow(r) {
  const st = roleStatusTuple(r);
  const bars = (r.windows || []).map(w => {
    const lab = quotaBarLabel(w.label);
    const val = `${Math.round(w.left)}%${w.resetIn ? `<small> · ${dur(w.resetIn)}后满</small>` : ''}`;
    const tip = `${r.display} ${lab} 剩 ${w.left}%${r.quotaStale && r.quotaCachedAt ? '（沿用 ' + ago(r.quotaCachedAt) + ' 查到的值）' : ''}`;
    return opsLeftBar(esc(lab), w.left, val, tip);
  });
  if (!bars.length && (r.cooling || r.exhausted)) {
    bars.push(opsBarOff('5h 额度', r.cooling ? `冷却到 ${when(r.cooling)}` : '额度用完', `${r.display} 额度用完${r.cooling ? '，冷却到 ' + when(r.cooling) : ''}`));
  }
  const taskHint = r.busy && r.task ? ` · ${r.task}` : '';
  return `<div class="ai-role${r.exhausted ? ' is-low' : ''}">
    <div class="ai-role-head">
      <i class="dot ${st[0]}"></i><b>${esc(r.display)}</b>
      ${st[0] === 'ok' ? '' : `<span class="chip ${st[0]}">${st[1]}</span>`}
      ${r.model ? `<small title="${esc(r.model + taskHint)}">${esc(r.model)}</small>` : ''}
    </div>
    <div class="mbars">${bars.join('')}</div>
    ${r.quotaStale && r.quotaCachedAt ? `<div class="qnote">暂时查不到，沿用 ${esc(ago(r.quotaCachedAt))}查到的值</div>` : ''}
  </div>`;
}

function machineCard(m) {
  const sub = m.kind === 'mac' ? (m.remote ? (m.remoteLabel || 'Tailscale') : '本机') : m.kind === 'win' ? 'Tailscale' : m.kind === 'server' ? (m.country ? m.country.toUpperCase() + ' · 服务器' : '服务器') : '';
  if (!m.online) return `<div class="panel mc"><div class="nm"><i class="dot bad"></i><b>${esc(m.name)}</b><small>${sub}</small></div><div class="off">离线${m.note ? '：' + esc(m.note) : ''}</div></div>`;
  const big = (p, lab, subTxt, title) => opsRg(ring(p, { tone: p >= OPS_CRIT_PCT ? 'low' : p >= OPS_WARN_PCT ? 'mid' : 'u', mid: `${Math.round(p)}<i>%</i>`, size: 'xl' }), lab, subTxt, title);
  const cpu = m.cpu != null ? big(Math.min(100, m.cpu), 'CPU', '', `CPU ${m.cpu.toFixed(0)}%${m.kind === 'mac' && m.load != null ? `，负载 ${m.load.toFixed(1)}（排队和运行的线程数，不是占用）` : ''}`)
    : opsRg(ring(0, { tone: 'off', mid: '–', size: 'xl' }), 'CPU', '不上报', '', 'dim');
  const t = m.traffic;
  const traf = t && t.total ? opsUseBar('流量', t.used, t.total, `用 ${GB(t.used)}<small> / ${GB(t.total)}</small>`, `本月流量 · 套餐 ${GB(t.total)}，用 ${GB(t.used)}，剩 ${GB(Math.max(0, t.total - t.used))}，${when(t.resetAt)} 重置`) : '';
  const macDisk = m.kind === 'mac' && m.diskFree != null
    ? opsUseBar('硬盘', m.diskUsed, m.diskTotal, `${opsPair(m.diskUsed, m.diskTotal)}<small> · 剩 ${GB(m.diskFree)}</small>`, `硬盘 ${GB(m.diskUsed)} / ${GB(m.diskTotal)} · 可用 ${GB(m.diskFree)}${m.diskAvail != null ? `（含可清除 ${GB(Math.max(0, m.diskFree - m.diskAvail))}，立即释放可用 ${GB(m.diskAvail)}，仅统计本机内置盘）` : '（仅统计本机内置盘）'}`)
    : opsUseBar('硬盘', m.diskUsed, m.diskTotal);
  return `<div class="panel mc"><div class="nm"><i class="dot ok"></i><b>${esc(m.name)}</b><small>${sub}${m.uptime ? ' · 开机 ' + dur(m.uptime) : ''}</small></div>
    <div class="mach">${cpu}<div class="mbars">${m.kind === 'mac' ? opsUseBar('内存', m.memUsed, m.memTotal, pairGiB(m.memUsed, m.memTotal), `内存 ${pairGiB(m.memUsed, m.memTotal)}`) : opsUseBar('内存', m.memUsed, m.memTotal)}${macDisk}${traf}</div></div></div>`;
}

function colabCard(c) {
  const u = c.util != null ? Math.round(c.util * 100) : null;
  return `<div class="panel mc"><div class="nm"><i class="dot ${c.util > 0 ? 'busy' : 'ok'}"></i><b>Colab ${esc(c.gpu || '卡')}</b><small title="${esc(c.name)}">${esc(c.account)}${c.hours != null ? ' · 开了 ' + c.hours + ' 小时' : ''} · 看门狗 ${esc(c.seenAt)} 报</small></div>
    <div class="mach">${u == null ? opsRg(ring(0, { tone: 'off', mid: '–', size: 'xl' }), '显卡', '没拿到', '', 'dim') : opsRg(ring(u, { tone: 'u', mid: `${u}<i>%</i>`, size: 'xl' }), '显卡', '')}<div class="mbars">${opsBarOff('内存', '不上报')}${opsBarOff('硬盘', '已用 ' + GB(c.diskUsed))}</div></div></div>`;
}

function serviceCard(s) {
  const tn = s.state === 'bad' ? 'bad' : s.state === 'warn' ? 'busy' : 'ok';
  const label = s.state === 'bad' ? '出错' : s.state === 'warn' ? '注意' : '正常';
  const last = s.lastSuccessAt ? ago(s.lastSuccessAt) : '还没有记录';
  return `<div class="sv mc svc${s.state === 'bad' ? ' red' : ''}">
    <div class="nm"><i class="dot ${tn}"></i><b>${esc(s.name)}</b>${tn === 'ok' ? '' : `<span class="chip ${tn}">${label}</span>`}</div>
    ${s.detail ? `<div class="sub" title="${esc(s.detail)}">${esc(s.detail)}</div>` : ''}
    <div class="qrow"><span>上次成功</span><span class="qnote"${s.lastSuccessAt ? ` title="${esc(when(s.lastSuccessAt))}"` : ''}>${esc(last)}</span><span></span></div>
    ${s.error ? `<div class="qnote red" title="${esc(s.error)}">${esc(s.error)}</div>` : ''}
    ${s.href ? `<div class="ft"><a href="${esc(s.href)}">打开 ›</a></div>` : ''}</div>`;
}

function splitMachinesForDisplay(machines = [], colabs = []) {
  const all = [
    ...(machines || []).map(item => ({ kind: 'machine', item })),
    ...(colabs || []).map(item => ({ kind: 'colab', item })),
  ];
  const coreIndices = new Set();
  for (let i = 0; i < Math.min(OPS_MACHINE_CORE_LEAD, all.length); i++) coreIndices.add(i);
  all.forEach((entry, i) => {
    if (/raksmart/i.test(String(entry.item?.name || ''))) coreIndices.add(i);
  });
  const core = [];
  const rest = [];
  all.forEach((entry, i) => {
    if (coreIndices.has(i)) core.push(entry);
    else rest.push(entry);
  });
  return { all, core, rest };
}

function machinesSectionHTML(machines = [], colabs = [], opts = {}) {
  const list = Array.isArray(machines) ? machines : [];
  const gpuList = Array.isArray(colabs) ? colabs : [];
  const { all, core, rest } = splitMachinesForDisplay(list, gpuList);
  const id = opts.id || 'sec-machines';
  const title = opts.title || `机器${gpuList.length ? ' / Colab' : ''}（${all.length}）`;
  const open = !!opts.open;
  const showAll = !!opts.showAll;
  const machOff = list.filter(m => m.online === false).length;
  const onCnt = list.length - machOff;
  const hasRaksmart = core.some(e => /raksmart/i.test(String(e.item?.name || '')));
  const summaryParts = [
    list.length ? (machOff ? `在线 ${onCnt}/${list.length} · ${machOff} 台离线` : `在线 ${onCnt}/${list.length}`) : '暂无机器数据',
    gpuList.length ? `Colab ${gpuList.length} 张卡` : '',
    all.length ? `默认收起 · 点开先显前 ${Math.min(OPS_MACHINE_CORE_LEAD, all.length)} 台${hasRaksmart ? '与 Raksmart' : ''}` : '',
  ].filter(Boolean);
  const visible = showAll ? all : core;
  const cardsHtml = visible.length
    ? `<div class="g6">${visible.map(e => e.kind === 'colab' ? colabCard(e.item) : machineCard(e.item)).join('')}</div>`
    : '<div class="fine">暂无机器监控数据</div>';
  const moreBtn = rest.length
    ? `<div class="ops-mach-more"><button type="button" class="btn sm" ${opts.moreAttr || 'data-machines-more'}>${showAll ? `收起其余 ${rest.length} 台机器 ▴` : `展开其余 ${rest.length} 台机器（共 ${all.length} 台） ▾`}</button><span>${showAll ? `已展示全部 ${all.length} 台` : `当前仅展示前 ${Math.min(OPS_MACHINE_CORE_LEAD, all.length)} 台${hasRaksmart ? '和 Raksmart' : ''}`}</span></div>`
    : '';
  const toggleAttr = opts.toggleAttr ? ` ${opts.toggleAttr}` : '';
  return `<details class="panel sys-ops-det ops-machines-det${machOff ? ' has-alert' : ''}" id="${esc(id)}"${toggleAttr}${open ? ' open' : ''}><summary><b>${esc(title)}</b><span>${esc(summaryParts.join(' · '))}</span></summary><div class="sys-ops-body">${cardsHtml}${moreBtn}</div></details>`;
}

function quotaCards(S, G, rs) {
  const colab = !S || S.error ? [] : (S.colab || []).map(c => {
    if (c.error) return opsBarOff('Colab ' + c.label, c.error, c.error);
    const all = c.balance + c.used, left = all ? c.balance / all * 100 : 100;
    return opsLeftBar('Colab ' + esc(c.label), left, `剩 ${Math.round(c.balance)} 积分`, opsUsedTip(c.label, c));
  });
  const flowData = S?.flow;
  const flowList = Array.isArray(flowData?.accounts) ? flowData.accounts : [];
  const flowBars = !flowData ? [] : flowData.error ? [opsBarOff('Flow', flowData.error, flowData.error)]
    : flowList.map(f => {
        const name = flowList.length > 1 ? `Flow ${f.label}` : 'Flow';
        if (f.error) return opsBarOff(name, f.error, `${f.email || f.label}：${f.error}`);
        const all = f.balance + f.used, left = all ? f.balance / all * 100 : (f.balance > 0 ? 100 : 0);
        return opsLeftBar(esc(name), left, `剩 ${fmt(f.balance)} 积分`, opsUsedTip(f.email || f.label, f));
      });
  const a = S?.api;
  const apiBar = !a ? opsBarOff('生图生视频', '读不到') : a.error ? opsBarOff('生图生视频', a.error, a.error)
    : `<div class="mrow" title="${a.unlimited ? '令牌不限额' : '有额度上限'}"><span>生图生视频</span><b>本月 $${(a.usedUsd ?? 0).toFixed(2)}<small> · ${a.unlimited ? '不限额 ∞' : '有上限'}</small></b><span class="mtr dash"></span></div>`;
  const since = !S || S.error ? '' : ([...(S.colab || []), ...flowList].find(c => c.since && new Date(c.since).getDate() > 1) || {}).since;
  const flowLink = flowData?.href ? `<a href="${esc(flowData.href)}" target="_blank" rel="noopener">Flow 网页 ↗</a>` : '';
  const ftParts = [since ? `从 ${esc(when(since).split(' ')[0])} 起记` : '', flowLink].filter(Boolean);
  const cloud = `<div class="panel mc q"><div class="nm"><b>云端花费</b><small>${S?.at ? `${ago(S.at)}读的 · 一小时一读` : ''}</small></div>
    ${!S || S.error ? `<div class="qnote red">Colab 积分读不到：${esc(S?.error || '')}</div>` : ''}<div class="qbars">${colab.join('')}${flowBars.join('')}${apiBar}</div>
    ${ftParts.length ? `<div class="qft">${ftParts.join(' · ')}</div>` : ''}</div>`;

  const members = Array.isArray(rs) ? rs : [];
  const roleList = members.filter(r => r.source !== 'dsh');
  const dsh = members.filter(r => r.source === 'dsh');
  const meteredRoles = roleList.filter(r => r.windows?.length || r.cooling || r.exhausted);
  const errRoles = roleList.filter(r => !r.windows?.length && !r.cooling && !r.exhausted && r.quotaStatus === 'error');
  const waitRoles = roleList.filter(r => !r.windows?.length && !r.cooling && !r.exhausted && (r.quotaStatus === 'pending' || r.quotaStatus === 'retrying'));
  const muteRoles = roleList.filter(r => !r.windows?.length && !r.cooling && !r.exhausted && !['error', 'pending', 'retrying'].includes(r.quotaStatus));
  const staleCount = meteredRoles.filter(r => r.windows?.length && r.quotaStale).length;
  const busyCount = roleList.filter(r => r.busy).length;
  const rolePill = (r, extraCls = '', titleExtra = '') => {
    const st = roleStatusTuple(r);
    const badge = st[0] === 'ok' ? '' : st[1];
    const tip = [r.model, r.busy && r.task ? r.task : '', titleExtra].filter(Boolean).join(' · ');
    return `<span class="ai-role-pill${extraCls ? ' ' + extraCls : ''}"${tip ? ` title="${esc(tip)}"` : ''}><i class="dot ${st[0]}"></i><b>${esc(r.display)}</b>${badge ? `<em class="${st[0]}">${badge}</em>` : ''}</span>`;
  };
  const meteredHtml = meteredRoles.length ? `<div class="ai-roles">${meteredRoles.map(aiRoleRow).join('')}</div>` : '';
  const mutePillsHtml = muteRoles.length
    ? `<div class="ai-role-muted"><div class="ai-role-pills">${muteRoles.map(r => rolePill(r)).join('')}</div><div class="qnote">${esc(muteRoles.map(r => r.display).join('、'))} 的接口不报剩余额度</div></div>`
    : '';
  const subNotes = [
    errRoles.length ? `<div class="ai-role-muted"><div class="ai-role-pills">${errRoles.map(r => rolePill(r, 'is-err', r.quotaError || '')).join('')}</div><div class="qnote red" title="${esc(errRoles.map(r => `${r.display}: ${r.quotaError}`).join('；'))}">${esc(errRoles.map(r => r.display).join('、'))} 查额度持续失败</div></div>` : '',
    waitRoles.length ? `<div class="qnote">${esc(waitRoles.map(r => r.display).join('、'))} 正在查额度…</div>` : '',
    staleCount ? `<div class="qnote">${staleCount} 个角色暂时查不到，沿用上次查到的额度</div>` : '',
    mutePillsHtml,
    dsh.length ? `<div class="ai-role-foot"><div class="qnote">DSH 频道 · ${dsh.filter(r => r.online).length}/${dsh.length} 在线</div><div class="ai-role-pills">${dsh.map(r => rolePill(r)).join('')}</div></div>` : '',
  ].filter(Boolean).join('');
  const subMeta = roleList.length ? `${roleList.length} 个角色${busyCount ? ` · ${busyCount} 在忙` : ''}` : '各角色';
  const sub = `<div class="panel mc q ai-quota-card"><div class="nm"><b>AI 订阅额度</b><small>${esc(subMeta)}</small></div>
    ${meteredHtml}${subNotes || (!meteredHtml ? '<div class="qnote">暂无角色额度数据</div>' : '')}</div>`;

  const sv = (G?.servers || []).filter(m => m.traffic && m.traffic.total);
  const next = sv.map(m => m.traffic.resetAt).filter(Boolean).sort()[0];
  const traf = `<div class="panel mc q"><div class="nm"><b>服务器流量</b><small>本月</small></div>
    ${sv.length ? `<div class="qbars">${sv.map(m => { const t = m.traffic, left = Math.max(0, 100 - t.used / t.total * 100); return opsLeftBar(esc(m.name), left, `剩 ${GB(Math.max(0, t.total - t.used))}<small> / ${GB(t.total)}</small>`, `${m.name} 套餐 ${GB(t.total)}，用 ${GB(t.used)}，${when(t.resetAt)} 重置`); }).join('')}</div>` : `<div class="qnote">${G?.servers == null ? '服务器监控没连上' : '服务器没配流量周期'}</div>`}
    ${next ? `<div class="qft">最早 ${esc(when(next).split(' ')[0])} 重置</div>` : ''}</div>`;
  return cloud + sub + traf;
}

function newapiSection(N, opts = {}) {
  if (!N) return '';
  const profitWin = opts.profitWindow || (N.profit?.window === '24h' ? '24h' : 'today');
  const profitByWin = opts.profitByWindow || { today: null, '24h': null };
  const profitSwitchBusy = !!opts.profitSwitchBusy;
  const profitSwitchError = opts.profitSwitchError || '';
  const refreshBtn = typeof opts.refreshBtnHtml === 'function' ? opts.refreshBtnHtml('sm gw-sec-refresh') : '';
  const secHead = (note, links) => opts.hideHeader ? '' : `<div class="gw-sec" id="sec-newapi"><h2>中转站运行概况</h2><span>${note}</span>${links ? `<div class="gw-sec-links">${links}</div>` : ''}</div>`;
  const linksHtml = [
    refreshBtn,
    ...(N?.consoleUrl ? [
      `<a href="${safeUrl(N.consoleUrl)}" target="_blank" rel="noopener">中转站后台 ↗</a>`,
      `<a href="${safeUrl(N.profitUrl)}" target="_blank" rel="noopener">盈利诊断 ↗</a>`,
      `<a href="${safeUrl(N.channelsUrl)}" target="_blank" rel="noopener">渠道管理 ↗</a>`,
    ] : []),
  ].filter(Boolean).join('');

  if (!N.configured) {
    return secHead('未接入 · 还没配中转站只读凭据，不编数', linksHtml) + `<div class="g6">
      <div class="panel mc na-card"><div class="nm"><i class="dot"></i><b>实时并发与请求</b><span class="chip">未接入</span></div><div class="qnote">配置只读访问令牌后显示实时并发与近 1 小时请求、报错率</div><div class="ft"><span>仅后端只读读取</span><a href="${safeUrl(N.consoleUrl)}" target="_blank" rel="noopener">中转站后台 ↗</a></div></div>
      <div class="panel mc na-card"><div class="nm"><i class="dot"></i><b>今日盈利概况</b><span class="chip">未接入</span></div><div class="qnote">接入后按实收、估算成本、净利、毛利率展示（默认排掉自己号）</div><div class="ft"><span>默认 exclude_self=true</span><a href="${safeUrl(N.profitUrl)}" target="_blank" rel="noopener">盈利诊断 ↗</a></div></div>
      <div class="panel mc na-card"><div class="nm"><i class="dot"></i><b>渠道健康与预警</b><span class="chip">未接入</span></div><div class="qnote">接入后展示启用、自动禁用、手动禁用与报错飙升标红预警</div><div class="ft"><span>异常自动标红</span><a href="${safeUrl(N.channelsUrl)}" target="_blank" rel="noopener">渠道管理 ↗</a></div></div>
    </div>`;
  }

  const C = N.concurrency, H = N.hourStats, CH = N.channels;
  const activeProfitWin = N.profit?.window === '24h' && !profitByWin.today && !profitByWin['24h'] ? '24h' : profitWin;
  const P = activeProfitWin === '24h' ? (N.profitWindows?.['24h'] || profitByWin['24h'] || (N.profit?.window === '24h' ? N.profit : null)) : (N.profit || profitByWin.today);
  const concOk = C && !C.error, hrOk = H && !H.error;
  const concAlert = !!(C?.error || H?.error || H?.errorSpike);
  const concTone = concAlert ? 'bad' : (concOk && C.total > 0 ? 'busy' : 'ok');
  const concChip = H?.errorSpike ? '<span class="chip bad">报错飙升</span>' : (C?.error || H?.error) ? '<span class="chip bad">拉取失败</span>' : '';
  const concCard = `<div class="panel mc na-card${concAlert ? ' red' : ''}">
    <div class="nm"><i class="dot ${concTone}"></i><b>实时并发与请求</b>${concChip}<small>近 1 小时</small></div>
    <div class="na-nums">
      <div><b>${concOk ? fmt(C.total) : '–'}</b><span>实时并发</span></div>
      <div><b>${hrOk ? fmt(H.totalRequests) : '–'}</b><span>近 1 小时请求</span></div>
      <div><b${H?.errorSpike ? ' style="color:var(--crit)"' : ''}>${hrOk ? (H.errorRate * 100).toFixed(1) + '%' : '–'}</b><span>报错率${hrOk ? `（${fmt(H.errorRequests)} 错）` : ''}</span></div>
    </div>
    <div class="kv2"><span>请求速率</span><div>${hrOk ? `<div class="ln"><b>${H.rpm != null ? fmt(H.rpm) : '–'}</b> RPM${H.tpm != null ? `<small>${fmt(H.tpm)} TPM</small>` : ''}${H.usedUsd != null ? `<small>消耗 ${usd(H.usedUsd)}</small>` : ''}</div>` : `<div class="qnote red">${esc(H?.error || '近 1 小时请求统计读不到')}</div>`}</div></div>
    <div class="kv2"><span>活跃渠道</span><div>${concOk ? (C.items?.length ? C.items.slice(0, 3).map(it => `<div class="ln">${esc(it.channelName || `#${it.channelId}`)}<small>并发 ${fmt(it.current)}</small></div>`).join('') : '<div class="ln">当前没有在途并发</div>') : `<div class="qnote red">${esc(C?.error || '实时并发读不到')}</div>`}</div></div>
    <div class="ft"><span>${concOk && C.scope ? `作用域 ${esc(C.scope)}` : '只读实时状态'}</span><a href="${safeUrl(N.consoleUrl)}" target="_blank" rel="noopener">中转站后台 ↗</a></div>
  </div>`;

  const profitOk = P && P.mode === 'profit' && !P.error;
  const profitFallback = P && P.mode === 'token_fallback';
  const profitAlert = !!(P && !profitFallback && (P.error || P.loss));
  const profitTone = P?.error && !profitFallback ? 'bad' : P?.loss ? 'bad' : profitFallback ? 'busy' : 'ok';
  const profitChip = P?.loss ? '<span class="chip bad">净利为负</span>' : profitFallback ? '<span class="chip busy">仅消耗</span>' : (P?.error ? '<span class="chip bad">拉取失败</span>' : '');
  const profitNums = profitOk ? `<div class="na-nums n4">
      <div><b>${usd(P.revenueUsd)}</b><span>实收</span></div>
      <div><b>${usd(P.costUsd)}</b><span>估算成本</span></div>
      <div><b style="color:${P.profitUsd < 0 ? 'var(--crit)' : 'var(--good)'}">${usdSigned(P.profitUsd)}</b><span>净利</span></div>
      <div><b style="color:${P.marginRate != null && P.marginRate < 0 ? 'var(--crit)' : ''}">${P.marginRate != null ? (P.marginRate * 100).toFixed(1) + '%' : '–'}</b><span>毛利率</span></div>
    </div>` : profitFallback ? `<div class="na-nums">
      <div><b>${P.todayUsedUsd != null ? usd(P.todayUsedUsd) : '–'}</b><span>今日总消耗</span></div>
      <div><b>–</b><span>估算成本</span></div>
      <div><b>–</b><span>净利 / 毛利率</span></div>
    </div>` : '';
  const profitWindowLabel = (P?.window || activeProfitWin) === '24h' ? '近 24 小时' : '当天';
  const profitBody = profitSwitchBusy && !P
    ? `<div class="qnote">正在拉取${profitWindowLabel}盈利…</div>`
    : profitSwitchError && !P
      ? `<div class="qnote red">${esc(profitSwitchError)}</div>`
      : profitOk
        ? `<div class="kv2"><span>统计口径</span><div><div class="ln">有效请求 <b>${fmt(P.requests)}</b>${P.excludeSelf ? `<small>已排除自己 ${fmt(P.excludedRequests)} 次</small>` : ''}</div>${P.unknownCosts ? `<div class="ln"><small>未知成本 ${fmt(P.unknownCosts)} 条${P.coverageRate != null ? ` · 覆盖 ${(P.coverageRate * 100).toFixed(0)}%` : ''}</small></div>` : ''}</div></div>`
        : profitFallback
          ? `<div class="qnote">${esc(P.note || '盈利明细仅支持浏览器会话')}</div>${P.error ? `<div class="qnote red">${esc(P.error)}</div>` : ''}`
          : `<div class="qnote red">${esc(P?.error || '盈利概况读不到')}</div>`;
  const profitSeg = `<div class="na-seg" role="tablist" aria-label="盈利时间窗"><button type="button" role="tab" aria-selected="${activeProfitWin === 'today'}" class="${activeProfitWin === 'today' ? 'on' : ''}" data-profit-window="today"${profitSwitchBusy ? ' disabled' : ''}>今天</button><button type="button" role="tab" aria-selected="${activeProfitWin === '24h'}" class="${activeProfitWin === '24h' ? 'on' : ''}" data-profit-window="24h"${profitSwitchBusy ? ' disabled' : ''}>近 24 小时</button></div>`;
  const profitCard = `<div class="panel mc na-card${profitAlert ? ' red' : ''}">
    <div class="nm"><i class="dot ${profitTone}"></i><b>今日盈利概况</b>${profitChip}${profitSeg}</div>
    ${profitNums}${profitBody}
    <div class="ft"><span>${profitOk ? `${profitWindowLabel} · ${P.excludeSelf ? '已排自己号' : '含自己号'}` : profitWindowLabel}</span><a href="${safeUrl(N.profitUrl)}" target="_blank" rel="noopener">盈利诊断 ↗</a></div>
  </div>`;

  const chOk = CH && !CH.error;
  const chAlert = !!(CH?.error || (chOk && (CH.autoDisabled > 0 || CH.cooling > 0)) || H?.errorSpike);
  const chTone = CH?.error || (chOk && CH.autoDisabled > 0) || H?.errorSpike ? 'bad' : (chOk && (CH.cooling > 0 || CH.manualDisabled > 0) ? 'busy' : 'ok');
  const chChip = CH?.error ? '<span class="chip bad">拉取失败</span>'
    : CH?.autoDisabled > 0 ? `<span class="chip bad">${CH.autoDisabled} 自动禁用</span>`
    : CH?.cooling > 0 ? `<span class="chip busy">${CH.cooling} 冷却中</span>`
    : H?.errorSpike ? '<span class="chip bad">报错预警</span>' : '';
  const chNums = chOk ? `<div class="na-nums n4">
      <div><b style="color:var(--good)">${fmt(CH.enabled)}</b><span>启用中</span></div>
      <div><b${CH.autoDisabled > 0 ? ' style="color:var(--crit)"' : ''}>${fmt(CH.autoDisabled)}</b><span>自动禁用</span></div>
      <div><b>${fmt(CH.manualDisabled)}</b><span>手动禁用</span></div>
      <div><b>${CH.coolingSupported ? fmt(CH.cooling) : '–'}</b><span>${CH.coolingSupported ? '冷却中' : '短冷却(内存)'}</span></div>
    </div>` : '';
  const chBody = chOk
    ? `<div class="kv2"><span>故障预警</span><div>${CH.issues?.length ? CH.issues.slice(0, 3).map(ch => `<div class="ln"><span class="chip ${ch.status === 3 ? 'bad' : ch.cooling ? 'busy' : ''}">${ch.status === 3 ? '自动禁用' : ch.cooling ? '冷却中' : '手动禁用'}</span> ${esc(ch.name)}<small>${esc(ch.group)}${ch.reason ? ' · ' + esc(ch.reason) : ''}</small></div>`).join('') : (H?.errorSpike ? '<div class="qnote red">近 1 小时报错率飙升，建议去渠道管理排查上游</div>' : '<div class="ln">✓ 全部启用渠道健康</div>')}</div></div>`
    : `<div class="qnote red">${esc(CH?.error || '渠道健康读不到')}</div>`;
  const chCard = `<div class="panel mc na-card${chAlert ? ' red' : ''}">
    <div class="nm"><i class="dot ${chTone}"></i><b>渠道健康与预警</b>${chChip}<small>${chOk ? `共 ${fmt(CH.total)} 个` : ''}</small></div>
    ${chNums}${chBody}
    <div class="ft"><span>${chOk && !CH.coolingSupported ? '短冷却在内存，禁用与报错实时同步' : '异常自动标红'}</span><a href="${safeUrl(N.channelsUrl)}" target="_blank" rel="noopener">渠道管理 ↗</a></div>
  </div>`;

  const headNote = N.alert
    ? `<b style="color:var(--crit)">${esc((N.alerts || []).join(' · ') || N.error || '有异常提醒')}</b>`
    : `${esc(N.systemName || 'zzzxx.online')}${N.version ? ' · ' + esc(N.version) : ''}${N.at ? ' · ' + ago(N.at) + '读的' : ''}`;

  const W = N.wallets;
  let walletPanel = '';
  if (W && !W.error) {
    const ws = W.summary || {};
    const items = Array.isArray(W.items) ? W.items : [];
    const fmtRunway = (hrs) => hrs == null ? '续航待测' : hrs >= 48 ? `约撑 ${(hrs / 24).toFixed(1)} 天` : `仅撑 ${hrs.toFixed(1)}h`;
    const errBars = [
      ...(W.autoDisabledAlerts || []).map(a => `自动禁用 #${a.channelId} ${a.channelName}：${a.reason}`),
      ...(W.recentKeywordErrors || []).map(e => `报错关键词(${e.keyword}) #${e.channelId} ${e.channelName || ''}：${e.content}`),
      ...((N.priceSync?.inversionAlerts) || []).map(a => `价格倒挂 #${a.channelId} ${a.channelName}（${a.modelName || '模型'}）：${a.paused ? '已自动暂停' : '待处理'}${a.localSellUsd != null && a.upstreamCostUsd != null ? ` · 售 $${a.localSellUsd.toFixed(4)} vs 本 $${a.upstreamCostUsd.toFixed(4)}` : ''}`),
    ];
    const errBarHtml = errBars.length
      ? `<div class="na-walertbar">${errBars.slice(0, 3).map(t => `<div>${esc(t)}</div>`).join('')}</div>`
      : '';
    const publicWalletUrl = (w) => {
      if (!w || w.kind === 'pool') return '';
      const raw = String(w.origin || '').trim();
      const m = raw.match(/^https?:\/\/([^/:?#]+)(?::\d+)?(?:\/|$)/i);
      if (!m) return '';
      const host = m[1].toLowerCase();
      if (!host.includes('.') || host === 'localhost' || host.endsWith('.local')
        || /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)) {
        return '';
      }
      return safeUrl(raw);
    };
    const cardsHtml = items.length ? `<div class="na-wgrid">${items.map(w => {
      const isBad = w.status === 'invalid' || w.lowBalance || w.lowRunway || (w.kind === 'pool' && w.pool && w.pool.healthyAccounts === 0);
      const isWarn = !isBad && (w.setupHint || w.status === 'probe_error' || w.status === 'unlimited');
      const cls = isBad ? ' red' : isWarn ? ' warn' : '';
      let chip = '<span class="chip">正常</span>';
      if (w.status === 'invalid') chip = `<span class="chip bad">${esc(w.errorCode || '已失效')}</span>`;
      else if (w.lowBalance) chip = '<span class="chip bad">低水位</span>';
      else if (w.lowRunway) chip = '<span class="chip bad">续航不足</span>';
      else if (w.setupHint) chip = '<span class="chip">未开放查余额</span>';
      else if (w.status === 'probe_error') chip = '<span class="chip busy">拉取失败</span>';
      else if (w.source === 'manual_ledger') chip = '<span class="chip">本地台账</span>';
      else if (w.kind === 'pool') chip = `<span class="chip">${w.pool?.healthyAccounts ?? 0}/${w.pool?.totalAccounts ?? 0} 号可用</span>`;

      let balRow = '';
      if (w.kind === 'pool' && w.pool) {
        const leftStr = w.pool.minWeeklyLeftPct != null ? `周余 ${w.pool.minWeeklyLeftPct.toFixed(0)}%` : '号池状态';
        const extra = (w.pool.accounts || []).find(a => a.extraLeft)?.extraLeft || '';
        balRow = `<div class="na-wbal"><strong>${w.pool.healthyAccounts}/${w.pool.totalAccounts} 号</strong><small>${esc(leftStr)}${extra ? ' · ' + esc(extra) : ''}</small></div>`;
      } else if (w.balanceUsd != null) {
        const burnStr = w.burnRate24hUsd != null ? `日耗 ${usd(w.burnRate24hUsd)} · ${fmtRunway(w.estimatedHoursLeft)}` : '近24h暂无消耗';
        balRow = `<div class="na-wbal"><strong${(w.lowBalance || w.lowRunway) ? ' style="color:var(--crit)"' : ''}>${usd(w.balanceUsd)}</strong><small>${esc(burnStr)}</small></div>`;
      } else {
        balRow = `<div class="na-wbal"><strong style="color:var(--t3)">–</strong><small>${esc(w.setupHint ? '未开放查余额 · 不影响使用' : (w.errorMessage || '暂无余额'))}</small></div>`;
      }
      const chTags = (w.channels || []).map(ch => `<span class="na-wtag">#${ch.id} ${esc(ch.name)}</span>`).join('');
      const metaHint = w.status === 'invalid' && w.errorMessage ? `<div class="na-wmeta" style="color:var(--crit)">${esc(w.errorMessage)}</div>` : '';
      const walletHref = publicWalletUrl(w);
      const walletTitle = walletHref
        ? `<b><a class="na-wlink" href="${walletHref}" target="_blank" rel="noopener noreferrer">${esc(w.host || w.origin)} ↗</a></b>`
        : `<b>${esc(w.host || w.origin)}</b>`;
      return `<div class="na-witem${cls}">
        <div class="na-whead">${walletTitle}<small>${esc(w.protocol || '')}${w.channels?.length > 1 ? ` · ${w.channels.length}条共用` : ''}</small>${chip}</div>
        ${balRow}${metaHint}<div class="na-wtags">${chTags}</div>
      </div>`;
    }).join('')}</div>` : '<div class="qnote">当前没有启用中的上游钱包</div>';

    const summaryNote = [
      `共 ${fmt(ws.walletCount)} 个独立钱包/号池（覆盖 ${fmt(ws.totalEnabledChannels)} 条启用渠道）`,
      ws.lowestBalanceUsd != null ? `最低 ${usd(ws.lowestBalanceUsd)}` : '',
      ws.userQuotaDisabledChannels ? `未开开关 ${ws.userQuotaDisabledChannels} 条` : '',
      ws.invalidChannels ? `失效 ${ws.invalidChannels} 条` : '',
      `本地台账配置位 ${W.manualLedgerConfig?.count || 0} 条`,
    ].filter(Boolean).join(' · ');

    const priceSyncNote = N.priceSync && !N.priceSync.error
      ? ` · 定价同步：自动 ${fmt(N.priceSync.autoCount)} / 手动兜底 ${fmt(N.priceSync.manualCount)}（每 ${Math.max(1, Math.round((N.priceSync.intervalMinutes || 360) / 60))}h）`
      : '';
    const hasWalletAlert = !!(ws.lowAlertWallets || ws.invalidChannels || ws.autoDisabledKeywordAlerts || ws.recentErrorKeywordMatches || (N.priceSync?.inversionAlerts?.length));
    walletPanel = `<div class="g6"><div class="panel mc s6 na-card na-wallets${hasWalletAlert ? ' red' : ''}">
      <div class="nm"><i class="dot ${hasWalletAlert ? 'bad' : 'ok'}"></i><b>上游钱包与额度预警</b>${ws.lowAlertWallets ? `<span class="chip bad">${ws.lowAlertWallets} 低水位/低续航</span>` : ''}${ws.invalidChannels ? `<span class="chip bad">${ws.invalidChannels} 失效</span>` : ''}${N.priceSync?.inversionAlerts?.length ? `<span class="chip bad">${N.priceSync.inversionAlerts.length} 价格倒挂</span>` : ''}<small>${esc(summaryNote + priceSyncNote)}</small></div>
      ${errBarHtml}${cardsHtml}
      <div class="ft"><span>预警阈值：余额 &lt; $${W.thresholds?.minBalanceUsd ?? 15} 或续航 &lt; ${W.thresholds?.minHoursLeft ?? 48}h（1.2× 恢复迟滞）</span><a href="${safeUrl(N.channelsUrl)}" target="_blank" rel="noopener">去渠道管理处理 ↗</a></div>
    </div></div>`;
  } else if (W?.error) {
    walletPanel = `<div class="g6"><div class="panel mc s6 na-card na-wallets"><div class="nm"><i class="dot busy"></i><b>上游钱包与额度预警</b><span class="chip busy">待同步</span></div><div class="qnote">${esc(W.error)}</div></div></div>`;
  }

  return secHead(headNote, linksHtml) + `<div class="g6">${concCard}${profitCard}${chCard}</div>` + walletPanel;
}

// 收集当前真实影响运行的异常，指向系统页对应区块或看板
function collectActiveFaults(G, K, O) {
  const out = [];
  const h = O?.health;
  if (h && !h.nas) {
    out.push({ chip: '工程目录', tone: 'bad', name: '发布工程目录读不到', sub: '取链接和封面会失败', href: '/p#/system', act: '去系统看' });
  }
  if (h && !h.chrome) {
    out.push({ chip: '浏览器', tone: 'bad', name: '专用浏览器没开', sub: '平台登录检查与采集需启动', href: '/p#/system', act: '去系统看' });
  }
  for (const s of G?.services || []) {
    if (s.state === 'bad') out.push({ chip: '服务异常', tone: 'bad', name: s.name || s.id, sub: s.error || s.detail || '服务不可达', href: '/p#/system#sys-services', act: '去系统处理' });
  }
  const N = G?.newapi;
  if (N && N.ok !== false && N.alert) {
    out.push({ chip: '中转站/钱包', tone: 'bad', name: N.systemName || '中转站告警', sub: (N.alerts || []).join(' · ') || N.error || '渠道或钱包低水位异常', href: '/p#/system#sys-newapi', act: '去系统看' });
  }
  for (const m of [...(G?.machines || []), ...(G?.servers || [])]) {
    if (m.online === false) out.push({ chip: '机器离线', tone: 'bad', name: m.name || m.id, sub: m.error || '主机当前未在线', href: '/p#/system#sys-machines', act: '去系统看' });
  }
  for (const r of G?.roles || []) {
    if (r.exhausted) out.push({ chip: '额度耗尽', tone: 'busy', name: `${r.display || r.name} 额度用完`, sub: r.task || '需等周期恢复或切换', href: '/p#/system#sys-quota', act: '去系统看' });
  }
  if (K?.stuck > 0) {
    out.push({ chip: '看板卡住', tone: 'bad', name: `看板有 ${K.stuck} 项卡住`, sub: '点击打开看板人工处理或重派', href: '/kanban', act: '去看板' });
  }
  return out;
}
