import fs from 'node:fs';
import { CFG } from './feishu.mjs';
import { db, getMeta, setMeta } from './db.mjs';
import { accountTargets } from './account-targets.mjs';
import { syncAccountTraffic, getAccountRetentionMap } from './account-traffic.mjs';
import { saveAccountAudience } from './account-audience.mjs';
import { collectBilibiliVideos } from './account-bilibili.mjs';
import { collectDouyinVideos } from './account-douyin.mjs';
import { collectXhsVideos } from './account-xhs.mjs';
import { verifyDouyinAccountIdentity, readDouyinPageIdentity } from './douyin-accounts.mjs';
import { getXhsSiteOrigin, hasRememberedXhsSite, setXhsSiteOrigin, xhsAlternativeOrigin } from './xhs-accounts.mjs';
import * as drv from './driver.mjs';

const collectors = { bilibili: collectBilibiliVideos, douyin: collectDouyinVideos, xhs: collectXhsVideos };
export const currentAccountTargets = () => accountTargets(JSON.parse(fs.readFileSync(CFG, 'utf8')));

async function bilibiliUid() {
  const uid = await drv.withTab('https://api.bilibili.com/x/web-interface/nav', tab =>
    drv.evaluate(tab, `(()=>{try{const x=JSON.parse((document.querySelector('pre')||document.body).textContent);
      const mid=x.data?.mid; return x.code===0&&x.data?.isLogin&&(typeof mid==='string'||Number.isSafeInteger(mid)) ? String(mid) : ''}catch{return ''}})()`), { wait: 2500 });
  if (!/^[1-9]\d{0,19}$/.test(uid ?? '')) throw new Error('B站没有登录，请先打开该账号登录');
  return uid;
}

export async function collectTraffic(skip = []) {
  const targets = currentAccountTargets().filter(t => !skip.includes(t.id) && !skip.includes(t.platform));
  if (!targets.length) return [];
  const results = await syncAccountTraffic({ db, targets, currentTargets: currentAccountTargets,
    runBatch: (items, fn) => drv.runByBrowser(items, fn),
    read: target => drv.withTrafficBrowser(target, async () => {
      if (target.platform === 'douyin') {
        const before = await verifyDouyinAccountIdentity(db, target, () => readDouyinPageIdentity(drv));
        const existingRetention = getAccountRetentionMap(db, target.id);
        let audienceSnap = null;
        const rows = await collectors.douyin({ existingRetention, onAudience: snap => { audienceSnap = snap; } });
        const after = await verifyDouyinAccountIdentity(db, target, () => readDouyinPageIdentity(drv));
        if (before.uid && after.uid && before.uid !== after.uid) throw new Error('抖音登录账号在采集中变更，请重试');
        if (audienceSnap) {
          try { saveAccountAudience(db, target.id, audienceSnap); } catch {}
        }
        return { rows, uid: after.uid || before.uid || null };
      }
      if (target.platform === 'xhs') {
        const origin = getXhsSiteOrigin(target.id, getMeta);
        try {
          return await collectors.xhs({ origin });
        } catch (err) {
          if (!/没有登录/.test(err?.message || '') || hasRememberedXhsSite(target.id, getMeta)) throw err;
          const alt = xhsAlternativeOrigin(origin);
          const rows = await collectors.xhs({ origin: alt });
          setXhsSiteOrigin(target.id, alt, setMeta);
          return rows;
        }
      }
      if (target.platform !== 'bilibili') return collectors[target.platform]();
      const uid = await bilibiliUid();
      if (target.uid && target.uid !== uid) throw new Error('B站登录账号 UID 与配置不一致');
      const existing = db.prepare('SELECT uid FROM account_traffic_identity WHERE platform=?').get(target.id);
      if (existing?.uid && existing.uid !== uid) throw new Error('B站登录账号与历史数据不一致，请切回原账号或新增账号');
      const rows = await collectors.bilibili({ onAudience: snap => { try { saveAccountAudience(db, target.id, snap); } catch {} } });
      if (await bilibiliUid() !== uid) throw new Error('B站登录账号在采集中变更，请重试');
      return { rows, uid };
    }) });
  return results.map(r => ({ ...r, name: targets.find(t => t.id === r.id).name }));
}
