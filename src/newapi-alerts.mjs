// 中转站上游钱包与欠费关键词 Discord 主动预警：
// 1) 双条件触发（余额 < 阈值 OR 预计可撑时长 < 48h），带 1.2x 恢复迟滞防抖；
// 2) 上游分组/密钥失效（如 GROUP_DELETED）、自动禁用或报错日志命中欠费关键词（insufficient/quota/balance/GROUP_DELETED）实时告警；
// 3) 仅发往指定通知 Discord 频道（优先读取 config.discordAlerts / config.discord.alertSession，兜底 discord:1577660343856144414 并 @<@1498889779377602672>），绝不用飞书。
import { getMeta, setMeta } from './db.mjs';
import { notifyDiscord, discordAlertConfig } from './discord.mjs';
import { config as defaultConfig } from './feishu.mjs';
import {
  fetchNewapiOverview,
  WALLET_LOW_BALANCE_USD,
  WALLET_LOW_HOURS_LEFT,
  WALLET_RECOVERY_HYSTERESIS,
} from './newapi-status.mjs';

export const NEWAPI_ALERT_PROJECT = 'gjiang';
export const NEWAPI_ALERT_SESSION = 'discord:1577660343856144414';
export const NEWAPI_ALERT_MENTION = '1498889779377602672';
export const NEWAPI_KEYWORD_COOLDOWN_MS = 3600e3; // 来源：同类欠费报错日志 1 小时内只推一次，避免刷屏
export const NEWAPI_FETCH_FAIL_ALERT_AFTER = 3; // 来源：连续 3 轮（约 15 分钟）拉不到上游钱包再报警，过滤单次网络抖动

function parseJsonMeta(getMetaFn, key, fallback = null) {
  try {
    const raw = getMetaFn(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function resolveAlertCfg(cfg = defaultConfig) {
  const custom = cfg?.newapiDiscord || {};
  const baseDiscord = cfg?.discord || defaultConfig?.discord || {};
  const hasUnifiedAlert = !!(cfg?.discordAlerts?.session || cfg?.discord?.alertSession);
  const unified = hasUnifiedAlert ? (discordAlertConfig(cfg)?.discord || {}) : {};
  return {
    ...cfg,
    discord: {
      ...baseDiscord,
      project: custom.project || unified.project || NEWAPI_ALERT_PROJECT,
      session: custom.session || unified.session || NEWAPI_ALERT_SESSION,
    },
  };
}

function resolveMentionPrefix(cfg = defaultConfig) {
  const mention = cfg?.newapiDiscord?.mention || NEWAPI_ALERT_MENTION;
  return mention ? `<@${mention}> ` : '';
}

function formatHours(hours) {
  if (typeof hours !== 'number' || !Number.isFinite(hours)) return '未知';
  if (hours >= 48) return `${(hours / 24).toFixed(1)} 天（${Math.round(hours)}h）`;
  return `${hours.toFixed(1)} 小时`;
}

function walletChannelNames(w) {
  const names = (w?.channels || []).map(ch => ch.name || `#${ch.id}`).filter(Boolean);
  return names.length ? names.join('、') : (w?.host || w?.origin || '未知渠道');
}

export async function evaluateAndPushNewapiAlerts(overview, {
  now = Date.now(),
  getMetaFn = getMeta,
  setMetaFn = setMeta,
  notifyFn = notifyDiscord,
  cfg = defaultConfig,
} = {}) {
  const sent = [];
  if (!overview || !overview.configured) {
    return sent;
  }

  const targetCfg = resolveAlertCfg(cfg);
  const mention = resolveMentionPrefix(cfg);
  const channelsUrl = overview.channelsUrl || 'https://zzzxx.online/channels';
  const pushMsg = async (text) => {
    const res = await notifyFn(text, { cfg: targetCfg });
    const delivered = res == null || res.ok !== false;
    if (delivered) sent.push(text);
    return delivered;
  };

  // 0) 价格倒挂熔断预警（独立于钱包状态；按状态机去重，不被钱包失败或空数据阻塞）
  const priceSync = overview.priceSync;
  if (overview.ok && priceSync && !priceSync.error) {
    const activeInvIds = new Set();
    for (const inv of (priceSync.inversionAlerts || [])) {
      if (!inv.channelId) continue;
      activeInvIds.add(inv.channelId);
      const key = `newapiPriceInversionAlert:${inv.channelId}`;
      const prev = parseJsonMeta(getMetaFn, key, null);
      const pausedFlag = !!inv.paused;
      const sameActiveCondition = prev?.alerting
        && prev.modelName === inv.modelName
        && !!prev.paused === pausedFlag
        && (prev.unit || '') === (inv.unit || '')
        && (prev.scenario || '') === (inv.scenario || '');
      if (!sameActiveCondition) {
        const unitLabel = inv.unit === 'request' ? '/次' : inv.unit === 'cost_ratio' ? '倍' : '/1M';
        const priceLine = inv.localSellUsd != null && inv.upstreamCostUsd != null
          ? `售价 vs 成本：$${inv.localSellUsd.toFixed(4)}${unitLabel} vs $${inv.upstreamCostUsd.toFixed(4)}${unitLabel}`
          : `详情：${inv.reason || '检测到价格倒挂'}`;
        const statusLabel = pausedFlag ? '已自动暂停渠道' : '已记录未暂停';
        const delivered = await pushMsg(
          `${mention}🔴 中转站价格倒挂预警：#${inv.channelId} ${inv.channelName}（分组 ${inv.group}）\n` +
          `倒挂模型：${inv.modelName || '未知'}${inv.scenario ? `（${inv.scenario}）` : ''}｜状态：${statusLabel}\n` +
          `${priceLine}\n` +
          `渠道管理：${channelsUrl}`
        );
        if (delivered) {
          setMetaFn(key, JSON.stringify({
            alerting: true,
            since: now,
            modelName: inv.modelName,
            unit: inv.unit || '',
            scenario: inv.scenario || '',
            paused: pausedFlag,
            channelName: inv.channelName,
          }));
        }
      }
    }
    const trackedInvIds = parseJsonMeta(getMetaFn, 'newapiPriceInversionTrackedIds', []);
    const nextInvTracked = new Set(Array.isArray(trackedInvIds) ? trackedInvIds : []);
    for (const id of activeInvIds) nextInvTracked.add(id);
    for (const id of [...nextInvTracked]) {
      if (activeInvIds.has(id)) continue;
      const key = `newapiPriceInversionAlert:${id}`;
      const prev = parseJsonMeta(getMetaFn, key, null);
      if (prev?.alerting) {
        if (await pushMsg(`${mention}🟢 中转站渠道价格倒挂已解除：#${id} ${prev.channelName || ''}`)) {
          setMetaFn(key, JSON.stringify({ alerting: false, clearedAt: now }));
          nextInvTracked.delete(id);
        }
      } else {
        nextInvTracked.delete(id);
      }
    }
    setMetaFn('newapiPriceInversionTrackedIds', JSON.stringify([...nextInvTracked]));
  }

  // 拉取失败连续状态机：连续 NEWAPI_FETCH_FAIL_ALERT_AFTER 轮拉不到上游钱包才告警，恢复后通知一次
  const fetchFailKey = 'newapiWalletFetchFail';
  const prevFetch = parseJsonMeta(getMetaFn, fetchFailKey, { fails: 0, alerted: false });
  const fetchErrMsg = !overview.ok ? (overview.error || '中转站接口连不上') : (overview.wallets?.error || '');
  if (fetchErrMsg) {
    const nextFails = (prevFetch?.fails || 0) + 1;
    let alerted = !!prevFetch?.alerted;
    if (!alerted && nextFails >= NEWAPI_FETCH_FAIL_ALERT_AFTER) {
      if (await pushMsg(`${mention}⚠️ 中转站上游钱包监控连续 ${nextFails} 次拉取失败：${fetchErrMsg}\n渠道管理：${channelsUrl}`)) {
        alerted = true;
      }
    }
    setMetaFn(fetchFailKey, JSON.stringify({ fails: nextFails, alerted, lastError: fetchErrMsg, at: now }));
    return sent;
  }
  if (prevFetch?.alerted) {
    if (await pushMsg(`${mention}🟢 中转站上游钱包监控拉取已恢复`)) {
      setMetaFn(fetchFailKey, JSON.stringify({ fails: 0, alerted: false, at: now }));
    }
  } else if (prevFetch?.fails > 0) {
    setMetaFn(fetchFailKey, JSON.stringify({ fails: 0, alerted: false, at: now }));
  }

  if (!overview.wallets) {
    return sent;
  }

  const wallets = overview.wallets;
  const items = Array.isArray(wallets.items) ? wallets.items : [];

  // 1) 独立钱包双条件预警（余额低于阈值 OR 预计可撑时长 < 48h），带 1.2x 恢复迟滞
  for (const w of items) {
    if (!w.walletId) continue;
    const stateKey = `newapiWalletAlert:${w.walletId}`;
    const prev = parseJsonMeta(getMetaFn, stateKey, null);

    if (w.kind === 'pool') {
      const dead = w.status === 'invalid' || (w.pool && w.pool.totalAccounts > 0 && w.pool.healthyAccounts === 0);
      if (dead && !prev?.alerting) {
        if (await pushMsg(`${mention}🔴 自建生图号池全部不可用：${w.host}（${walletChannelNames(w)}）\n可用账号：0/${w.pool?.totalAccounts || 0}\n后台：${channelsUrl}`)) {
          setMetaFn(stateKey, JSON.stringify({ alerting: true, since: now, kind: 'pool' }));
        }
      } else if (!dead && prev?.alerting) {
        if (await pushMsg(`${mention}🟢 自建生图号池已恢复：${w.host}（可用 ${w.pool?.healthyAccounts || 0}/${w.pool?.totalAccounts || 0}）`)) {
          setMetaFn(stateKey, JSON.stringify({ alerting: false, clearedAt: now, kind: 'pool' }));
        }
      } else if (!prev) {
        setMetaFn(stateKey, JSON.stringify({ alerting: dead, since: now, kind: 'pool' }));
      }
      continue;
    }

    if (w.status === 'ok') {
      const minUsd = Number(w.alertThresholdUsd) > 0 ? Number(w.alertThresholdUsd) : WALLET_LOW_BALANCE_USD;
      const minHours = Number(w.alertThresholdHours) > 0 ? Number(w.alertThresholdHours) : WALLET_LOW_HOURS_LEFT;
      const enter = !!(w.lowBalance || w.lowRunway);
      const balanceRecovered = w.balanceUsd == null || w.balanceUsd >= minUsd * WALLET_RECOVERY_HYSTERESIS;
      const runwayRecovered = w.estimatedHoursLeft == null || w.estimatedHoursLeft >= minHours * WALLET_RECOVERY_HYSTERESIS;
      const canClear = balanceRecovered && runwayRecovered;

      if (enter && !prev?.alerting) {
        const reasons = [];
        if (w.lowBalance) reasons.push(`余额 $${w.balanceUsd.toFixed(2)} < $${minUsd}`);
        if (w.lowRunway) reasons.push(`预计仅撑 ${formatHours(w.estimatedHoursLeft)} < ${minHours}h`);
        const balStr = w.balanceUsd != null ? `$${w.balanceUsd.toFixed(2)}` : '未知';
        const burnStr = w.burnRate24hUsd != null ? `$${w.burnRate24hUsd.toFixed(2)}/天` : '暂无日耗';
        const delivered = await pushMsg(
          `${mention}⚠️ 上游钱包额度预警：${w.host}（${walletChannelNames(w)}）\n` +
          `当前余额：${balStr}｜近24h消耗：${burnStr}｜预计可撑：${formatHours(w.estimatedHoursLeft)}\n` +
          `触发原因：${reasons.join('；')}\n` +
          `渠道管理：${channelsUrl}`
        );
        if (delivered) {
          setMetaFn(stateKey, JSON.stringify({
            alerting: true,
            since: now,
            balanceUsd: w.balanceUsd,
            estimatedHoursLeft: w.estimatedHoursLeft,
            reason: reasons.join(' 且 '),
          }));
        }
      } else if (prev?.alerting && canClear) {
        const balStr = w.balanceUsd != null ? `$${w.balanceUsd.toFixed(2)}` : '正常';
        if (await pushMsg(`${mention}🟢 上游钱包额度已恢复：${w.host}（${walletChannelNames(w)}）\n当前余额：${balStr}（已回升至安全阈值 1.2 倍以上）`)) {
          setMetaFn(stateKey, JSON.stringify({ alerting: false, clearedAt: now, balanceUsd: w.balanceUsd }));
        }
      } else if (!prev) {
        setMetaFn(stateKey, JSON.stringify({ alerting: false, since: now }));
      }
    }

    // 2) 上游分组已删 / 密钥失效（如 GROUP_DELETED）实时通知
    const invalidKey = `newapiInvalidAlert:${w.walletId}`;
    const prevInvalid = parseJsonMeta(getMetaFn, invalidKey, null);
    const isInvalid = w.status === 'invalid';
    if (isInvalid && !prevInvalid?.alerting) {
      const delivered = await pushMsg(
        `${mention}🔴 上游渠道密钥/分组已失效：${w.host}（${walletChannelNames(w)}）\n` +
        `状态：${w.errorCode || 'INVALID'} · ${w.errorMessage || '上游拒绝访问'}\n` +
        `渠道管理：${channelsUrl}`
      );
      if (delivered) {
        setMetaFn(invalidKey, JSON.stringify({ alerting: true, since: now, errorCode: w.errorCode }));
      }
    } else if (!isInvalid && prevInvalid?.alerting) {
      if (await pushMsg(`${mention}🟢 上游渠道状态恢复：${w.host}（${walletChannelNames(w)}）`)) {
        setMetaFn(invalidKey, JSON.stringify({ alerting: false, clearedAt: now }));
      }
    }
  }

  // 3) 中转站自动禁用（命中欠费/删组关键词）实时告警（状态机去重）
  const activeAutoDisabledIds = new Set();
  for (const a of (wallets.autoDisabledAlerts || [])) {
    if (!a.channelId) continue;
    activeAutoDisabledIds.add(a.channelId);
    const key = `newapiAutoBanAlert:${a.channelId}`;
    const prev = parseJsonMeta(getMetaFn, key, null);
    if (!prev?.alerting || prev.statusTime !== a.statusTime) {
      const delivered = await pushMsg(
        `${mention}🔴 渠道因欠费/配额关键词被自动禁用：#${a.channelId} ${a.channelName}（分组 ${a.group}）\n` +
        `命中关键词：${a.keywordMatch || 'quota'}｜原因：${a.reason}\n` +
        `渠道管理：${channelsUrl}`
      );
      if (delivered) {
        setMetaFn(key, JSON.stringify({ alerting: true, since: now, statusTime: a.statusTime, reason: a.reason }));
      }
    }
  }
  const trackedAutoBanIds = parseJsonMeta(getMetaFn, 'newapiAutoBanTrackedIds', []);
  const nextTracked = new Set(Array.isArray(trackedAutoBanIds) ? trackedAutoBanIds : []);
  for (const id of activeAutoDisabledIds) nextTracked.add(id);
  for (const id of [...nextTracked]) {
    if (activeAutoDisabledIds.has(id)) continue;
    const key = `newapiAutoBanAlert:${id}`;
    const prev = parseJsonMeta(getMetaFn, key, null);
    if (prev?.alerting) {
      setMetaFn(key, JSON.stringify({ alerting: false, clearedAt: now }));
    }
    nextTracked.delete(id);
  }
  setMetaFn('newapiAutoBanTrackedIds', JSON.stringify([...nextTracked]));

  // 4) 最近 1 小时错误日志命中关键词（insufficient/quota/balance/GROUP_DELETED）秒报（1 小时冷却防刷屏）
  for (const err of (wallets.recentKeywordErrors || [])) {
    const key = `newapiErrKeyword:${err.channelId}:${err.keyword}`;
    const prev = parseJsonMeta(getMetaFn, key, null);
    const errAtMs = (err.createdAt || 0) * 1000;
    if (prev && prev.lastErrAt === err.createdAt) continue;
    if (prev && now - (prev.pushedAt || 0) < NEWAPI_KEYWORD_COOLDOWN_MS) continue;
    const delivered = await pushMsg(
      `${mention}🔴 上游请求命中欠费/失效关键词：#${err.channelId} ${err.channelName || ''}\n` +
      `关键词：${err.keyword}${errAtMs ? `｜发生时间：${new Date(errAtMs).toLocaleTimeString('zh-CN', { hour12: false })}` : ''}\n` +
      `报错摘要：${err.content}\n` +
      `渠道管理：${channelsUrl}`
    );
    if (delivered) {
      setMetaFn(key, JSON.stringify({ pushedAt: now, lastErrAt: err.createdAt || now }));
    }
  }

  return sent;
}

export async function checkAndPushNewapiAlerts(cfg = defaultConfig, opts = {}) {
  const overview = await fetchNewapiOverview(cfg, { ...opts, noCache: true });
  const sent = await evaluateAndPushNewapiAlerts(overview, { cfg, ...opts });
  return { overview, sent };
}
