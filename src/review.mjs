// 单期复盘（发布后第 1/3/7 天）和周报：只用麦田自己攒的数据（流量采样、每日流量、粉丝、站点）
import { db, getMeta, episodes, getTasks, NAMES } from './db.mjs';
import { config } from './feishu.mjs';
import { SITE, matchesSiteData } from './site.mjs';
import { douyinTargets, targetDisplayName } from './douyin-accounts.mjs';
import { askChecked, jsonOf } from './muse-review.mjs';
import { getAccountAudienceView, formatAudienceForAi } from './account-audience.mjs';
import { getAudienceAnalysisSummary } from './traffic-analytics.mjs';
import fs from 'node:fs'; import path from 'node:path'; import { fileURLToPath } from 'node:url';

const BASE_PL = ['bilibili', 'douyin', 'xhs', 'channels', 'youtube', 'x', 'instagram', 'threads', 'zsz'].filter(p => p !== 'zsz' || !SITE?.salesOnly);
const activePlatforms = () => {
  const dy = douyinTargets(config).map(t => t.id);
  const out = [];
  for (const p of BASE_PL) {
    if (p === 'douyin') out.push(...(dy.length ? dy : ['douyin']));
    else out.push(p);
  }
  return [...new Set(out)];
};
const nameOf = (p) => targetDisplayName(p, config) || NAMES[p] || p;
const DAY = 864e5;
const fmt = (n) => n == null ? '–' : Math.round(n).toLocaleString('en-US');
const pct = (a, b, d = 1) => b ? (a / b * 100).toFixed(d) + '%' : '–';
const bj = (t) => new Date(t + 8 * 3600e3).toISOString();           // 北京时间的 ISO 串
const dayOf = (t) => bj(t).slice(0, 10);
const pubAt = (ep) => Date.parse(ep.schedule || ep.created_at);
const short = (n) => (n || '').split(/[｜|]/)[0].trim();
const pjOf = (id) => { try { return JSON.parse((db.prepare('SELECT project FROM snapshots WHERE episode_id=?').get(id) || {}).project || '{}'); } catch { return {}; } };
// 和网页一致：publish.json 里写了 nick 就用它，否则取标题第一个标点前那段
const nickOf = (e) => pjOf(e.id).nick || (short(e.name).split(/[，,？?！!：:。]/)[0].trim() || short(e.name)).slice(0, 16);

// 某期某平台在时间 t 时的数据：优先用 6 小时一次的采样，没有就用每日流量里不晚于那天的最后一条
function at(eid, p, t) {
  const s = db.prepare('SELECT * FROM samples WHERE episode_id=? AND platform=? AND ts<=? ORDER BY ts DESC LIMIT 1').get(eid, p, new Date(t).toISOString().slice(0, 16));
  const m = db.prepare('SELECT * FROM metrics WHERE episode_id=? AND platform=? AND day<=? ORDER BY day DESC LIMIT 1').get(eid, p, dayOf(t));
  const r = s && (!m || s.ts.slice(0, 10) >= m.day) ? s : m;
  return r ? { views: r.views || 0, likes: r.likes || 0, comments: r.comments || 0, favorites: r.favorites || 0, shares: r.shares || 0 } : null;
}
const inter = (m) => m ? m.likes + m.comments + m.favorites + m.shares : 0;
// 有没有这一期在这个年龄附近的真实数据（麦田上线前的期没有，不能硬比）
const hasDataBy = (eid, t) => !!db.prepare('SELECT 1 FROM metrics WHERE episode_id=? AND day<=? LIMIT 1').get(eid, dayOf(t));

function snapshot(ep, ageDays) {
  const t = Math.min(Date.now(), pubAt(ep) + ageDays * DAY);
  const keys = [...new Set([...activePlatforms(), ...getTasks(ep.id).map(x => x.platform)])];
  const rows = keys.map(p => ({ p, m: at(ep.id, p, t) })).filter(r => r.m && r.m.views != null);
  const views = rows.reduce((s, r) => s + r.m.views, 0), ints = rows.reduce((s, r) => s + inter(r.m), 0);
  return { t, rows, views, ints };
}
const fansGain = (from, to) => {
  const out = {}; let sum = 0;
  for (const p of activePlatforms()) {
    const a = db.prepare('SELECT total FROM followers WHERE platform=? AND day<=? ORDER BY day DESC LIMIT 1').get(p, dayOf(from));
    const b = db.prepare('SELECT total FROM followers WHERE platform=? AND day<=? ORDER BY day DESC LIMIT 1').get(p, dayOf(to));
    if (a && b && p !== 'zsz') { out[p] = b.total - a.total; sum += out[p]; }
  }
  return { out, sum };
};
const siteSum = (from, to, includeStart = false) => !matchesSiteData(getMeta('siteShopName')) ? null : db.prepare(`SELECT SUM(reg) reg, SUM(vip) vip, SUM(orders) orders, SUM(revenue) revenue${SITE?.salesOnly ? ', SUM(refund) refund' : ''} FROM site_daily WHERE day${includeStart ? '>=' : '>'}? AND day<=?`).get(dayOf(from), dayOf(to));
const money = n => n == null ? '–' : n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const campaignOf = (ep) => (JSON.stringify(pjOf(ep.id).platforms || {}).match(/utm_campaign=([\w-]+)/) || [])[1] || '';

// 结构化复盘：网页和飞书卡片共用
export function review(ep, ageDays) {
  const cur = snapshot(ep, ageDays);
  const prev = episodes().filter(e => e.id !== ep.id && pubAt(e) < pubAt(ep) && hasDataBy(e.id, pubAt(e) + ageDays * DAY))
    .sort((a, b) => pubAt(b) - pubAt(a))[0];
  const pv = prev ? snapshot(prev, ageDays) : null;
  const fans = fansGain(pubAt(ep), cur.t);
  const camp = campaignOf(ep), conv = SITE?.salesOnly ? null : camp && db.prepare('SELECT * FROM site_campaigns WHERE campaign=?').get(camp);
  const site = SITE ? siteSum(pubAt(ep), cur.t) : null;
  return { ep: { id: ep.id, episode: ep.episode, name: ep.name, nick: nickOf(ep) }, ageDays, cur, prev: prev && { id: prev.id, nick: nickOf(prev), ...pv }, fans, conv, site };
}

export function reviewText(r) {
  const { ep, ageDays, cur, prev, fans, conv, site } = r;
  const L = [`📈 第 ${ep.episode ?? '?'} 期发布 ${ageDays} 天复盘｜${ep.nick}`];
  L.push(`全平台播放 ${fmt(cur.views)}，互动 ${fmt(cur.ints)}，互动率 ${pct(cur.ints, cur.views)}`);
  if (prev && prev.views) {
    const k = cur.views / prev.views;
    L.push(`同龄对比：上一期「${prev.nick}」第 ${ageDays} 天是 ${fmt(prev.views)}，这一期是它的 ${k >= 1 ? k.toFixed(1) + ' 倍' : pct(cur.views, prev.views, 0)}`);
  }
  L.push('');
  const sorted = [...cur.rows].sort((a, b) => b.m.views - a.m.views);
  for (const { p, m } of sorted) {
    const pm = prev && prev.rows.find(x => x.p === p);
    const cmp = pm && pm.m.views ? `，上一期同龄 ${fmt(pm.m.views)}` : '';
    L.push(`${nameOf(p)}：播放 ${fmt(m.views)}（占 ${pct(m.views, cur.views, 0)}）${p === 'zsz' || !inter(m) ? '' : `｜互动率 ${pct(inter(m), m.views)}`}${cmp}`);
  }
  const best = sorted[0], bestRate = [...cur.rows].filter(x => x.m.views >= 100).sort((a, b) => inter(b.m) / b.m.views - inter(a.m) / a.m.views)[0];
  L.push('');
  if (best) L.push(`播放主要来自 ${nameOf(best.p)}${bestRate && bestRate.p !== best.p ? `，互动最好的是 ${nameOf(bestRate.p)}（${pct(inter(bestRate.m), bestRate.m.views)}）` : ''}。`);
  if (Object.keys(fans.out).length) L.push(`发布后各平台涨粉 ${fans.sum >= 0 ? '+' : ''}${fmt(fans.sum)}（${Object.entries(fans.out).sort((a, b) => b[1] - a[1]).map(([p, v]) => `${nameOf(p)} ${v >= 0 ? '+' : ''}${fmt(v)}`).join('、')}）`);
  if (SITE?.salesOnly && site && site.orders != null) L.push(`${SITE.name}同期：订单 ${fmt(site.orders)}｜支付 ¥${money(site.revenue)}｜退款 ¥${money(site.refund)}`);
  else if (!SITE?.salesOnly && conv) L.push(`转化（按期归因）：注册 ${fmt(conv.reg)}｜会员 ${fmt(conv.vip)}｜订单 ${fmt(conv.orders)}｜收入 ¥${fmt(conv.revenue)}`);
  else if (!SITE?.salesOnly && site && site.reg != null) L.push(`${SITE.name}同期：新注册 ${fmt(site.reg)}｜新会员 ${fmt(site.vip)}｜收入 ¥${fmt(site.revenue)}（站点还没按期记录来源，这是同期总数）`);
  return L.join('\n');
}

// 周报：上周一到周日
export function weekly(now = Date.now()) {
  const d = new Date(now + 8 * 3600e3); const dow = (d.getUTCDay() + 6) % 7;          // 周一 = 0
  const thisMon = Date.parse(d.toISOString().slice(0, 10) + 'T00:00:00+08:00') - dow * DAY;
  const from = thisMon - 7 * DAY, to = thisMon - 1;                                    // 上周
  const pFrom = from - 7 * DAY, pTo = from - 1;                                         // 上上周
  const gain = (a, b) => {
    let sum = 0; const per = {}; const byEp = [];
    for (const e of episodes()) {
      let es = 0;
      for (const p of [...new Set([...activePlatforms(), ...getTasks(e.id).map(x => x.platform)])]) { const x = at(e.id, p, b), y = at(e.id, p, a); if (x) { const g = x.views - (y ? y.views : 0); per[p] = (per[p] || 0) + g; es += g; } }
      sum += es; if (es > 0) byEp.push({ e, es });
    }
    return { sum, per, byEp: byEp.sort((x, y) => y.es - x.es) };
  };
  const cur = gain(from, to), prv = gain(pFrom, pTo);
  const pubs = episodes().filter(e => pubAt(e) >= from && pubAt(e) <= to).sort((a, b) => pubAt(a) - pubAt(b));
  const fans = fansGain(from, to), fansP = fansGain(pFrom, pTo);
  const site = SITE ? siteSum(from, to, SITE.salesOnly) : null, siteP = SITE ? siteSum(pFrom, pTo, SITE.salesOnly) : null;
  const vs = (a, b) => b ? `（上周 ${fmt(b)}，${a >= b ? '+' : ''}${pct(a - b, b, 0)}）` : '';
  const L = [`🗓 麦田周报｜${dayOf(from).slice(5)} ～ ${dayOf(to).slice(5)}`];
  L.push(`发了 ${pubs.length} 期${pubs.length ? '：' + pubs.map(e => `「${nickOf(e)}」`).join('、') : ''}`);
  const hasM = db.prepare('SELECT 1 FROM metrics WHERE day>=? AND day<=? LIMIT 1').get(dayOf(from), dayOf(to));
  L.push(hasM ? `全平台新增播放 ${fmt(cur.sum)}${vs(cur.sum, prv.sum)}` : '这一周麦田还没有流量数据（从接入麦田那天起才有）');
  L.push(`各平台涨粉 ${fans.sum >= 0 ? '+' : ''}${fmt(fans.sum)}${vs(fans.sum, fansP.sum)}`);
  if (SITE?.salesOnly && site && site.orders != null) L.push(`${SITE.name}：订单 ${fmt(site.orders)}｜支付 ¥${money(site.revenue)}｜退款 ¥${money(site.refund)}`);
  else if (!SITE?.salesOnly && site && site.reg != null) L.push(`${SITE.name}：新注册 ${fmt(site.reg)}${vs(site.reg, siteP && siteP.reg)}｜新会员 ${fmt(site.vip)}｜收入 ¥${fmt(site.revenue)}`);
  L.push('');
  for (const [p, v] of Object.entries(cur.per).sort((a, b) => b[1] - a[1])) L.push(`${nameOf(p)}：新增播放 ${fmt(v)}${fans.out[p] != null ? `｜涨粉 ${fans.out[p] >= 0 ? '+' : ''}${fmt(fans.out[p])}` : ''}`);
  if (cur.byEp[0]) { L.push(''); L.push(`这周最能打：「${nickOf(cur.byEp[0].e)}」新增 ${fmt(cur.byEp[0].es)} 播放`); }
  return { key: dayOf(from), text: L.join('\n') };
}

// 复盘里的「好在哪、差在哪、下次怎么改」由群里的 Muse 写；程序只算好数字交给它，写进经验清单给做下一期视频的人读
const WD = ['日', '一', '二', '三', '四', '五', '六'];
const whenOf = (ep) => { const d = new Date(pubAt(ep) + 8 * 3600e3); return `周${WD[d.getUTCDay()]} ${d.toISOString().slice(11, 16)}`; };
// 给 Muse 的数据：复盘数字 + 各平台赞评藏转 + 和上一期同龄比 + 标题和发布时间
export function lessonData(r) {
  const { ep, cur, prev } = r;
  const L = [reviewText(r), '', `本期标题：${ep.name}；发布时间：${whenOf(r.epRaw)}`];
  const pe = prev && getEpisodeById(prev.id);
  if (pe) L.push(`上一期标题：${pe.name}；发布时间：${whenOf(pe)}`);
  for (const t of getTasks(ep.id)) if (t.published_title) L.push(`${nameOf(t.platform)}实际用的标题：${t.published_title}`);
  for (const { p, m } of cur.rows) {
    const pm = prev && prev.rows.find(x => x.p === p);
    L.push(`${nameOf(p)}明细：播放 ${m.views}，赞 ${m.likes}，评 ${m.comments}，藏 ${m.favorites}，转 ${m.shares}，互动率 ${pct(inter(m), m.views)}${pm && pm.m.views ? `；是上一期同龄的 ${pct(m.views, pm.m.views, 0)}（上一期：播放 ${pm.m.views}，赞 ${pm.m.likes}，评 ${pm.m.comments}，藏 ${pm.m.favorites}，转 ${pm.m.shares}）` : ''}`);
  }
  if (!(prev && prev.views)) L.push('没有可比的上一期');
  const zero = getTasks(ep.id).filter(t => t.state === 'published' && !(cur.rows.find(x => x.p === t.platform)?.m.views)).map(t => nameOf(t.platform));
  if (zero.length) L.push(`发了但还没有播放数据：${zero.join('、')}`);
  const keys = [...new Set([...cur.rows.map(x => x.p), ...getTasks(ep.id).map(x => x.platform)])];
  if (keys.length) {
    const aud = getAccountAudienceView(db, keys);
    if (aud.accounts.some(a => a.status !== 'not_collected')) {
      L.push(formatAudienceForAi(aud, new Map(keys.map(k => [k, nameOf(k)]))));
    }
  }
  return L.join('\n');
}
const listOf = (x) => (Array.isArray(x) ? x : [x]).map(v => String(v ?? '').replace(/\s+/g, ' ').trim()).filter(Boolean);
export async function lesson(r, { ask, cfg = config } = {}) {
  const data = lessonData(r);
  const prompt = `你来给我们的一期短视频写复盘结论（如数据中附带了对应账号受众与粉丝画像，请一并分析受众标签准不准、选品或内容方向及发布时段怎么调；未达门槛或未提供的数据不要编）。只能根据下面的数据下结论，引用的数字必须是数据里原样出现的（可以四舍五入），不要自己另算；没有的数据就说没有，不要编。
只回 1 个 JSON 对象，不要别的话：
{"good":["好在哪，1-3 条，每条 40 字内，带数据依据"],"bad":["差在哪，0-3 条，每条 40 字内，带数据依据"],"next":["下次怎么改，1-3 条，每条 60 字内，具体到选题、标题、封面、开头、受众匹配或发布时间，能照着做"]}

【数据】
${data}`;
  const { out } = await askChecked({
    prompt, data, cfg, ...(ask ? { ask } : {}),
    parse: (raw) => {
      const o = jsonOf(raw), l = { good: listOf(o.good ?? []), bad: listOf(o.bad ?? []), next: listOf(o.next ?? []) };
      if (!l.next.length) throw new Error('Muse 没写下次怎么改');
      return l;
    },
    cited: (l) => [...l.good, ...l.bad],
  });
  const { ep, ageDays } = r;
  return { ...out, head: `第 ${ep.episode ?? '?'} 期「${ep.nick}」发布 ${ageDays} 天（${whenOf(r.epRaw)} 发布，复盘于 ${dayOf(Date.now())}）` };
}
const getEpisodeById = (id) => episodes().find(e => e.id === id);
export const lessonText = (l) => [`好在：${l.good.join('；') || '暂无'}`, `差在：${l.bad.join('；') || '暂无'}`, `下次怎么改：${l.next.join('；')}`].join('\n');

// 经验清单：和数据库同目录的 review-lessons.md，每期一节（同一期再复盘就换成最新的），最新的在上面
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const LESSONS_PATH = process.env.MAITIAN_LESSONS || path.join(process.env.MAITIAN_DB ? path.dirname(process.env.MAITIAN_DB) : path.join(ROOT, 'data'), 'review-lessons.md');
const LESSONS_HEAD = '# z家复盘经验清单\n\n每期复盘自动写进来（发布后第 1/3/7 天和详情页「一键复盘」）。做下一期视频（选题、剧本、标题、封面、发布时间）开工前先读最上面几条，照「下次怎么改」调整。\n';
const LESSON_SPLIT_RE = /(?=<!-- (?:ep|traffic-daily):)/;
function upsertLessonBlock(mark, block, filePath = LESSONS_PATH) {
  let old = '';
  try { old = fs.readFileSync(filePath, 'utf8'); } catch {}
  const parts = old.split(LESSON_SPLIT_RE).slice(1).filter(x => !x.startsWith(mark));
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, LESSONS_HEAD + '\n' + [block, ...parts].map(x => x.trimEnd() + '\n').join('\n'));
}
export function saveLesson(r, l) {
  const mark = `<!-- ep:${r.ep.id} -->`;
  const block = `${mark}\n## ${l.head}\n- 好在：${l.good.join('；') || '暂无'}\n- 差在：${l.bad.join('；') || '暂无'}\n- 下次怎么改：${l.next.join('；')}\n`;
  upsertLessonBlock(mark, block);
  return l;
}
export function saveTrafficLesson(report, { filePath = LESSONS_PATH } = {}) {
  const mark = `<!-- traffic-daily:${report.day} -->`;
  const lines = [
    mark,
    `## 每日流量总结（${report.day} · Muse）`,
    report.headline ? `- 总评：${report.headline}` : '',
    ...(report.suggestions || []).map((s, i) => `- 下次怎么改（${i + 1}）${s.target ? `[${s.target}] ` : ''}${s.title ? `${s.title}：` : ''}${s.action}${s.reason ? `（依据：${s.reason}）` : ''}`),
  ].filter(Boolean);
  upsertLessonBlock(mark, lines.join('\n') + '\n', filePath);
  return lines.join('\n');
}
// 一期复盘：程序算的数字 + Muse 写的结论，并写进经验清单。一键复盘和定时复盘都走这里
// Muse 没答上来就照实写「没出结论」，不写经验、不换成程序拼的话
export async function reviewAndLearn(ep, ageDays, { ask, cfg = config } = {}) {
  const r = review(ep, ageDays); r.epRaw = ep;
  const nums = reviewText(r);
  if (cur0(r)) return { r, text: nums + '\n\n还没有播放数据，先不记经验', lesson: null, error: '' };
  try {
    const l = saveLesson(r, await lesson(r, { ask, cfg }));
    const conclusion = `${lessonText(l)}\n（已记进复盘经验清单）`;
    return { r, text: `${nums}\n\n${conclusion}`, conclusion, lesson: l, error: '' };
  } catch (e) {
    return { r, text: `${nums}\n\nMuse 这次没出结论：${e.message}`, lesson: null, error: e.message };
  }
}
const cur0 = (r) => !r.cur.views;
// 一键复盘：按现在离发布过了几天出（不到 1 天按第 1 天，进行中）
export const ageNow = (ep, now = Date.now()) => Math.max(1, Math.ceil((now - pubAt(ep)) / DAY));

// 周报：数字程序算，末尾一段点评由 Muse 写
export async function weeklyWithMuse(now = Date.now(), { ask, cfg = config } = {}) {
  const w = weekly(now);
  const aud = getAudienceAnalysisSummary(db, cfg);
  const audBlock = aud.audience?.accounts?.some(a => a.status !== 'not_collected') ? aud.text : '';
  const data = audBlock ? `${w.text}\n${audBlock}` : w.text;
  const prompt = `你来给我们的账号周报写点评（如数据中附带了各账号受众与粉丝画像，请一并点评受众标签准不准、选品或内容方向怎么调；未达门槛或未提供的数据不要编）。只能根据下面的数据，引用的数字必须是数据里原样出现的（可以四舍五入），不要自己另算；没有的数据就说没有，不要编。
只回 1 个 JSON 对象，不要别的话：{"comment":"这周怎么样，120 字内","next":["下周怎么做，1-3 条，每条 60 字内，能照着做"]}

【数据】
${data}`;
  try {
    const { out } = await askChecked({
      prompt, data, cfg, ...(ask ? { ask } : {}),
      parse: (raw) => { const o = jsonOf(raw), c = listOf(o.comment ?? [])[0]; if (!c) throw new Error('Muse 没写点评'); return { comment: c, next: listOf(o.next ?? []) }; },
      cited: (x) => [x.comment],
    });
    const conclusion = [`点评：${out.comment}`, ...(out.next.length ? [`下周怎么做：${out.next.join('；')}`] : [])].join('\n');
    return { ...w, text: `${w.text}\n\n${conclusion}`, conclusion, error: '' };
  } catch (e) {
    return { ...w, text: `${w.text}\n\nMuse 这次没出点评：${e.message}`, error: e.message };
  }
}

// 守护进程每天采完流量后调：到了第 1/3/7 天的期出复盘；周一出周报。逐条交给 send。
// 出了结论才记 k（做完）。没出结论的记 k:pending（开始过、还没做完），之后再补：守护进程每小时用 retryOnly 再问一次。
// 数字发出去过就记 k:nums，补的时候只发结论，又失败就不再发。复盘补到两天窗口结束，周报补到下周一换新的一期。
export async function runDue({ isDone, markDone, send, ask, cfg = config, now = Date.now(), retryOnly = false }) {
  const once = async (k, inTime, make) => {
    if (isDone(k) || !(isDone(`${k}:pending`) || (inTime && !retryOnly))) return;
    markDone(`${k}:pending`);   // 先记：等 Muse 时进程被重启，也能接着补
    const numsSent = isDone(`${k}:nums`), out = await make();
    if (!out.error) markDone(k);
    if (!numsSent) { if ((await send(out.text))?.ok !== false) markDone(`${k}:nums`); }
    else if (out.conclusion) await send(`${out.text.split('\n')[0]}（补结论）\n${out.conclusion}`);
    else if (out.error) console.error(`[Muse 复盘] ${k} 又没出结论：${out.error}`);
  };
  for (const ep of episodes()) {
    const t0 = pubAt(ep); if (!t0 || t0 > now) continue;
    if (!getTasks(ep.id).some(t => t.state === 'published')) continue;
    for (const age of [1, 3, 7]) {
      if (!(now >= t0 + age * DAY && now < t0 + (age + 2) * DAY)) continue;
      await once(`review:${ep.id}:${age}`, true, () => reviewAndLearn(ep, age, { ask, cfg }));
    }
  }
  const monday = new Date(now + 8 * 3600e3).getUTCDay() === 1;
  await once(`weekly:${weekly(now).key}`, monday, () => weeklyWithMuse(now, { ask, cfg }));
}
