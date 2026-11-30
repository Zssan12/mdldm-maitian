// 账号流量采集目标：复用 targets / douyin-accounts / xhs-accounts 的账号校验与资源分配
import { douyinTargets, groupDisabledTargetIds } from './douyin-accounts.mjs';
import { xhsTargets } from './xhs-accounts.mjs';
import { accountsOf } from './targets.mjs';
import { homePath } from './account-common.mjs';

const TRAFFIC_PLATFORMS = ['bilibili', 'douyin', 'xhs'];
const PLATFORM_LABELS = { bilibili: 'B站', douyin: '抖音', xhs: '小红书' };

export function accountTargets(cfg) {
  const defaultPort = cfg.chromePort || 9333;
  const defaultProfile = homePath(cfg.chromeProfile || '~/publish-hub/chrome-profile');
  const groupOff = groupDisabledTargetIds(cfg);
  const isDisabled = id => (cfg.disabled || []).includes(id)
    || (cfg.disabledPlatforms || []).includes(id)
    || (Array.isArray(cfg.enabledPlatforms) && !cfg.enabledPlatforms.includes(id));

  const targets = [];
  for (const platform of TRAFFIC_PLATFORMS) {
    if (isDisabled(platform)) continue;
    const base = { id: platform, platform, name: PLATFORM_LABELS[platform], chromePort: defaultPort, chromeProfile: defaultProfile };
    if (platform === 'douyin') {
      if (Array.isArray(cfg.douyinAccounts) && cfg.douyinAccounts.length) {
        for (const dy of douyinTargets(cfg)) {
          targets.push({
            id: dy.id, platform: 'douyin', accountId: dy.accountId, name: dy.name,
            nickname: dy.nickname, uid: dy.uid, chromePort: dy.chromePort, chromeProfile: dy.chromeProfile,
          });
        }
      } else {
        targets.push(base);
      }
      continue;
    }
    if (platform === 'xhs') {
      if (Array.isArray(cfg.xhsAccounts) && cfg.xhsAccounts.length) {
        for (const xh of xhsTargets(cfg)) {
          targets.push({
            id: xh.id, platform: 'xhs', accountId: xh.accountId, name: xh.name,
            chromePort: xh.chromePort, chromeProfile: xh.chromeProfile,
          });
        }
      } else {
        targets.push(base);
      }
      continue;
    }
    for (const a of accountsOf(cfg)) {
      if (!a.enabled) continue;
      const tid = a.id === 'default' ? platform : `${platform}@${a.id}`;
      if (groupOff.has(tid)) continue;
      targets.push({
        ...base,
        id: tid,
        accountId: a.id,
        uid: a.uid,
        chromePort: a.chromePort,
        chromeProfile: a.chromeProfile,
        name: a.name && a.name !== '默认账号' ? `${PLATFORM_LABELS[platform]} · ${a.name}` : (a.id === 'default' ? PLATFORM_LABELS[platform] : `${PLATFORM_LABELS[platform]} · ${a.id}`),
      });
    }
  }
  return targets;
}
