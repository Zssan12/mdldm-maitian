// 小红书多账号模型：每个非默认账号拥有独立 Chrome 调试端口与资料目录，与抖音/B站互不冲突
import {
  homePath,
  normalizeSocialAccounts,
  resolveSocialTarget,
} from './account-common.mjs';
import { douyinAccountsOf, groupDisabledTargetIds } from './douyin-accounts.mjs';

export const isXhsTarget = (id) => id === 'xhs' || String(id || '').startsWith('xhs@');
export const xhsAccountIdOf = (targetId) => targetId === 'xhs' ? 'default' : (String(targetId || '').startsWith('xhs@') ? String(targetId).slice(4) : null);
export const xhsTargetId = (accountId) => accountId === 'default' ? 'xhs' : `xhs@${accountId}`;

// 小红书按账号记住实际登录站点：国内号默认 creator.xiaohongshu.com，被小红书按账号归属分流到海外版的号记住 creator.rednote.com
export const XHS_DOMESTIC_ORIGIN = 'https://creator.xiaohongshu.com';
export const XHS_REDNOTE_ORIGIN = 'https://creator.rednote.com';
export const xhsSiteMetaKey = (targetId) => `xhsSite:${targetId || 'xhs'}`;

export function normalizeXhsOrigin(urlOrOrigin) {
  const s = String(urlOrOrigin || '').trim().toLowerCase();
  if (!s) return '';
  if (/(?:^https?:\/\/)?(?:[a-z0-9-]+\.)?rednote\.com(?:[/:?#]|$)/.test(s)) return XHS_REDNOTE_ORIGIN;
  if (/(?:^https?:\/\/)?(?:[a-z0-9-]+\.)?xiaohongshu\.com(?:[/:?#]|$)/.test(s)) return XHS_DOMESTIC_ORIGIN;
  return '';
}

export function getXhsSiteOrigin(targetId, getMetaFn = null) {
  const saved = typeof getMetaFn === 'function' ? normalizeXhsOrigin(getMetaFn(xhsSiteMetaKey(targetId))) : '';
  return saved || XHS_DOMESTIC_ORIGIN;
}

export function hasRememberedXhsSite(targetId, getMetaFn = null) {
  return Boolean(typeof getMetaFn === 'function' && normalizeXhsOrigin(getMetaFn(xhsSiteMetaKey(targetId))));
}

export function setXhsSiteOrigin(targetId, urlOrOrigin, setMetaFn = null) {
  const origin = normalizeXhsOrigin(urlOrOrigin);
  if (origin && typeof setMetaFn === 'function') setMetaFn(xhsSiteMetaKey(targetId), origin);
  return origin;
}

export function xhsAlternativeOrigin(origin) {
  return normalizeXhsOrigin(origin) === XHS_REDNOTE_ORIGIN ? XHS_DOMESTIC_ORIGIN : XHS_REDNOTE_ORIGIN;
}

export function xhsUrlsForOrigin(origin) {
  const base = normalizeXhsOrigin(origin) || XHS_DOMESTIC_ORIGIN;
  const isRednote = base === XHS_REDNOTE_ORIGIN;
  return {
    origin: base,
    isRednote,
    siteLabel: isRednote ? '海外版 rednote' : '国内版',
    login: `${base}/publish/publish?source=official&target=video`,
    home: `${base}/`,
    noteManager: `${base}/new/note-manager`,
    fansData: `${base}/statistics/fans-data`,
    exploreBase: isRednote ? 'https://www.rednote.com/explore' : 'https://www.xiaohongshu.com/explore',
  };
}

export function xhsAccountsOf(cfg = {}) {
  return normalizeSocialAccounts(cfg, cfg.xhsAccounts, {
    platform: 'xhs',
    label: '小红书',
    suffix: 'xhs',
    resolveSibling: { douyin: douyinAccountsOf },
  });
}

export function xhsTargets(cfg = {}) {
  if ((cfg.disabled || []).includes('xhs') || (cfg.disabledPlatforms || []).includes('xhs')) return [];
  if (Array.isArray(cfg.enabledPlatforms) && !cfg.enabledPlatforms.includes('xhs')) return [];
  const groupOff = groupDisabledTargetIds(cfg);
  const accounts = xhsAccountsOf(cfg);
  const defaultPort = cfg.chromePort || 9333;
  const defaultProfile = homePath(cfg.chromeProfile || '~/publish-hub/chrome-profile');
  if (!accounts.length) {
    return groupOff.has('xhs') ? [] : [{
      id: 'xhs',
      platform: 'xhs',
      accountId: 'default',
      name: '小红书',
      nickname: '',
      note: '',
      chromePort: defaultPort,
      chromeProfile: defaultProfile,
      isLegacy: true,
    }];
  }
  return accounts.filter(a => a.enabled && !groupOff.has(xhsTargetId(a.id))).map(a => ({
    id: xhsTargetId(a.id),
    platform: 'xhs',
    accountId: a.id,
    name: a.id === 'default' && a.name === '默认账号' ? '小红书' : `小红书 · ${a.name}`,
    shortName: a.name,
    nickname: a.nickname,
    note: a.note,
    chromePort: a.chromePort,
    chromeProfile: a.chromeProfile,
    isLegacy: false,
  }));
}

export function resolveXhsTarget(cfg, spec) {
  return resolveSocialTarget(xhsTargets(cfg), spec, {
    emptyError: '小红书平台已停用或没有启用的小红书账号',
    notFoundLabel: '小红书账号',
  });
}
