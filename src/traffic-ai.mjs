// Muse 每日一次流量总结：基于全量统计和头尾作品，通过本机 MuseBridge 生成诊断与 3 条可执行建议，存库并写入经验清单
import fs from 'node:fs';
import { config } from './feishu.mjs';
import { askReviewMuse, askChecked } from './muse-review.mjs';
import { computeTrafficAnalytics, formatAnalyticsForAi } from './traffic-analytics.mjs';
import { LESSONS_PATH, saveTrafficLesson } from './review.mjs';
import { localDayOf, markTrafficAi, trafficAiState } from './traffic-schedule.mjs';

const readMeta = (db, k) => (db.prepare('SELECT value FROM meta WHERE key=?').get(k) || {}).value;
const writeMeta = (db, k, v) => db.prepare('INSERT INTO meta (key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, String(v));

// 来源：沿用 breakdown.mjs LESSONS_MAX，读取近期复盘经验约 3000 字避免重复建议
const LESSONS_MAX = 3000;
// 来源：用户 03:56 方案与交接要求固定输出 3 条可执行建议
const SUGGESTION_COUNT = 3;

export function initTrafficAi(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS traffic_ai_reports (
    day TEXT PRIMARY KEY,
    generated_at TEXT,
    model TEXT,
    headline TEXT,
    diagnosis TEXT,
    suggestions_json TEXT,
    watchouts_json TEXT,
    raw TEXT,
    error TEXT
  );`);
}

export function bjDay(now = Date.now()) {
  return new Date(now + 8 * 3600e3).toISOString().slice(0, 10);
}

export function buildTrafficAiPrompt(analytics, { lessonsText = '' } = {}) {
  const context = formatAnalyticsForAi(analytics, { lessonsText });
  return `你是z家多账号矩阵的短视频数据分析顾问。请根据下面最新采集到的真实账号作品、留存与受众粉丝画像数据，给出深刻、不套话、可直接执行的每日复盘总结。
注意：
1. 只依据下方提供的真实数据下结论，引用的数字必须是数据里原样出现的（可以四舍五入），不要自己另算或改写年龄/时段区间边界；粉丝历史不足7天的账号或留存、受众画像标注「暂无/未知/未达门槛/平台未提供/样本偏少仅参考」的账号必须实事求是说明，不要编造趋势、指标或画像比例。
2. 重点回答五件事：什么选题和表达方式目前最吃香、各账号现在卡在播放曝光还是互动转化（赞评藏转）、结合作品留存指标诊断是「开头钩子（2秒跳出率）」还是「中段节奏（5秒完播/完播率/平均播放时长）」卡点、结合已解锁的受众与粉丝画像（性别比例、主力年龄段、地域/活跃时段、兴趣关键词）判断受众标签准不准及选品/内容方向怎么调、下一条具体怎么改（选题/标题/前2秒钩子/中段节奏/发布时段/分发账号）。
3. 必须严格返回 1 个合法 JSON 对象（不要加多余开场白或解释），结构如下：
{
  "headline": "一句话总评（45字内，点出最强增长点与最急需改的卡点）",
  "diagnosis": "200-350字的分账号/分组综合诊断，明确对比各号表现与头尾作品差异",
  "suggestions": [
    {
      "title": "建议1简短标题（15字内）",
      "target": "针对账号或分组（如：抖音·小商品带货 / 小羽毛组）",
      "action": "具体下条怎么拍、怎么改标题/钩子/发布策略（60字内，可照做）",
      "reason": "对应的数据依据（35字内）"
    }
  ],
  "watchouts": ["需要盯紧的数据缺口或掉量异常（1-3条简短句）"]
}
其中 suggestions 数组必须恰好包含 ${SUGGESTION_COUNT} 条建议。

【今日流量与粉丝实测数据】
${context}`;
}

function cleanSuggestion(item, idx) {
  if (typeof item === 'string') {
    return { title: `建议 ${idx + 1}`, target: '全矩阵', action: item.trim(), reason: '' };
  }
  return {
    title: String(item?.title || `建议 ${idx + 1}`).trim(),
    target: String(item?.target || '全矩阵').trim(),
    action: String(item?.action || '').trim(),
    reason: String(item?.reason || '').trim(),
  };
}

/** 解析 Muse 返回的 JSON 或 Markdown 总结，保证产出结构化的 3 条建议。 */
export function parseTrafficAiResponse(raw) {
  const text = String(raw || '').trim();
  if (!text) throw new Error('Muse 返回内容为空');

  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first >= 0 && last > first) {
    try {
      const obj = JSON.parse(text.slice(first, last + 1));
      const suggestions = (Array.isArray(obj.suggestions) ? obj.suggestions : [])
        .map(cleanSuggestion)
        .filter(s => s.action || s.title)
        .slice(0, SUGGESTION_COUNT);
      if (obj.headline && suggestions.length) {
        return {
          headline: String(obj.headline).trim(),
          diagnosis: String(obj.diagnosis || '').trim(),
          suggestions,
          watchouts: Array.isArray(obj.watchouts) ? obj.watchouts.map(x => String(x || '').trim()).filter(Boolean) : [],
        };
      }
    } catch {
      // JSON 解析失败时回退到 Markdown 列表提取
    }
  }

  const bullets = text
    .split('\n')
    .map(l => l.trim())
    .filter(l => /^(\d+[.)、]|[-*])\s+/.test(l))
    .map(l => l.replace(/^(\d+[.)、]|[-*])\s+/, '').trim())
    .filter(Boolean);
  if (!bullets.length) throw new Error('Muse 回复未能解析出可执行建议：' + text.slice(0, 140));
  const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
  return {
    headline: lines[0].replace(/^#+\s*/, '').slice(0, 80),
    diagnosis: lines.slice(0, 3).join(' ').slice(0, 400),
    suggestions: bullets.slice(0, SUGGESTION_COUNT).map((b, i) => cleanSuggestion(b, i)),
    watchouts: [],
  };
}

export function hasTrafficAiForDay(db, day = bjDay()) {
  initTrafficAi(db);
  const row = db.prepare('SELECT suggestions_json, error FROM traffic_ai_reports WHERE day=?').get(day);
  if (!row || row.error || !row.suggestions_json) return false;
  try {
    const arr = JSON.parse(row.suggestions_json);
    return Array.isArray(arr) && arr.length > 0;
  } catch {
    return false;
  }
}

export function getTrafficAiView(db) {
  initTrafficAi(db);
  const rows = db.prepare('SELECT * FROM traffic_ai_reports WHERE suggestions_json IS NOT NULL AND suggestions_json<>\'[]\' ORDER BY day DESC LIMIT 7').all();
  const latest = rows[0] || null;
  const parseArr = (s) => { try { const x = JSON.parse(s || '[]'); return Array.isArray(x) ? x : []; } catch { return []; } };
  const lastError = readMeta(db, 'trafficAi:lastError') || '';
  const lastErrorAt = readMeta(db, 'trafficAi:lastErrorAt') || '';
  return {
    latest: latest ? {
      day: latest.day,
      generatedAt: latest.generated_at,
      model: latest.model,
      headline: latest.headline || '',
      diagnosis: latest.diagnosis || '',
      suggestions: parseArr(latest.suggestions_json),
      watchouts: parseArr(latest.watchouts_json),
    } : null,
    history: rows.map(r => ({
      day: r.day,
      generatedAt: r.generated_at,
      headline: r.headline || '',
      suggestions: parseArr(r.suggestions_json),
    })),
    lastError,
    lastErrorAt,
  };
}

/** 每日总结发到频道里的文字。 */
export function trafficAiText(res) {
  if (!res.ok) return `📊 每日流量总结（${res.day}）\nMuse 这次没出结论：${res.error}`;
  const r = res.report;
  return [`📊 每日流量总结（${r.day}）`, r.headline, '', r.diagnosis, '', ...r.suggestions.map((s, i) => `${i + 1}. [${s.target}] ${s.title}：${s.action}${s.reason ? `（依据：${s.reason}）` : ''}`),
    ...(r.watchouts.length ? ['', `盯紧：${r.watchouts.join('；')}`] : [])].filter((x, i, a) => x || a[i - 1]).join('\n');
}

/**
 * 定时的每日总结：问 Muse、发到频道、记进当天排期。守护进程在采完数据后调一次；
 * 没出结论当天每小时带 retryOnly 再来，只有当天问过但没出的才会真的再问。失败只在第一次说，之后出了才发总结。
 */
export async function scheduledTrafficAi({ send, retryOnly = false, now = Date.now(), run = runDailyTrafficAi, ...opt }) {
  const day = localDayOf(now), was = trafficAiState(day);
  if (retryOnly && was !== false && was !== 'pending') return null;
  if (was !== false) markTrafficAi(day, 'pending');   // 先记：等 Muse 时进程被重启，也能接着补
  let res;
  try { res = await run({ ...opt, now }); } catch (e) { res = { ok: false, day: bjDay(now), error: e.message }; }
  markTrafficAi(day, !!res.ok);
  if (!res.ok) console.error('每日 Muse 流量总结失败：' + res.error);
  if (!res.skipped && (res.ok || was !== false)) await send(trafficAiText(res));
  return res;
}

/**
 * 执行一次 Muse 流量总结并存库 + 写入复盘经验清单。
 * 默认每天只生成一次，手动触发传 { force: true }。
 */
export async function runDailyTrafficAi({
  db,
  cfg = config,
  force = false,
  now = Date.now(),
  ask = askReviewMuse,
  lessonsPath = LESSONS_PATH,
} = {}) {
  initTrafficAi(db);
  const day = bjDay(now);
  if (!force && hasTrafficAiForDay(db, day)) {
    return { ok: true, skipped: true, day, report: getTrafficAiView(db).latest };
  }

  const analytics = computeTrafficAnalytics(db, cfg, { now });
  if (!analytics.summary.videoCount && !analytics.summary.followersTotal) {
    return { ok: false, skipped: true, day, error: '暂无账号作品或粉丝数据可分析' };
  }

  let lessonsText = '';
  try {
    lessonsText = fs.readFileSync(lessonsPath, 'utf8').slice(0, LESSONS_MAX);
  } catch {}

  const prompt = buildTrafficAiPrompt(analytics, { lessonsText });
  const at = new Date(now).toISOString();
  try {
    const { out: parsed, raw } = await askChecked({
      prompt, data: formatAnalyticsForAi(analytics), parse: parseTrafficAiResponse, ask, cfg,
      cited: (p) => [p.headline, p.diagnosis, ...p.suggestions.map(x => x.reason), ...p.watchouts],
    });
    db.prepare(`INSERT INTO traffic_ai_reports (day, generated_at, model, headline, diagnosis, suggestions_json, watchouts_json, raw, error)
      VALUES (?,?,?,?,?,?,?,?,?)
      ON CONFLICT(day) DO UPDATE SET generated_at=excluded.generated_at, model=excluded.model, headline=excluded.headline,
      diagnosis=excluded.diagnosis, suggestions_json=excluded.suggestions_json, watchouts_json=excluded.watchouts_json, raw=excluded.raw, error=''`)
      .run(
        day,
        at,
        'muse-chat',
        parsed.headline,
        parsed.diagnosis,
        JSON.stringify(parsed.suggestions),
        JSON.stringify(parsed.watchouts),
        raw,
        '',
      );
    writeMeta(db, 'trafficAi:lastError', '');
    writeMeta(db, 'trafficAi:lastErrorAt', '');
    saveTrafficLesson({ day, ...parsed }, { filePath: lessonsPath });
    return { ok: true, skipped: false, day, report: getTrafficAiView(db).latest };
  } catch (e) {
    const msg = String(e?.message || e || 'Muse 分析失败').slice(0, 300);
    writeMeta(db, 'trafficAi:lastError', msg);
    writeMeta(db, 'trafficAi:lastErrorAt', at);
    return { ok: false, skipped: false, day, error: msg };
  }
}
