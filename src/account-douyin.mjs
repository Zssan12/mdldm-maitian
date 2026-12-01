import { randomInt } from 'node:crypto';
import { withTab, evaluate, click, sleep } from './driver.mjs';
import { fetchDouyinAudienceInTab } from './account-audience.mjs';

const NEXT = '[aria-label="下一页"],[title="下一页"],[aria-label="Next Page"],[title="Next Page"],[class*="page-next"]';
const PAGE_SIZE = 50; // 来源：沿用 account-bilibili.mjs 与实测 /janus/douyin/creator/pc/work_list 每页上限
const MAX_PAGES = 200; // 来源：沿用 account-bilibili.mjs 最大分页保护
const DAY_MS = 864e5; // 来源：一天毫秒数（24 * 3600 * 1000）
export const RETENTION_RECENT_DAYS = 7; // 来源：用户确认的风控折中策略，重点追踪近 7 天新发作品留存变化
export const RETENTION_FALLBACK_UNCOLLECTED_LIMIT = 3; // 来源：风控折中策略，无近 7 天新片时最多补采最新 3 条未采过的作品
export const RETENTION_MAX_ITEMS = 5; // 来源：风控折中策略，单次非批量场景留存读取严格上限 <= 5 条
const RETENTION_BATCH_MAX_PAGES = 3; // 来源：实测 /web/api/creator/item/list 每页 50 条，上限 3 页以控请求量
const RETENTION_DELAY_MIN_MS = 2500; // 来源：风控策略，留存接口请求间随机延迟下限 2.5 秒
const RETENTION_DELAY_MAX_MS = 5000; // 来源：风控策略，留存接口请求间随机延迟上限 5 秒

const randomRetentionDelayMs = () => randomInt(RETENTION_DELAY_MIN_MS, RETENTION_DELAY_MAX_MS + 1);

function parseRateField(raw) {
  if (raw == null || raw === '' || raw === '-' || raw === '--') return null;
  const n = typeof raw === 'number' ? raw : Number(String(raw).trim());
  return Number.isFinite(n) && n >= 0 && n <= 1 ? n : null;
}

function parseNonNegFloat(raw) {
  if (raw == null || raw === '' || raw === '-' || raw === '--') return null;
  const n = typeof raw === 'number' ? raw : Number(String(raw).trim());
  return Number.isFinite(n) && n >= 0 ? n : null;
}

export function parseDouyinRetentionMetrics(metrics, videoInfo = null) {
  if (!metrics || typeof metrics !== 'object' || Array.isArray(metrics)) return null;
  const bounceRate2s = parseRateField(metrics.bounce_rate_2s);
  const completionRate5s = parseRateField(metrics.completion_rate_5s);
  const completionRate = parseRateField(metrics.completion_rate);
  const avgViewSec = parseNonNegFloat(metrics.avg_view_second);
  const avgViewProportion = parseNonNegFloat(metrics.avg_view_proportion);
  const rawDurMs = parseNonNegFloat(videoInfo?.duration);
  const durationSec = rawDurMs != null && rawDurMs > 0 ? Math.round(rawDurMs) / 1000 : null;
  if ([bounceRate2s, completionRate5s, completionRate, avgViewSec, avgViewProportion].every(v => v == null)) {
    return null;
  }
  return { bounceRate2s, completionRate5s, completionRate, avgViewSec, durationSec, avgViewProportion };
}

/**
 * 严格按风控原则筛选需要补采留存指标的作品：
 * 1. 已过 7 天且已有留存记录的老片永不重采；
 * 2. 批量接口模式下返回全部符合条件的 ID（供首轮补齐及近期更新；无候选则 0 请求）；
 * 3. 单条/限量模式下，有 7 天新发则仅采新发（上限 5 条），无 7 天新发时最多补 3 条未采过的最新作品。
 */
export function selectRetentionTargets(rows, existingRetention = new Map(), nowMs = Date.now(), { batchMode = false } = {}) {
  const hasRecord = (id) => (existingRetention instanceof Map ? existingRetention.has(id) : Boolean(existingRetention?.[id]));
  const cutoff = nowMs - RETENTION_RECENT_DAYS * DAY_MS;
  const sorted = [...(rows || [])].sort((a, b) => {
    const ta = a?.publishedAt ? Date.parse(a.publishedAt) : 0;
    const tb = b?.publishedAt ? Date.parse(b.publishedAt) : 0;
    return (Number.isFinite(tb) ? tb : 0) - (Number.isFinite(ta) ? ta : 0);
  });

  const recent = [];
  const uncollectedOld = [];
  for (const r of sorted) {
    if (!r?.id) continue;
    const pubMs = r.publishedAt ? Date.parse(r.publishedAt) : NaN;
    const isRecent = Number.isFinite(pubMs) && pubMs >= cutoff;
    const existed = hasRecord(r.id);
    if (!isRecent && existed) continue; // 已过 7 天且已有记录的老片永不重采
    if (isRecent) recent.push(r);
    else uncollectedOld.push(r);
  }

  if (batchMode) return [...recent, ...uncollectedOld].map(r => r.id);
  if (recent.length) return recent.slice(0, RETENTION_MAX_ITEMS).map(r => r.id);
  return uncollectedOld.slice(0, Math.min(RETENTION_FALLBACK_UNCOLLECTED_LIMIT, RETENTION_MAX_ITEMS)).map(r => r.id);
}

function sameDouyinItemId(apiId, targetId) {
  if (apiId == null || targetId == null) return false;
  const a = String(apiId), b = String(targetId);
  if (a === b) return true;
  return /^\d+$/.test(a) && /^\d+$/.test(b) && Number(a) === Number(b);
}

export function parseDouyinWorkListItem(video, nowMs = Date.now()) {
  if (!video || !/^\d+$/.test(String(video.aweme_id))) return { error: '抖音作品数据格式已变化' };
  const id = String(video.aweme_id);
  const published = Number(video.publish_time || video.create_time);
  if (video.status?.in_reviewing || video.status?.is_delete || video.status?.is_private || (Number.isFinite(published) && published * 1000 > nowMs)) {
    return { skip: true, id };
  }
  const stat = video.statistics;
  if (!stat || typeof stat !== 'object') return { error: '抖音作品统计数据未读到' };
  const metric = key => stat[key] == null ? null : typeof stat[key] === 'number' || (typeof stat[key] === 'string' && /^\d+$/.test(stat[key])) ? Number(stat[key]) : NaN;
  const m = { views: metric('play_count'), likes: metric('digg_count'), comments: metric('comment_count'), favorites: metric('collect_count'), shares: metric('share_count') };
  if (Object.values(m).every(v => v == null) || Object.values(m).some(v => v != null && (!Number.isSafeInteger(v) || v < 0))) return { error: '抖音作品统计数据格式已变化' };
  const rawDurMs = parseNonNegFloat(video.duration ?? video.video?.duration);
  const durationSec = rawDurMs != null && rawDurMs > 0 ? Math.round(rawDurMs) / 1000 : null;
  return {
    id,
    row: {
      id,
      title: String(video.item_title || video.desc || id),
      url: 'https://www.douyin.com/video/' + id,
      publishedAt: Number.isFinite(published) && published > 0 ? new Date(published * 1000).toISOString() : null,
      ...m,
      ...(durationSec != null ? { durationSec } : {}),
      extra: {},
    },
  };
}

const readPage = `(() => {
  const cards = [...document.querySelectorAll('[class*=video-card-info]')], text = document.body.innerText || '';
  if (!cards.length) {
    if (/扫码登录|登录后查看|请先登录/.test(text)) return {error:'请先登录抖音'};
    if (/为保护账号安全|页面暂时无法打开/.test(text)) return {error:'抖音创作者后台安全页拦截（请确认国内直连并刷新重试）', securityPage:true};
    if (/暂无作品|暂无视频|还没有作品/.test(text)) return {videos:[], signature:'empty', finished:true};
    return null;
  }
  const videos = [], ids = [];
  for (const card of cards) {
    const key = Object.keys(card).find(k => k.startsWith('__reactFiber'));
    let fiber = card[key], video;
    for (let i=0; i<25 && fiber; i++, fiber=fiber.return) {
      if (!fiber.memoizedProps) continue;
      video = Object.values(fiber.memoizedProps).find(v => v && typeof v==='object' && v.aweme_id && v.desc!==undefined);
      if (video) break;
    }
    if (!video || !/^\\d+$/.test(String(video.aweme_id))) return {error:'抖音作品数据格式已变化'};
    const id = String(video.aweme_id), published = Number(video.publish_time || video.create_time);
    ids.push(id);
    if (video.status?.in_reviewing || published * 1000 > Date.now()) continue;
    const stat = video.statistics;
    if (!stat || typeof stat!=='object') return {error:'抖音作品统计数据未读到'};
    const metric = key => stat[key] == null ? null : typeof stat[key]==='number' || typeof stat[key]==='string' && /^\\d+$/.test(stat[key]) ? Number(stat[key]) : NaN;
    const m = {views:metric('play_count'),likes:metric('digg_count'),comments:metric('comment_count'),favorites:metric('collect_count'),shares:metric('share_count')};
    if (Object.values(m).every(v => v==null) || Object.values(m).some(v => v!=null && (!Number.isSafeInteger(v) || v<0))) return {error:'抖音作品统计数据格式已变化'};
    videos.push({id,title:String(video.item_title || video.desc || id),url:'https://www.douyin.com/video/'+id,publishedAt:Number.isFinite(published)&&published>0?new Date(published*1000).toISOString():null,...m,extra:{}});
  }
  const next = document.querySelector(${JSON.stringify(NEXT)});
  const disabled = !!next && (next.disabled || next.getAttribute('aria-disabled')==='true' || /disabled/.test(String(next.className)+' '+String(next.parentElement?.className || '')));
  const total = (text.match(/共\\s*(\\d+)\\s*(?:条|个)/) || [])[1];
  const uniqueIds = [...new Set(ids)];
  if (!next && !(total!=null && Number(total)<=uniqueIds.length)) {
    const controls = [...document.querySelectorAll('[class*="pagination"],[class*="page-item"]')].map(e => String(e.className)).join(',').slice(0,120);
    return {error:'抖音分页控件未识别（作品卡片 '+cards.length+' 张；控件 '+(controls || '无')+'）'};
  }
  return {videos,signature:uniqueIds.join(','),finished:disabled || !next};
})()`;

async function collectDouyinViaApi(tab) {
  const videos = new Map(), seenCursors = new Set(['0']);
  let cursor = '0';
  for (let page = 0; page < MAX_PAGES; page++) {
    const res = await evaluate(tab, `(async()=>{try{
      const r=await fetch('/janus/douyin/creator/pc/work_list?status=0&count=${PAGE_SIZE}&max_cursor='+encodeURIComponent(${JSON.stringify(cursor)})+'&scene=star_atlas&device_platform=android&aid=1128',{credentials:'include',signal:AbortSignal.timeout(15000)});
      if(!r.ok)return {error:'HTTP '+r.status,status:r.status};
      return {body:await r.json(),href:location.href};
    }catch(e){return {error:e.message||'请求失败'}}})()`, 20000);
    if (!res || res.error || !res.body || typeof res.body !== 'object') {
      return { unavailable: true, reason: res?.error || '接口未返回 JSON' };
    }
    const body = res.body;
    if (body.status_code === 8 || body.status_code === 401 || /\/login/i.test(res.href || '')) throw new Error('请先登录抖音');
    if (body.status_code !== 0 || !Array.isArray(body.aweme_list)) {
      return { unavailable: true, reason: `status_code=${body.status_code}` };
    }
    for (const item of body.aweme_list) {
      const parsed = parseDouyinWorkListItem(item);
      if (parsed.error) return { unavailable: true, reason: parsed.error };
      if (!parsed.skip) videos.set(parsed.id, parsed.row);
    }
    if (!body.has_more) return { ok: true, rows: [...videos.values()] };
    const nextCursor = body.max_cursor == null ? '' : String(body.max_cursor);
    if (!nextCursor || seenCursors.has(nextCursor)) throw new Error('抖音分页游标异常，未保存不完整采集');
    seenCursors.add(nextCursor);
    cursor = nextCursor;
    await sleep(600);
  }
  throw new Error(`抖音作品超过 ${MAX_PAGES} 页，未保存不完整采集`);
}

export async function collectDouyinRetentionViaBatchApi(tab, rows, {
  existingRetention = new Map(),
  nowMs = Date.now(),
  sleepFn = sleep,
  delayFn = randomRetentionDelayMs,
  evalFn = evaluate,
} = {}) {
  const targetIds = selectRetentionTargets(rows, existingRetention, nowMs, { batchMode: true });
  if (!targetIds.length) return { skipped: true, reason: 'no_candidates', matched: 0, circuitBroken: false };

  const remaining = new Set(targetIds);
  const rowById = new Map(rows.map(r => [r.id, r]));
  const seenCursors = new Set(['initial']);
  let cursor = null;
  let matched = 0;

  for (let page = 0; page < RETENTION_BATCH_MAX_PAGES; page++) {
    await sleepFn(delayFn());
    const qs = new URLSearchParams({
      count: String(PAGE_SIZE),
      order_by: '1',
      fields: 'metrics,review,visibility',
      need_cooperation: 'true',
      need_long_article: 'true',
    });
    if (cursor != null) qs.set('max_cursor', String(cursor));
    const url = `/web/api/creator/item/list?${qs.toString()}`;
    const res = await evalFn(tab, `(async()=>{try{
      const r=await fetch(${JSON.stringify(url)},{credentials:'include',signal:AbortSignal.timeout(15000)});
      if(!r.ok)return {error:'HTTP '+r.status,status:r.status,href:location.href};
      const raw=await r.text();
      if(/为保护账号安全|页面暂时无法打开|扫码登录|请先登录/.test(raw))return {error:'security_or_login',href:location.href};
      const fixed=raw.replace(/"id"\\s*:\\s*(\\d{15,})/g,'"id":"$1"');
      return {body:JSON.parse(fixed),href:location.href};
    }catch(e){return {error:e.message||'请求失败'}}})()`, 20000);

    // 风控优先：任何网络/HTTP/安全页/登录/格式异常立刻熔断跳过留存，绝不重试，也不阻断基础播放采集
    if (!res || res.error || !res.body || typeof res.body !== 'object' || /\/login/i.test(res.href || '')) {
      return { skipped: true, reason: res?.error || 'invalid_response', matched, circuitBroken: true };
    }
    const body = res.body;
    if (body.status_code !== 0 || !Array.isArray(body.items)) {
      return { skipped: true, reason: `status_code=${body.status_code}`, matched, circuitBroken: true };
    }

    const collectedAt = new Date(nowMs).toISOString();
    for (const item of body.items) {
      if (!item || item.id == null) continue;
      let targetId = rowById.has(String(item.id)) ? String(item.id) : null;
      if (!targetId) {
        for (const cand of remaining) {
          if (sameDouyinItemId(item.id, cand)) { targetId = cand; break; }
        }
      }
      if (!targetId || !remaining.has(targetId)) continue;
      remaining.delete(targetId);
      const parsed = parseDouyinRetentionMetrics(item.metrics, item.video_info);
      if (parsed) {
        const row = rowById.get(targetId);
        Object.assign(row, {
          bounceRate2s: parsed.bounceRate2s,
          completionRate5s: parsed.completionRate5s,
          completionRate: parsed.completionRate,
          avgViewSec: parsed.avgViewSec,
          ...(parsed.durationSec != null ? { durationSec: parsed.durationSec } : {}),
          ...(parsed.avgViewProportion != null ? { avgViewProportion: parsed.avgViewProportion } : {}),
          retentionCollectedAt: collectedAt,
        });
        matched++;
      }
    }

    if (!remaining.size || !body.has_more) break;
    const nextCursor = body.max_cursor == null ? '' : String(body.max_cursor);
    if (!nextCursor || seenCursors.has(nextCursor)) break;
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  return { skipped: false, matched, circuitBroken: false };
}

export async function collectDouyinVideos({ existingRetention = new Map(), nowMs = Date.now(), onAudience = null } = {}) {
  return withTab('https://creator.douyin.com/creator-micro/content/manage', async tab => {
    const captureAudience = async () => {
      if (typeof onAudience !== 'function') return;
      try {
        const snap = await fetchDouyinAudienceInTab(tab);
        if (snap) await onAudience(snap);
      } catch {}
    };
    const apiResult = await collectDouyinViaApi(tab);
    if (apiResult.ok) {
      await collectDouyinRetentionViaBatchApi(tab, apiResult.rows, { existingRetention, nowMs }).catch(() => {});
      await captureAudience();
      return apiResult.rows;
    }

    const videos = new Map(), seen = new Set();
    let previous = '';
    // shortcut: cap at 500 pages, raise this only when a verified account needs more.
    for (let page = 0; page < 500; page++) {
      let data;
      for (let attempt = 0; attempt < 30; attempt++) {
        data = await evaluate(tab, readPage);
        if (data?.error) throw new Error(data.error);
        if (data && data.signature !== previous) break;
        await sleep(1000);
      }
      if (!data || data.signature === previous) throw new Error(previous ? '抖音翻页后作品列表未变化' : '抖音作品列表未就绪');
      if (seen.has(data.signature)) throw new Error('抖音分页重复，未保存不完整采集');
      seen.add(data.signature);
      for (const video of data.videos) videos.set(video.id, video);
      if (data.finished) {
        const rows = [...videos.values()];
        await collectDouyinRetentionViaBatchApi(tab, rows, { existingRetention, nowMs }).catch(() => {});
        await captureAudience();
        return rows;
      }
      previous = data.signature;
      await click(tab, `document.querySelector(${JSON.stringify(NEXT)})`);
      await sleep(1000);
    }
    throw new Error('抖音作品超过 500 页，未保存不完整采集');
  }, { wait: 3500, interactive: true });
}
