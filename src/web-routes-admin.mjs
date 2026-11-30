// 账号、矩阵分组、平台开关、集成设置与告警规则配置路由
import fs from 'node:fs';
import { db, getMeta, setMeta } from './db.mjs';
import { config, CFG, testFeishu } from './feishu.mjs';
import { refreshSite } from './site.mjs';
import { applyFeishuPatch, applySitePatch, saveConfig, testSite } from './config-admin.mjs';
import { buildGroupViews } from './groups.mjs';
import { getDouyinIdentity } from './douyin-accounts.mjs';
import { invalidateGatewayCache } from './gateway.mjs';
import { validateTrendSettings } from './trends.mjs';
import { trafficAlertConfig, validateTrafficAlertConfig, detectTrafficAlerts, trafficAlertBasis } from './traffic-alerts.mjs';
import { send, readJson, requireMethod, requireJsonContentType } from './http-utils.mjs';
import { activePlatforms, platformList, accessUrls, integrations, snapConfig, rollbackConfig } from './web-views.mjs';

async function withConfigRollback(res, fn, mapError) {
  const backup = snapConfig();
  try {
    return await fn();
  } catch (e) {
    rollbackConfig(backup);
    if (mapError) return mapError(e);
    return send(res, 500, { error: '写配置失败：' + e.message });
  }
}

export async function handleAdminRoutes(req, res, u, ctx) {
  if (u.pathname === '/api/bilibili-accounts') {
    const { bilibiliAccountView, saveBilibiliAccounts, InvalidBilibiliAccounts } = await import('./config-admin.mjs');
    if (req.method === 'GET') return send(res, 200, { bilibiliAccounts: bilibiliAccountView() }), true;
    if (!requireMethod(req, res, ['GET', 'POST'])) return true;
    if (!requireJsonContentType(req, res)) return true;
    const a = await readJson(req);
    try { const out = saveBilibiliAccounts(a); invalidateGatewayCache(); send(res, 200, out); }
    catch (e) { send(res, e instanceof InvalidBilibiliAccounts ? 400 : 500, { error: e instanceof InvalidBilibiliAccounts ? e.message : '保存 B 站账号失败' }); }
    return true;
  }

  if (u.pathname === '/api/douyin-accounts') {
    const { douyinAccountView, addDouyinAccount, saveDouyinAccounts, syncDouyinFromCcbag, InvalidDouyinAccounts } = await import('./config-admin.mjs');
    if (req.method === 'GET') {
      const list = douyinAccountView().map(a => {
        const tid = a.id === 'default' ? 'douyin' : `douyin@${a.id}`;
        const idRow = getDouyinIdentity(db, tid);
        return { ...a, targetId: tid, verifiedNickname: idRow?.nickname || getMeta(`loginNick:${tid}`) || '', loginState: getMeta(`login:${tid}`) || '' };
      });
      send(res, 200, { douyinAccounts: list, minGapMinutes: config.douyinMinGapMinutes || 0 });
      return true;
    }
    if (!requireMethod(req, res, ['GET', 'POST'])) return true;
    if (!requireJsonContentType(req, res)) return true;
    const a = await readJson(req);
    try {
      const out = a.action === 'import-ccbag' ? syncDouyinFromCcbag() : a.action === 'add' ? addDouyinAccount(a) : saveDouyinAccounts(a);
      invalidateGatewayCache();
      send(res, 200, out);
    } catch (e) {
      send(res, e instanceof InvalidDouyinAccounts ? 400 : 500, { error: e instanceof InvalidDouyinAccounts ? e.message : '保存抖音账号失败' });
    }
    return true;
  }

  if (u.pathname === '/api/xhs-accounts') {
    const { xhsAccountView, saveXhsAccounts, InvalidXhsAccounts } = await import('./config-admin.mjs');
    if (req.method === 'GET') {
      const list = xhsAccountView().map(a => {
        const tid = a.id === 'default' ? 'xhs' : `xhs@${a.id}`;
        return { ...a, targetId: tid, loginState: getMeta(`login:${tid}`) || '' };
      });
      send(res, 200, { xhsAccounts: list });
      return true;
    }
    if (!requireMethod(req, res, ['GET', 'POST'])) return true;
    if (!requireJsonContentType(req, res)) return true;
    const a = await readJson(req);
    try { const out = saveXhsAccounts(a); invalidateGatewayCache(); send(res, 200, out); }
    catch (e) { send(res, e instanceof InvalidXhsAccounts ? 400 : 500, { error: e instanceof InvalidXhsAccounts ? e.message : '保存小红书账号失败' }); }
    return true;
  }

  if (u.pathname === '/api/groups') {
    const { saveGroups, provisionGroupAndSave, toggleGroupPlatformAndSave, InvalidGroups, douyinAccountView, xhsAccountView, bilibiliAccountView } = await import('./config-admin.mjs');
    if (req.method === 'GET') {
      const { knownChannelsList } = await import('./autoremake.mjs');
      const platHealth = platformList();
      const followerRows = db.prepare("SELECT day, platform, total FROM followers WHERE day >= date('now','localtime','-40 day') ORDER BY day").all();
      const accountVideos = db.prepare('SELECT platform, views FROM account_videos WHERE active=1').all();
      const accountStatuses = db.prepare('SELECT platform AS id, synced_at AS syncedAt, count, error FROM account_traffic_state').all();
      const gv = buildGroupViews(config, { platformHealth: platHealth, followers: followerRows, accountStatuses, accountVideos });
      send(res, 200, {
        ...gv,
        availableAccounts: {
          douyin: douyinAccountView().length ? douyinAccountView() : [{ id: 'default', name: '默认账号', nickname: '', note: '', enabled: true }],
          xhs: xhsAccountView().length ? xhsAccountView() : [{ id: 'default', name: '默认账号', nickname: '', note: '', enabled: true }],
          bilibili: bilibiliAccountView(),
        },
        knownChannels: knownChannelsList(config),
        accessUrls: accessUrls(ctx.W),
      });
      return true;
    }
    if (!requireMethod(req, res, ['GET', 'POST'])) return true;
    if (!requireJsonContentType(req, res)) return true;
    const a = await readJson(req);
    try {
      const out = a.action === 'provision' ? provisionGroupAndSave(a) : a.action === 'toggle-platform' ? toggleGroupPlatformAndSave(a) : saveGroups(a);
      invalidateGatewayCache();
      send(res, 200, out);
    } catch (e) {
      send(res, e instanceof InvalidGroups ? 400 : 500, { error: e instanceof InvalidGroups ? e.message : '保存矩阵分组失败' });
    }
    return true;
  }

  if (u.pathname === '/api/integrations' && req.method === 'GET') {
    send(res, 200, integrations(ctx.W));
    return true;
  }

  if (u.pathname === '/api/integrations/feishu' && req.method === 'POST') {
    const a = await readJson(req);
    await withConfigRollback(
      res,
      () => {
        applyFeishuPatch(config, { webhook: String(a.webhook ?? ''), login: a.login === true });
        saveConfig(config);
        ctx.syncW();
        send(res, 200, { feishu: integrations(ctx.W).feishu });
      },
      (e) => send(res, /先填 webhook/.test(e.message) ? 400 : 500, { error: /先填 webhook/.test(e.message) ? e.message : '写配置失败：' + e.message }),
    );
    return true;
  }

  if (u.pathname === '/api/integrations/site' && req.method === 'POST') {
    const a = await readJson(req);
    await withConfigRollback(
      res,
      () => {
        applySitePatch(config, { enabled: a.enabled === undefined ? undefined : a.enabled === true, name: a.name, base: a.base, adminPath: a.adminPath, coursesApi: a.coursesApi, dashboardApi: a.dashboardApi, coursePath: a.coursePath, logo: a.logo });
        saveConfig(config);
        refreshSite();
        send(res, 200, { site: integrations(ctx.W).site });
      },
      (e) => {
        const msg = e.message || '';
        send(res, /先填站点地址/.test(msg) ? 400 : 500, { error: /先填站点地址/.test(msg) ? msg : ('写配置失败：' + msg) });
      },
    );
    return true;
  }

  if (u.pathname === '/api/integrations/feishu/test' && req.method === 'POST') {
    const a = await readJson(req);
    const r = await testFeishu(a.webhook === undefined ? config.feishuWebhook : String(a.webhook).trim());
    setMeta('integrations.feishu.lastTest', JSON.stringify({ ...r, ts: new Date().toISOString() }));
    send(res, 200, r);
    return true;
  }

  if (u.pathname === '/api/integrations/site/test' && req.method === 'POST') {
    const a = await readJson(req);
    const r = await testSite({ base: a.base, adminPath: a.adminPath, coursesApi: a.coursesApi, dashboardApi: a.dashboardApi });
    setMeta('integrations.site.lastTest', JSON.stringify({ ...r, ts: new Date().toISOString() }));
    send(res, 200, r);
    return true;
  }

  if (u.pathname === '/api/trends/settings' && req.method === 'POST') {
    if (!requireJsonContentType(req, res)) return true;
    const a = await readJson(req);
    const checked = validateTrendSettings(a);
    if (!checked.ok) { send(res, 400, { error: checked.error }); return true; }
    await withConfigRollback(res, () => {
      config.trendRadar = { ...(config.trendRadar || {}), ...checked.settings };
      saveConfig(config);
      send(res, 200, { ok: true });
    });
    return true;
  }

  if (u.pathname === '/api/traffic-alerts') {
    const view = () => ({ config: trafficAlertConfig(), basis: trafficAlertBasis(), current: detectTrafficAlerts().incidents.map(x => ({ rule: x.rule, target: x.target, message: x.message })) });
    if (req.method === 'GET') { send(res, 200, view()); return true; }
    if (!requireMethod(req, res, ['GET', 'POST'])) return true;
    if (!requireJsonContentType(req, res)) return true;
    const a = await readJson(req), checked = validateTrafficAlertConfig(a);
    if (!checked.ok) { send(res, 400, { error: checked.error }); return true; }
    await withConfigRollback(res, () => {
      config.trafficAlerts = checked.config;
      saveConfig(config);
      send(res, 200, { ok: true, ...view() });
    });
    return true;
  }

  if (u.pathname === '/api/platform-toggle' && req.method === 'POST') {
    let a;
    try { a = await readJson(req, { strict: true }); }
    catch { send(res, 400, { error: '请求格式不对' }); return true; }
    const id = a.platform, on = a.on !== false;
    if (!activePlatforms().includes(id)) { send(res, 400, { error: '平台不对' }); return true; }
    const cur = new Set(config.disabled || []);
    on ? cur.delete(id) : cur.add(id);
    config.disabled = [...cur].sort();
    try {
      if (fs.existsSync(CFG)) fs.copyFileSync(CFG, CFG + '.bak');
      fs.writeFileSync(CFG, JSON.stringify(config, null, 2) + '\n');
    } catch (e) {
      config.disabled = [...(new Set(JSON.parse(fs.readFileSync(CFG, 'utf8')).disabled || []))].sort();
      send(res, 500, { error: '写配置失败：' + e.message });
      return true;
    }
    invalidateGatewayCache();
    send(res, 200, { ok: true, disabled: config.disabled });
    return true;
  }

  return false;
}
