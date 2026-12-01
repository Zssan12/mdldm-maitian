// 纯代码流量统计分析层（0 token）：基于 account_videos、account_traffic_daily、followers 与矩阵分组实时计算涨粉、爆款/垫底与掉量异常
import { accountTargets } from './account-targets.mjs';
import { groupsOf } from './groups.mjs';
import { targetDisplayName } from './douyin-accounts.mjs';
import { getAccountAudienceView, formatAudienceForAi } from './account-audience.mjs';

// 来源：沿用 hub.mjs / review.mjs 一天的毫秒数定义
const DAY_MS = 864e5;
// 来源：刚发不满 24 小时的作品尚在冷启动爬坡期，不混入垫底作品或掉量基线误判（沿用 traffic-alerts.mjs ageDays >= 1 口径）
const MATURE_HOURS = 24;
// 来源：至少 3 条成熟作品才能稳定算中位数（少于 3 条中位数退化为极值）
const MIN_MEDIAN_VIDEOS = 3;
// 来源：沿用 traffic-alerts.mjs 默认低迷阈值 0.3（低于本号中位数 30% 视为异常偏低）
const LOW_VIDEO_RATIO = 0.3;
// 来源：近期新发作品均值较早期中位数腰斩（低于 50%）视为明显掉量预警
const RECENT_DROP_RATIO = 0.5;
// 来源：对比最近 3 条成熟作品与早期作品，兼顾时效与抗单条偶然波动
const RECENT_SAMPLE_COUNT = 3;
// 来源：至少具备 4 条成熟作品才拆成「近期 vs 早期」对比，避免 1-2 条自己比自己
const MIN_TREND_VIDEOS = 4;
// 来源：爆款判定至少达到本号中位数的 1.5 倍（或高播放高互动），方便跨量级账号横向识别亮点
const HIT_MEDIAN_RATIO = 1.5;
// 来源：排除 1-10 次极小样本导致的 100% 虚高互动率，沿用 board.html ref.views > 50 口径
const MIN_RATE_VIEWS = 50;
// 来源：沿用 detectDrops 既有最小中位数基线，避免低播放账号误报掉量
const MIN_DROP_MEDIAN_VIEWS = 20;
// 来源：沿用 account-traffic.mjs 每日历史 30 天窗口
const HISTORY_DAYS = 30;
// 来源：页面和 AI 提示词展示头尾各 8 条代表样本，信息够全且页面紧凑
const TOP_BOTTOM_LIMIT = 8;
// 来源：沿用 2026-11-25 借光账号实测复盘，2 秒跳出率 >=40% 表明前 2 秒钩子流失偏高
const HIGH_BOUNCE_2S_RATIO = 0.4;
// 来源：沿用 2026-11-25 借光账号实测复盘对照线，完播率 >=12% 属于有效完播表现
const GOOD_COMPLETION_RATIO = 0.12;
// 来源：沿用 2026-11-25 借光账号实测复盘均值（7.3%），低于 8% 表明中段节奏留人不足
const WEAK_COMPLETION_RATIO = 0.08;
// 来源：传给 Muse 的近期含留存作品诊断上限 15 条，兼顾覆盖面与上下文聚焦
const RETENTION_AI_LIMIT = 15;

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const interOf = (v) => (v.likes || 0) + (v.comments || 0) + (v.favorites || 0) + (v.shares || 0);
const hasRetentionData = (v) => [v?.bounceRate2s, v?.completionRate5s, v?.completionRate, v?.avgViewSec].some(x => num(x) != null);

function weightedAvg(items, getVal) {
  const valid = items.filter(x => num(getVal(x)) != null);
  if (!valid.length) return null;
  const withViews = valid.filter(x => num(x.views) > 0);
  if (withViews.length) {
    let wSum = 0, vSum = 0;
    for (const x of withViews) {
      wSum += x.views;
      vSum += getVal(x) * x.views;
    }
    if (wSum > 0) return vSum / wSum;
  }
  return valid.reduce((s, x) => s + getVal(x), 0) / valid.length;
}

export function diagnoseRetention(v) {
  const b2 = num(v?.bounceRate2s);
  const comp = num(v?.completionRate);
  if (b2 == null && comp == null) return null;
  if (b2 != null && b2 >= HIGH_BOUNCE_2S_RATIO) {
    if (comp != null && comp >= GOOD_COMPLETION_RATIO) return { code: 'weak_hook_strong_mid', label: '开头流失·中段能打' };
    return { code: 'both_weak', label: '开头与中段双弱' };
  }
  if (b2 != null) {
    if (comp != null && comp < WEAK_COMPLETION_RATIO) return { code: 'strong_hook_mid_drop', label: '开头留人·中段流失' };
    if (comp != null) return { code: 'healthy', label: '钩子与节奏稳健' };
    return { code: 'hook_ok', label: '前2秒钩子稳' };
  }
  if (comp >= GOOD_COMPLETION_RATIO) return { code: 'mid_strong', label: '完播表现佳' };
  if (comp < WEAK_COMPLETION_RATIO) return { code: 'mid_weak', label: '完播偏低' };
  return { code: 'mid_ok', label: '完播中等' };
}

function median(xs) {
  if (!xs.length) return null;
  const a = [...xs].sort((x, y) => x - y);
  const mid = Math.floor(a.length / 2);
  return a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
}

function dayDiff(fromDay, toDay) {
  const a = Date.parse(`${fromDay}T12:00:00Z`);
  const b = Date.parse(`${toDay}T12:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.round((b - a) / DAY_MS);
}

function addDays(day, delta) {
  const t = Date.parse(`${day}T12:00:00Z`);
  return Number.isFinite(t) ? new Date(t + delta * DAY_MS).toISOString().slice(0, 10) : day;
}

function followerStatsFor(rows) {
  if (!rows.length) {
    return {
      total: null, latestDay: '', earliestDay: '', daysCount: 0,
      gain1d: null, gain1dSpan: 0, gain7d: null, gain7dSpan: 0,
    };
  }
  const sorted = [...rows].filter(r => num(r.total) != null).sort((a, b) => a.day.localeCompare(b.day));
  if (!sorted.length) {
    return {
      total: null, latestDay: '', earliestDay: '', daysCount: 0,
      gain1d: null, gain1dSpan: 0, gain7d: null, gain7dSpan: 0,
    };
  }
  const latest = sorted[sorted.length - 1];
  const prev = sorted.length >= 2 ? sorted[sorted.length - 2] : null;
  const target7d = addDays(latest.day, -7);
  const base7d = [...sorted].reverse().find(r => r.day <= target7d) || (sorted[0] !== latest ? sorted[0] : null);
  return {
    total: latest.total,
    latestDay: latest.day,
    earliestDay: sorted[0].day,
    daysCount: sorted.length,
    gain1d: prev ? latest.total - prev.total : null,
    gain1dSpan: prev ? (dayDiff(prev.day, latest.day) || 1) : 0,
    gain7d: base7d ? latest.total - base7d.total : null,
    gain7dSpan: base7d ? (dayDiff(base7d.day, latest.day) || 1) : 0,
  };
}

function buildGroupLookup(cfg) {
  const map = new Map();
  let groups = [];
  try { groups = groupsOf(cfg).filter(g => g.enabled && !g.removed); } catch { groups = []; }
  for (const g of groups) {
    for (const tid of g.targetIds || []) {
      map.set(tid, { id: g.id, name: g.name, topic: g.topic || '' });
    }
  }
  return { groups, byTarget: map };
}

function computeAccountRow(target, { videos, followerRows, dailyRows, stateRow, groupInfo, now }) {
  const fStats = followerStatsFor(followerRows);
  const withViews = videos.filter(v => num(v.views) != null);
  const viewsList = withViews.map(v => v.views);
  const viewsTotal = withViews.length ? viewsList.reduce((s, n) => s + n, 0) : (videos.length ? 0 : null);
  const likesTotal = videos.some(v => num(v.likes) != null) ? videos.reduce((s, v) => s + (v.likes || 0), 0) : null;
  const commentsTotal = videos.some(v => num(v.comments) != null) ? videos.reduce((s, v) => s + (v.comments || 0), 0) : null;
  const favoritesTotal = videos.some(v => num(v.favorites) != null) ? videos.reduce((s, v) => s + (v.favorites || 0), 0) : null;
  const sharesTotal = videos.some(v => num(v.shares) != null) ? videos.reduce((s, v) => s + (v.shares || 0), 0) : null;
  const interactionsTotal = videos.reduce((s, v) => s + interOf(v), 0);
  const avgViews = withViews.length ? viewsTotal / withViews.length : null;
  const medianViews = median(viewsList);
  const engagementRate = viewsTotal > 0 ? interactionsTotal / viewsTotal : null;
  const favoriteRate = viewsTotal > 0 && favoritesTotal != null ? favoritesTotal / viewsTotal : null;

  // 近期趋势：取已过冷启动期的成熟作品按发布时间倒序比较
  const mature = withViews
    .map(v => ({ ...v, pubMs: v.publishedAt ? Date.parse(v.publishedAt) : NaN }))
    .filter(v => !Number.isFinite(v.pubMs) || (now - v.pubMs) >= MATURE_HOURS * 3600e3)
    .sort((a, b) => (Number.isFinite(b.pubMs) ? b.pubMs : 0) - (Number.isFinite(a.pubMs) ? a.pubMs : 0));
  const matureMedian = mature.length >= MIN_MEDIAN_VIDEOS ? median(mature.map(v => v.views)) : medianViews;

  let recentAvgViews = null;
  let earlierMedianViews = null;
  let trendRatio = null;
  if (mature.length >= MIN_TREND_VIDEOS) {
    const k = Math.min(RECENT_SAMPLE_COUNT, Math.floor(mature.length / 2));
    const recentSlice = mature.slice(0, k);
    const earlierSlice = mature.slice(k);
    recentAvgViews = recentSlice.reduce((s, v) => s + v.views, 0) / recentSlice.length;
    earlierMedianViews = median(earlierSlice.map(v => v.views));
    if (earlierMedianViews > 0) trendRatio = recentAvgViews / earlierMedianViews;
  }

  const dailySorted = [...dailyRows].filter(d => num(d.views) != null).sort((a, b) => a.day.localeCompare(b.day));
  const lastDaily = dailySorted[dailySorted.length - 1] || null;
  const prevDaily = dailySorted.length >= 2 ? dailySorted[dailySorted.length - 2] : null;
  const viewsDelta1d = lastDaily && prevDaily ? lastDaily.views - prevDaily.views : null;
  const videosDelta1d = lastDaily && prevDaily && num(lastDaily.videos) != null && num(prevDaily.videos) != null
    ? lastDaily.videos - prevDaily.videos
    : null;

  const retentionVideos = videos.filter(hasRetentionData);
  const avgBounceRate2s = weightedAvg(retentionVideos, v => v.bounceRate2s);
  const avgCompletionRate5s = weightedAvg(retentionVideos, v => v.completionRate5s);
  const avgCompletionRate = weightedAvg(retentionVideos, v => v.completionRate);
  const avgViewSec = weightedAvg(retentionVideos, v => v.avgViewSec);
  const avgViewProportion = weightedAvg(retentionVideos, v => v.avgViewProportion);
  const retentionCollectedAt = retentionVideos.map(v => v.retentionCollectedAt).filter(Boolean).sort().at(-1) || null;
  const retentionDiagnosis = diagnoseRetention({ bounceRate2s: avgBounceRate2s, completionRate: avgCompletionRate });

  return {
    id: target.id,
    platform: target.platform,
    name: target.name,
    groupId: groupInfo?.id || '',
    groupName: groupInfo?.name || '',
    groupTopic: groupInfo?.topic || '',
    followers: fStats.total,
    followersDay: fStats.latestDay,
    followersDays: fStats.daysCount,
    gain1d: fStats.gain1d,
    gain1dSpan: fStats.gain1dSpan,
    gain7d: fStats.gain7d,
    gain7dSpan: fStats.gain7dSpan,
    videoCount: videos.length,
    viewsTotal,
    likesTotal,
    commentsTotal,
    favoritesTotal,
    sharesTotal,
    interactionsTotal,
    avgViews,
    medianViews,
    matureMedianViews: matureMedian,
    engagementRate,
    favoriteRate,
    recentAvgViews,
    earlierMedianViews,
    trendRatio,
    viewsDelta1d,
    videosDelta1d,
    retentionCount: retentionVideos.length,
    avgBounceRate2s,
    avgCompletionRate5s,
    avgCompletionRate,
    avgViewSec,
    avgViewProportion,
    retentionCollectedAt,
    retentionDiagnosis,
    syncedAt: stateRow?.syncedAt || null,
    syncError: stateRow?.error || '',
  };
}

function enrichVideo(v, accountMap, now) {
  const acc = accountMap.get(v.platform);
  const views = num(v.views) ?? 0;
  const interactions = interOf(v);
  const engagementRate = views > 0 ? interactions / views : 0;
  const favoriteRate = views > 0 && num(v.favorites) != null ? v.favorites / views : 0;
  const baseMedian = acc?.matureMedianViews ?? acc?.medianViews ?? null;
  const medianRatio = baseMedian && baseMedian > 0 ? views / baseMedian : null;
  const pubMs = v.publishedAt ? Date.parse(v.publishedAt) : NaN;
  const ageHours = Number.isFinite(pubMs) ? (now - pubMs) / 3600e3 : null;
  const isMature = ageHours == null || ageHours >= MATURE_HOURS;
  const isDrop = Boolean(isMature && baseMedian != null && baseMedian >= MIN_DROP_MEDIAN_VIEWS && views < baseMedian * LOW_VIDEO_RATIO);
  return {
    ...v,
    accountName: acc?.name || v.platform,
    groupName: acc?.groupName || '',
    interactions,
    engagementRate,
    favoriteRate,
    accountMedian: baseMedian,
    medianRatio,
    ageHours,
    isMature,
    isDrop,
    retentionDiagnosis: diagnoseRetention(v),
  };
}

function detectDrops(accounts, enrichedVideos, dailyByPlatform) {
  const drops = [];
  for (const acc of accounts) {
    if (acc.syncError || !acc.syncedAt) {
      drops.push({
        type: 'collect_error',
        severity: acc.syncError ? 'bad' : 'warn',
        targetId: acc.id,
        accountName: acc.name,
        title: acc.syncError ? `${acc.name} 采集异常` : `${acc.name} 尚未采集`,
        detail: acc.syncError || '暂无账号作品采集记录',
      });
    }
    if (acc.trendRatio != null && acc.earlierMedianViews >= 20 && acc.trendRatio < RECENT_DROP_RATIO) {
      drops.push({
        type: 'recent_drop',
        severity: 'warn',
        targetId: acc.id,
        accountName: acc.name,
        title: `${acc.name} 近期作品起量走低`,
        detail: `最近几条均播 ${Math.round(acc.recentAvgViews)}，较前期中位数 ${Math.round(acc.earlierMedianViews)} 下降 ${Math.round((1 - acc.trendRatio) * 100)}%`,
      });
    }
    const daily = (dailyByPlatform.get(acc.id) || []).filter(d => num(d.views) != null).sort((a, b) => a.day.localeCompare(b.day));
    if (daily.length >= 3) {
      const gains = [];
      for (let i = 1; i < daily.length; i++) gains.push(daily[i].views - daily[i - 1].views);
      const lastGain = gains[gains.length - 1];
      const prevGains = gains.slice(0, -1).filter(g => g > 0);
      const prevAvg = prevGains.length ? prevGains.reduce((s, g) => s + g, 0) / prevGains.length : 0;
      if (prevAvg >= 50 && lastGain <= prevAvg * LOW_VIDEO_RATIO) {
        drops.push({
          type: 'daily_stall',
          severity: 'warn',
          targetId: acc.id,
          accountName: acc.name,
          title: `${acc.name} 日增播放明显放缓`,
          detail: `最新日增 ${lastGain} 播放，只有此前日均增量 ${Math.round(prevAvg)} 的 ${Math.round((Math.max(0, lastGain) / prevAvg) * 100)}%`,
        });
      }
    }
  }
  for (const v of enrichedVideos) {
    if (!v.isDrop) continue;
    drops.push({
      type: 'low_video',
      severity: 'warn',
      targetId: v.platform,
      videoId: v.id,
      url: v.url,
      accountName: v.accountName,
      title: `单条掉量：${v.title}`,
      detail: `${v.accountName} 仅 ${v.views} 播放，只有本号中位数（${Math.round(v.accountMedian)}）的 ${Math.round((v.views / v.accountMedian) * 100)}%`,
    });
  }
  return drops;
}

function escHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function buildInsights({ accounts, groupStats, topVideos, bottomVideos, drops, summary, audience }) {
  const insights = [];
  const fmt = (n) => Math.round(n).toLocaleString('en-US');

  // 1. 涨粉主力
  const withGain = accounts.filter(a => a.gain7d != null && a.gain7d !== 0).sort((a, b) => b.gain7d - a.gain7d);
  if (withGain.length) {
    const top = withGain[0];
    const spanText = top.gain7dSpan >= 7 ? '近 7 天' : `近 ${top.gain7dSpan} 天`;
    const sign = top.gain7d > 0 ? '+' : '';
    const extra = top.gain7dSpan < 7 ? `（现有 ${top.followersDays} 天历史）` : '';
    insights.push({
      kind: 'k3',
      tag: '涨粉',
      text: `${spanText}涨粉最多的是 <b>${escHtml(top.name)} ${sign}${fmt(top.gain7d)}</b>（现 ${fmt(top.followers)} 粉）${extra}。`,
    });
  } else if (summary.followersTotal > 0) {
    const topFollowers = [...accounts].filter(a => a.followers != null).sort((a, b) => b.followers - a.followers)[0];
    if (topFollowers) {
      insights.push({
        kind: 'k3',
        tag: '粉丝',
        text: `已汇总 ${summary.accountCount} 个账号共 <b>${fmt(summary.followersTotal)}</b> 粉，当前最多为 <b>${escHtml(topFollowers.name)}（${fmt(topFollowers.followers)}）</b>，持续每日采样后自动算涨粉差值。`,
      });
    }
  }

  // 2. 爆款作品
  if (topVideos.length) {
    const hit = topVideos[0];
    const ratioNote = hit.medianRatio && hit.medianRatio >= HIT_MEDIAN_RATIO ? `，超本号中位数 <b>${hit.medianRatio.toFixed(1)} 倍</b>` : '';
    insights.push({
      kind: 'k2',
      tag: '爆款',
      text: `播放最高作品「${escHtml(hit.title)}」（${escHtml(hit.accountName)}）：<b>${fmt(hit.views)}</b> 播放、互动率 <b>${(hit.engagementRate * 100).toFixed(1)}%</b>${ratioNote}。`,
    });
  }

  // 3. 高互动账号 vs 条均播放
  const withVideos = accounts.filter(a => a.videoCount > 0 && a.viewsTotal >= MIN_RATE_VIEWS);
  if (withVideos.length >= 2) {
    const bestEng = [...withVideos].sort((a, b) => (b.engagementRate || 0) - (a.engagementRate || 0))[0];
    const bestAvg = [...withVideos].sort((a, b) => (b.avgViews || 0) - (a.avgViews || 0))[0];
    if (bestEng) {
      insights.push({
        kind: '',
        tag: '互动',
        text: `互动率最高是 <b>${escHtml(bestEng.name)}（${(bestEng.engagementRate * 100).toFixed(1)}%）</b>；条均播放最高是 <b>${escHtml(bestAvg.name)}（条均 ${fmt(bestAvg.avgViews)}）</b>。`,
      });
    }
  }

  // 4. 垫底作品 / 掉量提醒
  const contentDrops = drops.filter(d => d.type !== 'collect_error');
  if (contentDrops.length) {
    const d0 = contentDrops[0];
    insights.push({
      kind: 'k4',
      tag: '掉量',
      text: `${escHtml(d0.title)}：${escHtml(d0.detail)}${contentDrops.length > 1 ? `（另有 ${contentDrops.length - 1} 项掉量提醒）` : ''}。`,
    });
  } else if (bottomVideos.length) {
    const b0 = bottomVideos[0];
    insights.push({
      kind: 'k4',
      tag: '垫底',
      text: `需复盘垫底作品「${escHtml(b0.title)}」（${escHtml(b0.accountName)}）：仅 <b>${fmt(b0.views)}</b> 播放${b0.medianRatio != null ? `，为本号中位数的 ${(b0.medianRatio * 100).toFixed(0)}%` : ''}。`,
    });
  }

  // 5. 分组对比
  const activeGroups = groupStats.filter(g => g.viewsTotal > 0);
  if (activeGroups.length >= 2) {
    const gTop = [...activeGroups].sort((a, b) => b.viewsTotal - a.viewsTotal)[0];
    insights.push({
      kind: '',
      tag: '分组',
      text: `矩阵组里播放最多的是 <b>${escHtml(gTop.name)}</b>（${gTop.videoCount} 条作品共 ${fmt(gTop.viewsTotal)} 播放）。`,
    });
  }

  // 6. 留存诊断：开头钩子（2s跳出）vs 中段节奏（完播/均播）
  if (summary.retentionVideoCount > 0) {
    const diag = diagnoseRetention({ bounceRate2s: summary.avgBounceRate2s, completionRate: summary.avgCompletionRate });
    const parts = [];
    if (summary.avgBounceRate2s != null) parts.push(`2s跳出 <b>${(summary.avgBounceRate2s * 100).toFixed(1)}%</b>`);
    if (summary.avgCompletionRate5s != null) parts.push(`5s完播 <b>${(summary.avgCompletionRate5s * 100).toFixed(1)}%</b>`);
    if (summary.avgCompletionRate != null) parts.push(`完播率 <b>${(summary.avgCompletionRate * 100).toFixed(1)}%</b>`);
    if (summary.avgViewSec != null) parts.push(`均播 <b>${summary.avgViewSec.toFixed(1)}s</b>`);
    insights.push({
      kind: diag?.code === 'healthy' ? 'k2' : 'k4',
      tag: '留存',
      text: `已采 ${summary.retentionVideoCount} 条留存数据（${parts.join(' · ')}）${diag ? `，整体判定为「<b>${escHtml(diag.label)}</b>」` : ''}。`,
    });
  }

  // 7. 受众画像摘要（仅展示已解锁真实画像的账号特征）
  const availAud = (audience?.accounts || []).filter(a => a.status === 'available' && (a.gender?.length || a.age?.length));
  if (availAud.length) {
    const a0 = availAud[0];
    const accName = accounts.find(x => x.id === a0.platform)?.name || a0.platform;
    const bits = [];
    if (a0.gender?.length) bits.push(`${a0.gender[0].label} ${a0.gender[0].pct.toFixed(0)}%`);
    if (a0.age?.length) {
      const topAge = [...a0.age].sort((x, y) => y.pct - x.pct)[0];
      if (topAge) bits.push(`主力年龄 ${topAge.label}(${topAge.pct.toFixed(0)}%)`);
    }
    if (a0.activeHours?.length) bits.push(`活跃 ${a0.activeHours[0].label}点`);
    if (bits.length) {
      insights.push({
        kind: '',
        tag: '受众',
        text: `<b>${escHtml(accName)}</b> 已解锁粉丝画像（${escHtml(bits.join(' · '))}）${a0.lowSample ? '（样本偏少仅参考）' : ''}。`,
      });
    }
  }

  return insights;
}

/**
 * 纯代码实时计算账号作品与粉丝统计分析（0 token）。
 */
export function computeTrafficAnalytics(db, cfg = {}, { groupId = 'all', now = Date.now() } = {}) {
  const allTargets = accountTargets(cfg);
  const { groups, byTarget } = buildGroupLookup(cfg);
  const activeGrp = groupId && groupId !== 'all' ? groups.find(g => g.id === groupId) : null;
  const allowSet = activeGrp ? new Set(activeGrp.targetIds || []) : null;
  const targets = allowSet ? allTargets.filter(t => allowSet.has(t.id)) : allTargets;
  const ids = targets.map(t => t.id);

  if (!ids.length) {
    return {
      groupId: activeGrp ? activeGrp.id : 'all',
      computedAt: new Date(now).toISOString(),
      summary: {
        accountCount: 0, videoCount: 0, viewsTotal: 0, likesTotal: 0,
        interactionsTotal: 0, engagementRate: null, followersTotal: 0,
        followersGainTotal: null, followersGainSpan: 0,
        retentionVideoCount: 0, avgBounceRate2s: null, avgCompletionRate5s: null,
        avgCompletionRate: null, avgViewSec: null,
      },
      accounts: [],
      groups: [],
      topVideos: [],
      bottomVideos: [],
      drops: [],
      insights: [],
      videos: [],
      followerSeries: [],
      dailySeries: [],
      audience: getAccountAudienceView(db, []),
      thresholds: {
        minRateViews: MIN_RATE_VIEWS,
        lowVideoRatio: LOW_VIDEO_RATIO,
        hitMedianRatio: HIT_MEDIAN_RATIO,
        matureHours: MATURE_HOURS,
        highBounce2s: HIGH_BOUNCE_2S_RATIO,
        weakCompletion: WEAK_COMPLETION_RATIO,
        goodCompletion: GOOD_COMPLETION_RATIO,
      },
    };
  }

  const placeholders = ids.map(() => '?').join(',');
  const videoRows = db.prepare(`SELECT platform,id,title,url,published_at AS publishedAt,views,likes,comments,favorites,shares,collected_at AS collectedAt,
    bounce_rate_2s AS bounceRate2s,completion_rate_5s AS completionRate5s,completion_rate AS completionRate,
    avg_view_sec AS avgViewSec,duration_sec AS durationSec,avg_view_proportion AS avgViewProportion,retention_collected_at AS retentionCollectedAt
    FROM account_videos WHERE active=1 AND platform IN (${placeholders}) ORDER BY published_at DESC,platform,id`).all(...ids);
  const dailyRows = db.prepare(`SELECT day,platform,views,videos FROM account_traffic_daily
    WHERE platform IN (${placeholders}) AND day>=date('now','-${HISTORY_DAYS} day') ORDER BY day,platform`).all(...ids);
  const stateRows = db.prepare(`SELECT platform AS id,synced_at AS syncedAt,count,error FROM account_traffic_state
    WHERE platform IN (${placeholders})`).all(...ids);
  const followerRows = db.prepare(`SELECT day,platform,total,gain,loss,source FROM followers
    WHERE platform IN (${placeholders}) AND day>=date('now','localtime','-${HISTORY_DAYS + 10} day') ORDER BY day,platform`).all(...ids);

  const videosByPlat = new Map();
  for (const v of videoRows) {
    const arr = videosByPlat.get(v.platform) || [];
    arr.push(v);
    videosByPlat.set(v.platform, arr);
  }
  const followersByPlat = new Map();
  for (const f of followerRows) {
    const arr = followersByPlat.get(f.platform) || [];
    arr.push(f);
    followersByPlat.set(f.platform, arr);
  }
  const dailyByPlat = new Map();
  for (const d of dailyRows) {
    const arr = dailyByPlat.get(d.platform) || [];
    arr.push(d);
    dailyByPlat.set(d.platform, arr);
  }
  const stateByPlat = new Map(stateRows.map(s => [s.id, s]));

  const accounts = targets.map(t => computeAccountRow(t, {
    videos: videosByPlat.get(t.id) || [],
    followerRows: followersByPlat.get(t.id) || [],
    dailyRows: dailyByPlat.get(t.id) || [],
    stateRow: stateByPlat.get(t.id),
    groupInfo: byTarget.get(t.id),
    now,
  }));
  const accountMap = new Map(accounts.map(a => [a.id, a]));

  const enrichedVideos = videoRows.map(v => enrichVideo(v, accountMap, now));
  const withViews = enrichedVideos.filter(v => num(v.views) != null);

  // 爆款：按播放量排序，同时标注是否超过本号中位数
  const topVideos = [...withViews]
    .sort((a, b) => (b.views - a.views) || (b.engagementRate - a.engagementRate))
    .slice(0, TOP_BOTTOM_LIMIT);

  // 垫底：优先展示已过 24 小时冷启动期的成熟作品，按相对本号中位数比值 / 播放升序排
  const matureWithViews = withViews.filter(v => v.isMature);
  const bottomPool = matureWithViews.length ? matureWithViews : withViews;
  const bottomVideos = [...bottomPool]
    .sort((a, b) => {
      const ra = a.medianRatio ?? Infinity;
      const rb = b.medianRatio ?? Infinity;
      if (ra !== rb && (a.medianRatio != null && b.medianRatio != null)) return ra - rb;
      return (a.views - b.views) || (a.engagementRate - b.engagementRate);
    })
    .slice(0, TOP_BOTTOM_LIMIT);

  const drops = detectDrops(accounts, enrichedVideos, dailyByPlat);

  const groupStats = groups
    .filter(g => !activeGrp || g.id === activeGrp.id)
    .map(g => {
      const memberAccounts = accounts.filter(a => (g.targetIds || []).includes(a.id));
      const viewsTotal = memberAccounts.reduce((s, a) => s + (a.viewsTotal || 0), 0);
      const interactionsTotal = memberAccounts.reduce((s, a) => s + (a.interactionsTotal || 0), 0);
      const videoCount = memberAccounts.reduce((s, a) => s + a.videoCount, 0);
      const followersList = memberAccounts.filter(a => a.followers != null);
      const followersTotal = followersList.length ? followersList.reduce((s, a) => s + a.followers, 0) : null;
      return {
        id: g.id,
        name: g.name,
        topic: g.topic || '',
        accountCount: memberAccounts.length,
        videoCount,
        viewsTotal,
        interactionsTotal,
        engagementRate: viewsTotal > 0 ? interactionsTotal / viewsTotal : null,
        followersTotal,
      };
    });

  const viewsTotal = accounts.reduce((s, a) => s + (a.viewsTotal || 0), 0);
  const likesTotal = accounts.reduce((s, a) => s + (a.likesTotal || 0), 0);
  const interactionsTotal = accounts.reduce((s, a) => s + (a.interactionsTotal || 0), 0);
  const followersList = accounts.filter(a => a.followers != null);
  const followersTotal = followersList.reduce((s, a) => s + a.followers, 0);
  const gainList = accounts.filter(a => a.gain7d != null);
  const followersGainTotal = gainList.length ? gainList.reduce((s, a) => s + a.gain7d, 0) : null;
  const followersGainSpan = gainList.length ? Math.max(...gainList.map(a => a.gain7dSpan || 0)) : 0;

  const retentionList = enrichedVideos.filter(hasRetentionData);
  const summary = {
    accountCount: accounts.length,
    videoCount: videoRows.length,
    viewsTotal,
    likesTotal,
    interactionsTotal,
    engagementRate: viewsTotal > 0 ? interactionsTotal / viewsTotal : null,
    followersTotal,
    followersGainTotal,
    followersGainSpan,
    retentionVideoCount: retentionList.length,
    avgBounceRate2s: weightedAvg(retentionList, v => v.bounceRate2s),
    avgCompletionRate5s: weightedAvg(retentionList, v => v.completionRate5s),
    avgCompletionRate: weightedAvg(retentionList, v => v.completionRate),
    avgViewSec: weightedAvg(retentionList, v => v.avgViewSec),
  };

  const audience = getAccountAudienceView(db, ids);
  const insights = buildInsights({ accounts, groupStats, topVideos, bottomVideos, drops, summary, audience });

  const followerSeries = accounts
    .map(a => ({
      id: a.id,
      platform: a.platform,
      name: a.name,
      pts: (followersByPlat.get(a.id) || [])
        .filter(r => num(r.total) != null)
        .sort((x, y) => x.day.localeCompare(y.day))
        .map(r => [r.day, r.total]),
    }))
    .filter(s => s.pts.length > 0);

  const dailySeries = accounts
    .map(a => ({
      id: a.id,
      platform: a.platform,
      name: a.name,
      pts: (dailyByPlat.get(a.id) || [])
        .filter(r => num(r.views) != null)
        .sort((x, y) => x.day.localeCompare(y.day))
        .map(r => [r.day, r.views, r.videos ?? 0]),
    }))
    .filter(s => s.pts.length > 0);

  return {
    groupId: activeGrp ? activeGrp.id : 'all',
    computedAt: new Date(now).toISOString(),
    summary,
    accounts,
    groups: groupStats,
    topVideos,
    bottomVideos,
    drops,
    insights,
    videos: enrichedVideos,
    followerSeries,
    dailySeries,
    audience,
    thresholds: {
      minRateViews: MIN_RATE_VIEWS,
      lowVideoRatio: LOW_VIDEO_RATIO,
      hitMedianRatio: HIT_MEDIAN_RATIO,
      matureHours: MATURE_HOURS,
      highBounce2s: HIGH_BOUNCE_2S_RATIO,
      weakCompletion: WEAK_COMPLETION_RATIO,
      goodCompletion: GOOD_COMPLETION_RATIO,
    },
  };
}

/**
 * 组装给 Muse 每日分析使用的完整结构化上下文（用户定案：不缩水上下文，以分析质量为准）。
 */
export function formatAnalyticsForAi(analytics, { lessonsText = '' } = {}) {
  const pct = (r) => (r == null ? '未知' : `${(r * 100).toFixed(1)}%`);
  const sec = (n) => (n == null ? '未知' : `${n.toFixed(1)}s`);
  const retText = (v) => {
    const bits = [];
    if (v.bounceRate2s != null) bits.push(`2s跳出 ${pct(v.bounceRate2s)}`);
    if (v.completionRate5s != null) bits.push(`5s完播 ${pct(v.completionRate5s)}`);
    if (v.completionRate != null) bits.push(`完播 ${pct(v.completionRate)}`);
    if (v.avgViewSec != null) bits.push(`均播 ${sec(v.avgViewSec)}${v.durationSec ? `/${sec(v.durationSec)}` : ''}`);
    if (v.retentionDiagnosis) bits.push(`诊断:${v.retentionDiagnosis.label}`);
    return bits.length ? `，${bits.join('，')}` : '';
  };
  const lines = [];
  const s = analytics.summary;
  const sRet = s.retentionVideoCount > 0
    ? `；留存(${s.retentionVideoCount}条)：均2s跳出 ${pct(s.avgBounceRate2s)}，5s完播 ${pct(s.avgCompletionRate5s)}，完播率 ${pct(s.avgCompletionRate)}，均播 ${sec(s.avgViewSec)}`
    : '';
  lines.push(`【全局汇总】启用账号 ${s.accountCount} 个，在架作品 ${s.videoCount} 条，累计播放 ${s.viewsTotal}，累计互动 ${s.interactionsTotal}（整体互动率 ${pct(s.engagementRate)}），合计粉丝 ${s.followersTotal}${s.followersGainTotal != null ? `（近 ${s.followersGainSpan} 天净增 ${s.followersGainTotal >= 0 ? '+' : ''}${s.followersGainTotal}）` : ''}${sRet}`);

  if (analytics.groups?.length) {
    lines.push('\n【矩阵分组】');
    for (const g of analytics.groups) {
      lines.push(`- ${g.name}${g.topic ? `（定位：${g.topic}）` : ''}：${g.accountCount} 个号，作品 ${g.videoCount} 条，累计播放 ${g.viewsTotal}，互动率 ${pct(g.engagementRate)}，粉丝 ${g.followersTotal ?? '未知'}`);
    }
  }

  lines.push('\n【各账号详细指标】');
  for (const a of analytics.accounts) {
    const fPart = a.followers == null ? '粉丝未采' : `粉丝 ${a.followers}${a.gain1d != null ? `（较上${a.gain1dSpan}天 ${a.gain1d >= 0 ? '+' : ''}${a.gain1d}）` : ''}${a.gain7d != null && a.gain7dSpan > a.gain1dSpan ? `（近${a.gain7dSpan}天 ${a.gain7d >= 0 ? '+' : ''}${a.gain7d}）` : ''}，已有 ${a.followersDays} 天记录`;
    const vPart = `作品 ${a.videoCount} 条，总播放 ${a.viewsTotal ?? 0}，均播 ${a.avgViews != null ? Math.round(a.avgViews) : '–'}，中位数 ${a.medianViews != null ? Math.round(a.medianViews) : '–'}，互动率 ${pct(a.engagementRate)}，收藏率 ${pct(a.favoriteRate)}`;
    const rPart = a.retentionCount > 0
      ? `；留存(${a.retentionCount}条)：2s跳出 ${pct(a.avgBounceRate2s)}，5s完播 ${pct(a.avgCompletionRate5s)}，完播 ${pct(a.avgCompletionRate)}，均播 ${sec(a.avgViewSec)}${a.retentionDiagnosis ? `（${a.retentionDiagnosis.label}）` : ''}`
      : '；留存：暂无';
    const tPart = a.trendRatio != null ? `，近期均值/早期中位数=${a.trendRatio.toFixed(2)}` : '';
    const ePart = a.syncError ? `，采集异常：${a.syncError}` : '';
    lines.push(`- ${a.name}（${a.id}${a.groupName ? ` · 属${a.groupName}` : ''}）：${fPart}；${vPart}${rPart}${tPart}${ePart}`);
  }

  if (analytics.topVideos?.length) {
    lines.push('\n【头部爆款作品】');
    for (const v of analytics.topVideos) {
      const mr = v.medianRatio != null ? `，为本号中位数 ${v.medianRatio.toFixed(1)}x` : '';
      lines.push(`- [${v.accountName}] 《${v.title}》（${(v.publishedAt || '').slice(0, 10) || '未知日期'}）：播放 ${v.views}，赞 ${v.likes ?? 0}，评 ${v.comments ?? 0}，藏 ${v.favorites ?? 0}，转 ${v.shares ?? 0}，互动率 ${pct(v.engagementRate)}${mr}${retText(v)}`);
    }
  }

  if (analytics.bottomVideos?.length) {
    lines.push('\n【尾部垫底作品（已过24h冷启动）】');
    for (const v of analytics.bottomVideos) {
      const mr = v.medianRatio != null ? `，为本号中位数 ${(v.medianRatio * 100).toFixed(0)}%` : '';
      lines.push(`- [${v.accountName}] 《${v.title}》（${(v.publishedAt || '').slice(0, 10) || '未知日期'}）：播放 ${v.views}，赞 ${v.likes ?? 0}，评 ${v.comments ?? 0}，藏 ${v.favorites ?? 0}，转 ${v.shares ?? 0}，互动率 ${pct(v.engagementRate)}${mr}${retText(v)}`);
    }
  }

  const retentionSamples = (analytics.videos || []).filter(hasRetentionData).slice(0, RETENTION_AI_LIMIT);
  if (retentionSamples.length) {
    lines.push('\n【作品留存诊断：开头钩子（2s跳出）vs 中段节奏（完播/均播）】');
    for (const v of retentionSamples) {
      lines.push(`- [${v.accountName}] 《${v.title}》（${(v.publishedAt || '').slice(0, 10) || '未知日期'}）：播放 ${v.views ?? 0}${retText(v)}`);
    }
  }

  if (analytics.drops?.length) {
    lines.push('\n【纯代码检出的掉量与异常】');
    for (const d of analytics.drops) lines.push(`- ${d.title}：${d.detail}`);
  }

  const audienceBlock = formatAudienceForAi(
    analytics.audience,
    new Map((analytics.accounts || []).map(a => [a.id, a.name])),
  );
  if (audienceBlock) lines.push(audienceBlock);

  if (lessonsText) {
    lines.push('\n【历史复盘经验摘要】\n' + lessonsText);
  }
  return lines.join('\n');
}

/**
 * 供 Muse 复盘或周报按需读取的独立受众画像摘要（与 traffic-ai.mjs / review.mjs 无冲突接缝）。
 */
export function getAudienceAnalysisSummary(db, cfg = {}, { groupId = 'all' } = {}) {
  const allTargets = accountTargets(cfg);
  const { groups } = buildGroupLookup(cfg);
  const activeGrp = groupId && groupId !== 'all' ? groups.find(g => g.id === groupId) : null;
  const allowSet = activeGrp ? new Set(activeGrp.targetIds || []) : null;
  const targets = allowSet ? allTargets.filter(t => allowSet.has(t.id)) : allTargets;
  const ids = targets.map(t => t.id);
  const audience = getAccountAudienceView(db, ids);
  const nameMap = new Map(targets.map(t => [t.id, t.name]));
  return {
    groupId: activeGrp ? activeGrp.id : 'all',
    audience,
    text: formatAudienceForAi(audience, nameMap),
  };
}

export function accountDisplayName(id, cfg) {
  return targetDisplayName(id, cfg) || id;
}
