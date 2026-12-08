// 复盘与每日流量总结统一问群里的 Muse：固定号位、和通知频道里的 Muse 共用一条对话、用 Muse 机器人身份发往通知频道。
// 数字由程序算好给它，它引用的数字要能在给它的数据里找到；忙就在桥里排队，不换号位、不换模型。
import fs from 'node:fs';
import path from 'node:path';
import { config } from './feishu.mjs';
import { museBridgeUrl, museBridgeKey } from './muse-bridge.mjs';
import { notifyDiscord, discordAlertConfig } from './discord.mjs';

// 来源：用户 12-01「可以 就二号位吧」；config.muse.reviewSlot 可改
const DEFAULT_SLOT = 2;
// 来源：沿用 ~/Applications/muse-acp/muse_acp.py 的 3600 秒：排在生视频后面可能等很久，这里只防挂死
const ASK_TIMEOUT_MS = 3600000;
const API_TIMEOUT_MS = 10000; // 来源：沿用 muse-bridge.mjs MUSE_BRIDGE_TIMEOUT_MS

export const reviewSlot = (cfg = config) => Number(cfg.muse?.reviewSlot ?? DEFAULT_SLOT);
const museProject = (cfg) => cfg.muse?.project || 'muse'; // 来源：主桥里 Muse 机器人的项目名
const reviewKey = (session) => `discord-muse-review-${String(session || 'none').split(':').pop()}`;

function reviewDiscordConfig(cfg = config) {
  const alertCfg = discordAlertConfig(cfg);
  if (!alertCfg?.discord) return alertCfg;
  return { ...alertCfg, discord: { ...alertCfg.discord, project: museProject(cfg) } };
}

async function bridge(apiPath, { body, cfg, timeout }) {
  const key = museBridgeKey();
  if (!key) throw new Error('没找到本机 MuseBridge 密钥（~/.config/bothouse/muse-local.env）');
  const r = await fetch(museBridgeUrl(cfg) + apiPath, {
    method: body ? 'POST' : 'GET',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(timeout),
  });
  if (!r.ok) throw new Error(`MuseBridge HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
  return r.json();
}

/** 频道里 Muse 现在那条对话的编号（主桥存的 agent_session_id，外壳拿它当 session_key）。没聊过返回空。 */
export function channelMuseSession(cfg = config) {
  const { dataDir, session } = reviewDiscordConfig(cfg)?.discord || {};
  if (!dataDir || !session) return '';
  const dir = path.join(dataDir, 'sessions');
  let names = [];
  try { names = fs.readdirSync(dir).filter(n => new RegExp(`^${museProject(cfg)}_[0-9a-f]+\\.json$`).test(n)); } catch { return ''; }
  for (const n of names) {
    const s = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8'));
    const sid = s.sessions?.[s.active_session?.[session]]?.agent_session_id;
    if (sid) return sid;
  }
  return '';
}

/** 问一次。频道里已有对话就接着那条；没有就用这个频道专用的编号，外壳在用户第一次 @muse 时接过来。 */
export async function askReviewMuse(prompt, cfg = config) {
  const slot = reviewSlot(cfg);
  const { threads = {} } = await bridge('/v1/threads', { cfg, timeout: API_TIMEOUT_MS });
  const onSlot = (k) => !!k && !!(threads[k]?.slots?.[String(slot)] || threads[k]?.slot === slot);
  const targetSession = reviewDiscordConfig(cfg)?.discord?.session;
  const live = channelMuseSession(cfg);
  const key = onSlot(live) ? live : reviewKey(targetSession);
  const fresh = !onSlot(key);
  const intro = fresh ? '[说明] 你是 Discord 群成员「Muse」，以后由你给账号做复盘。程序会把数据发到这条对话，群里的人之后也会在这里追问你。你不能改这台电脑上的文件、不能跑命令，做不到就明说。\n\n' : '';
  const j = await bridge('/v1/chat/completions', {
    cfg, timeout: ASK_TIMEOUT_MS,
    body: { model: 'muse-chat', slot, session_key: key, new_thread: fresh, messages: [{ role: 'user', content: intro + prompt }] },
  });
  if (j.slot !== slot) throw new Error(`回话的是 ${j.slot} 号位，不是 ${slot} 号位`);
  console.log(`[Muse 复盘] ${slot} 号位回复，对话 ${key}`);
  return j.choices?.[0]?.message?.content || '';
}

// ---------- 数字核对 ----------
const numRe = () => /\d+(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?/g;
function numbersOf(text) {
  const t = String(text), out = [];
  for (const m of t.matchAll(numRe())) {
    const raw = m[0].replace(/,/g, ''), unit = t.slice(m.index + m[0].length).match(/^\s*([万wWkK千])/)?.[1] || '';
    const scale = /[万wW]/.test(unit) ? 1e4 : unit ? 1e3 : 1;
    out.push({ shown: m[0] + unit, value: Number(raw) * scale, step: scale / 10 ** (raw.split('.')[1] || '').length });
  }
  return out;
}
/** 结论里引用、但数据里找不到的数字。允许四舍五入（8.1万 对 81022、16.6% 对 16.58%），不允许自己另算。 */
export function unknownNumbers(texts, data) {
  const have = numbersOf(data).map(n => n.value);
  const bad = numbersOf([].concat(texts).join('\n'))
    .filter(n => !have.some(h => Math.abs(h - n.value) <= n.step / 2 + 1e-9));   // 1e-9 来源：浮点误差
  return [...new Set(bad.map(n => n.shown))];
}

/**
 * 问 Muse 要结论：parse 取出结构，cited 给出要核对数字的字段。
 * 有数据里没有的数字就在同一条对话里指出来让它改一次，还不对就报错（不写经验、不硬发）。
 */
export async function askChecked({ prompt, data, parse, cited, ask = askReviewMuse, cfg = config }) {
  let raw = await ask(prompt, cfg), out = parse(raw);
  let bad = unknownNumbers(cited(out), data);
  if (bad.length) {
    raw = await ask(`你刚才的结论里这些数字不在我给的数据里：${bad.join('、')}。只能引用下面数据里原样出现的数字，不要自己另算。改好后按原来的 JSON 结构整份重发。\n\n${prompt}`, cfg);
    out = parse(raw);
    bad = unknownNumbers(cited(out), data);
    if (bad.length) throw new Error(`Muse 引用了数据里没有的数字：${bad.join('、')}`);
  }
  return { out, raw };
}

export function jsonOf(raw) {
  const s = String(raw || ''), a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a < 0 || b < a) throw new Error('Muse 没回 JSON：' + s.slice(0, 120));
  return JSON.parse(s.slice(a, b + 1));
}

/** 用 Muse 机器人的身份发到通知频道（优先 alertSession / discordAlerts，未配时回落到 config.discord.session）。 */
export const notifyAsMuse = (text, { cfg = config } = {}) =>
  notifyDiscord(text, { cfg: reviewDiscordConfig(cfg) });
