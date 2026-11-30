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
