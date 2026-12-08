// 自动复刻流水线、对标盯梢、账号作品流量与热点雷达路由
import fs from 'node:fs';
import { db, getMeta } from './db.mjs';
import { config, CFG } from './feishu.mjs';
import { groupsOf } from './groups.mjs';
import { trendConfig, trendItems, trendStatus, collectTrends, poolList, poolAction, FETCH_EVERY_MIN } from './trends.mjs';
import { send, readJson, readRawBody, requireMethod, requireJsonContentType, sameOriginOk } from './http-utils.mjs';
import { loginSwitchConflict, spawnHubAction } from './web-views.mjs';

const MAX_ACTIONS_LOG = 32; // 来源：沿用原 web.mjs /api/account-traffic 保留最近 32 条已完成动作

export async function handleRemakeRoutes(req, res, u, ctx) {
  if (u.pathname === '/api/account-traffic') {
    const { accountTargets } = await import('./account-targets.mjs');
    let liveCfg;
    let targets;
    try {
      liveCfg = JSON.parse(fs.readFileSync(CFG, 'utf8'));
      targets = accountTargets(liveCfg);
    } catch { send(res, 400, { error: '账号配置无效' }); return true; }
    const direct = (process.env.HUB_DRIVER || liveCfg.driver || config.driver || 'direct') === 'direct';
    if (req.method === 'GET') {
      const { accountTrafficView } = await import('./account-traffic.mjs');
      const { computeTrafficAnalytics } = await import('./traffic-analytics.mjs');
      const { getTrafficAiView } = await import('./traffic-ai.mjs');
      const { trafficScheduleView } = await import('./traffic-schedule.mjs');
      const groups = groupsOf(liveCfg).filter(g => g.enabled && !g.removed).map(g => ({
        id: g.id, name: g.name, topic: g.topic, targetIds: g.targetIds,
      }));
      const groupId = u.searchParams.get('group') || 'all';
      send(res, 200, {
        ...accountTrafficView(db, targets.map(t => t.id)),
        accounts: targets.map(({ id, platform, name, accountId }) => ({ id, platform, name, accountId })),
        groups,
        direct,
        analytics: computeTrafficAnalytics(db, liveCfg, { groupId }),
        ai: getTrafficAiView(db),
        schedule: trafficScheduleView({ cfg: liveCfg }),
      });
      return true;
    }
    if (req.method !== 'POST') { send(res, 405, { error: '不支持的请求方法' }); return true; }
    if (!sameOriginOk(req)) { send(res, 403, { error: '不接受其他网站发起的操作' }); return true; }
    let a;
    try { a = await readJson(req, { strict: true }); } catch { send(res, 400, { error: '请求格式不对' }); return true; }
    if (!a || !['metricsAccounts', 'metricsLogin', 'trafficAnalyze', 'collectAudience'].includes(a.type)) { send(res, 400, { error: '不支持的操作' }); return true; }
    if (a.type === 'trafficAnalyze') {
      if (ctx.actions.some(x => !x.done && x.type === 'trafficAnalyze')) { send(res, 409, { error: 'AI 分析正在生成，请稍等' }); return true; }
      const rec = { type: a.type, label: '生成今日 Muse 流量总结', startedAt: new Date().toISOString(), done: false, ok: null, tail: '' };
      spawnHubAction(ctx.actions, rec, ['traffic-analyze', '--force'], { maxActions: MAX_ACTIONS_LOG });
      send(res, 200, { ok: true });
      return true;
    }
    if (a.type === 'collectAudience') {
      if (ctx.actions.some(x => !x.done && x.type !== 'mark')) { send(res, 409, { error: '上一个操作还在跑，等它结束' }); return true; }
      const rec = { type: a.type, label: '采集粉丝画像', startedAt: new Date().toISOString(), done: false, ok: null, tail: '' };
      spawnHubAction(ctx.actions, rec, ['audience'], { maxActions: MAX_ACTIONS_LOG });
      send(res, 200, { ok: true });
      return true;
    }
    const login = a.type === 'metricsLogin';
    const target = login && targets.find(t => (t.platform === 'bilibili' || t.platform === 'douyin' || t.platform === 'xhs') && t.id === a.id);
    if (login && (!direct || !target)) { send(res, 400, { error: '请在 direct 模式选择已启用的 B站、抖音或小红书账号' }); return true; }
    if (login && !a.force) {
      const conflict = loginSwitchConflict([target], ctx.actions);
      if (conflict) { send(res, 409, conflict); return true; }
    }
    if (!login && ctx.actions.some(x => !x.done && x.type !== 'mark')) { send(res, 409, { error: '上一个操作还在跑，等它结束' }); return true; }
    const rec = { type: a.type, label: login ? `打开账号登录页 · ${target.name}` : '采集账号作品', startedAt: new Date().toISOString(), done: false, ok: null, tail: '' };
    const argv = login ? ['metrics-login', target.id, ...(a.force ? ['--force'] : [])] : ['metrics-accounts'];
    spawnHubAction(ctx.actions, rec, argv, { maxActions: MAX_ACTIONS_LOG });
    send(res, 200, { ok: true });
    return true;
  }

  if (u.pathname === '/api/trends' && req.method === 'GET') {
    const c = trendConfig();
    send(res, 200, { config: { enabled: c.enabled, pushHours: c.pushHours, topics: c.topics }, everyMin: FETCH_EVERY_MIN, lastRun: getMeta('trend:lastRun') || '', sources: trendStatus(), items: trendItems({ all: u.searchParams.get('all') === '1' }), pool: poolList() });
    return true;
  }

  if (u.pathname.startsWith('/api/trends/') && req.method === 'POST') {
    if (!requireJsonContentType(req, res)) return true;
    const a = await readJson(req);
    if (u.pathname === '/api/trends/refresh') { send(res, 200, { ok: true, sources: await collectTrends() }); return true; }
    if (u.pathname === '/api/trends/pool') { const r = poolAction(a); send(res, r.ok ? 200 : 400, r); return true; }
    send(res, 404, { error: '没有这个操作' });
    return true;
  }

  if (u.pathname === '/api/autoremake/ref') {
    if (!requireMethod(req, res, 'POST')) return true;
    const R = await import('./autoremake.mjs');
    const id = Number(u.searchParams.get('id'));
    const name = u.searchParams.get('name') || '';
    const { tooBig, buffer } = await readRawBody(req, R.MAX_REF_BYTES);
    if (tooBig) { send(res, 413, { error: '单张参考图不能超过 10 MB' }); return true; }
    try {
      const ref = R.saveFeedbackRef(id, buffer, name);
      send(res, 200, { ok: true, ref: { id: ref.id, name: ref.name, mime: ref.mime, size: ref.size, url: ref.url } });
    } catch (e) { send(res, 400, { error: e.message }); }
    return true;
  }

  if (u.pathname === '/api/autoremake/ip-thumb') {
    if (!requireMethod(req, res, 'GET')) return true;
    const f = (await import('./autoremake.mjs')).characterPresetThumb(u.searchParams.get('id') || '');
    if (!f) { send(res, 404, ''); return true; }
    res.writeHead(200, { 'content-type': f.type, 'content-length': fs.statSync(f.file).size, 'cache-control': 'private, max-age=3600' });
    fs.createReadStream(f.file).pipe(res);
    return true;
  }

  if (u.pathname === '/api/autoremake/file') {
    const f = (await import('./autoremake.mjs')).taskFile(u.searchParams.get('id'), u.searchParams.get('f') || '', u.searchParams.get('ref') || '');
    if (!f) { send(res, 404, ''); return true; }
    const size = fs.statSync(f.file).size, m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    const cache = u.searchParams.get('v') ? 'private, max-age=86400' : 'no-store';
    if (m && f.type === 'video/mp4') {
      const a = m[1] ? +m[1] : 0, b = m[2] ? Math.min(+m[2], size - 1) : size - 1;
      res.writeHead(206, { 'content-type': f.type, 'content-range': `bytes ${a}-${b}/${size}`, 'accept-ranges': 'bytes', 'content-length': b - a + 1, 'cache-control': cache });
      fs.createReadStream(f.file, { start: a, end: b }).pipe(res);
      return true;
    }
    res.writeHead(200, { 'content-type': f.type, 'content-length': size, 'accept-ranges': 'bytes', 'cache-control': cache });
    fs.createReadStream(f.file).pipe(res);
    return true;
  }

  if (u.pathname === '/api/autoremake') {
    const R = await import('./autoremake.mjs');
    if (req.method === 'GET') { send(res, 200, await R.tasksViewAsync()); return true; }
    if (!requireMethod(req, res, ['GET', 'POST'])) return true;
    if (!requireJsonContentType(req, res)) return true;
    const a = await readJson(req);
    try {
      if (a.action === 'parse') {
        const info = await R.inspectRemakeInput(a.input || a.url || '');
        send(res, 200, { ok: true, ...info });
        return true;
      }
      if (a.action === 'create') {
        await R.refreshBridgeChannels();
        const t = R.createTask({
          url: a.url, rawInput: a.rawInput, title: a.title, platform: a.platform, postId: a.postId, owner: a.owner, stats: a.stats, why: a.why, lead: a.lead,
          group: a.group, sourceChannel: a.sourceChannel, source_channel: a.source_channel, channel: a.channel,
          sourceSession: a.sourceSession, source_session: a.source_session, session: a.session, topic: a.topic, topics: a.topics,
          reportChannel: a.reportChannel, reportSession: a.reportSession,
          deliveryMode: a.deliveryMode, delivery_mode: a.delivery_mode,
          characterPreset: a.characterPreset, character: a.character,
          changeTags: a.changeTags, note: a.note,
          ownerRole: a.ownerRole, ownerNote: a.ownerNote, assignments: a.assignments,
          notifyOwner: a.notifyOwner, rememberDefaults: a.rememberDefaults,
          newVersion: a.newVersion === true, versionLabel: a.versionLabel, versionNote: a.versionNote,
        }, { noRun: a.noRun === true, newVersion: a.newVersion === true });
        let report = t.report || null;
        if (t.dispatchJob) {
          const settled = await Promise.race([t.dispatchJob, new Promise(r => setTimeout(() => r(null), 5000))]);
          if (settled) report = settled;
        }
        send(res, 200, {
          ok: true, id: t.id, existed: !!t.existed, state: t.state || '',
          group: t.group || null, groupSource: t.groupSource || '', groupMatched: t.groupMatched || '',
          sourceChannel: t.sourceChannel || '', sourceSession: t.sourceSession || '',
          reportChannel: t.reportChannel || '', reportSession: t.reportSession || '',
          report, owner: t.owner || null, assignments: t.assignments || [],
          deliveryMode: t.deliveryMode || 'preview', characterPreset: t.characterPreset || '',
        });
        return true;
      }
      if (a.action === 'retry') {
        const resRetry = await R.retryTask(Number(a.id), {
          rerun: a.rerun !== false,
          redispatch: a.redispatch !== false,
          notifyOwner: a.notifyOwner !== false,
        });
        send(res, 200, resRetry);
        return true;
      }
      if (a.action === 'dispatch') {
        const report = await R.dispatchTaskNotification(Number(a.id), { kind: 'retry', notifyOwner: a.notifyOwner !== false });
        send(res, 200, { ok: true, report });
        return true;
      }
      if (a.action === 'assign') {
        const out = R.assignTask({
          id: Number(a.id),
          owner: a.owner,
          ownerRole: a.ownerRole,
          ownerNote: a.ownerNote,
          assignments: a.assignments,
          reportChannel: a.reportChannel,
          reportSession: a.reportSession,
        });
        send(res, 200, { ok: true, ...out });
        return true;
      }
      if (a.action === 'adopt') {
        await R.refreshBridgeChannels();
        const t = R.adoptTask(a.project || '', {
          title: a.title, versionLabel: a.versionLabel, versionNote: a.versionNote,
          sourceChannel: a.sourceChannel, source_channel: a.source_channel, channel: a.channel,
          sourceSession: a.sourceSession, source_session: a.source_session, session: a.session,
          topic: a.topic, topics: a.topics, group: a.group, lead: a.lead,
          state: a.state, detail: a.detail, outputs: a.outputs, autoGroup: a.autoGroup !== false,
        });
        send(res, 200, {
          ok: true, id: t.id, existed: !!t.existed, state: t.state || '', title: t.title || '',
          group: t.group || null, groupSource: t.groupSource || '', groupMatched: t.groupMatched || '',
          sourceChannel: t.sourceChannel || '', sourceSession: t.sourceSession || '',
        });
        return true;
      }
      if (a.action === 'register') {
        await R.refreshBridgeChannels();
        const t = R.registerRemake({
          name: a.name, url: a.url, sourceVideo: a.sourceVideo, video: a.video, hqVideo: a.hqVideo, cloudHq: a.cloudHq,
          cover: a.cover, compare: a.compare, qaSheet: a.qaSheet,
          title: a.title, versionLabel: a.versionLabel, versionNote: a.versionNote, why: a.why,
          platform: a.platform, postId: a.postId,
          sourceChannel: a.sourceChannel, source_channel: a.source_channel, channel: a.channel,
          sourceSession: a.sourceSession, source_session: a.source_session, session: a.session,
          topic: a.topic, topics: a.topics, group: a.group, lead: a.lead,
          workdir: a.workdir, projectFile: a.projectFile, state: a.state, detail: a.detail,
        });
        send(res, 200, {
          ok: true, id: t.id, existed: !!t.existed, state: t.state || '', title: t.title || '',
          group: t.group || null, groupSource: t.groupSource || '', groupMatched: t.groupMatched || '',
          sourceChannel: t.sourceChannel || '', sourceSession: t.sourceSession || '',
        });
        return true;
      }
      if (a.action === 'feedback') {
        const rev = await R.submitFeedback({ id: Number(a.id), stage: a.stage, shots: a.shots, comment: a.comment, refs: a.refs, assignee: a.assignee, by: a.by || '用户' });
        send(res, 200, { ok: true, revision: rev });
        return true;
      }
      if (a.action === 'revision_done') {
        const rev = R.updateRevisionResult({ id: Number(a.id), revId: a.revId, status: a.status, version: a.version, summary: a.summary, actor: a.actor, model: a.model });
        send(res, 200, { ok: true, revision: rev });
        return true;
      }
      const hasFeedback = !!String(a.comment || '').trim() || (Array.isArray(a.refs) && a.refs.length > 0);
      if (a.action === 'run') {
        if (hasFeedback) {
          const rev = await R.submitFeedback({ id: Number(a.id), stage: a.stage, shots: a.shots, comment: a.comment, refs: a.refs, assignee: a.assignee, by: a.by || '用户' });
          send(res, 200, { ok: true, revision: rev });
          return true;
        }
        R.start(Number(a.id)); send(res, 200, { ok: true }); return true;
      }
      if (a.action === 'redo' && R.STAGES.some(([k]) => k === a.stage)) {
        if (hasFeedback) {
          const rev = await R.submitFeedback({ id: Number(a.id), stage: a.stage, shots: a.shots, comment: a.comment, refs: a.refs, assignee: a.assignee, by: a.by || '用户' });
          send(res, 200, { ok: true, revision: rev });
          return true;
        }
        R.start(Number(a.id), ['--redo', a.stage]); send(res, 200, { ok: true }); return true;
      }
      if (a.action === 'confirm') { R.confirmPublish(Number(a.id)); send(res, 200, { ok: true }); return true; }
      if (a.action === 'mark') {
        const task = R.markTask(Number(a.id), { status: a.status ?? '', note: a.note ?? '', by: a.by || '用户' });
        send(res, 200, { ok: true, task });
        return true;
      }
      if (a.action === 'mark_batch') {
        const out = R.markTasksBatch(a.ids, { status: a.status ?? '', note: a.note ?? '', by: a.by || '用户' });
        send(res, 200, out);
        return true;
      }
      if (a.action === 'group') { const g = R.setGroup(Number(a.id), a.group ?? ''); send(res, 200, { ok: true, group: g?.id || null }); return true; }
    } catch (e) { send(res, 400, { error: e.message }); return true; }
    send(res, 400, { error: '不支持的操作' });
    return true;
  }

  if (u.pathname === '/api/benchmark/strip') {
    const f = (await import('./breakdown.mjs')).stripFile(u.searchParams.get('id'), u.searchParams.get('f') || '');
    send(res, f ? 200 : 404, f ? fs.readFileSync(f) : '', f ? 'image/jpeg' : undefined, f ? { 'cache-control': 'max-age=300' } : {});
    return true;
  }

  if (u.pathname === '/api/benchmark') {
    const B = await import('./benchmark.mjs');
    const K = await import('./breakdown.mjs');
    if (req.method === 'GET') { send(res, 200, { ...B.benchmarkView(), breakdowns: K.breakdownView(), remakeTopics: K.REMAKE_TOPICS }); return true; }
    if (!requireMethod(req, res, ['GET', 'POST'])) return true;
    if (!requireJsonContentType(req, res)) return true;
    const a = await readJson(req);
    try {
      if (a.action === 'add') { const acc = await B.addAccount(a.url); B.checkSoon([acc.id]).catch(() => {}); send(res, 200, { ok: true, account: acc }); return true; }
      if (a.action === 'remove') { send(res, 200, { ok: B.removeAccount(Number(a.id)) }); return true; }
      if (a.action === 'check') { B.checkSoon(null).catch(() => {}); send(res, 200, { ok: true }); return true; }
      if (a.action === 'save') { B.startSave(String(a.platform), String(a.postId)); send(res, 200, { ok: true }); return true; }
      if (a.action === 'login' && B.LOGIN_URLS[a.platform]) {
        if (!a.force) {
          const conflict = loginSwitchConflict([a.platform], ctx.actions);
          if (conflict) { send(res, 409, conflict); return true; }
        }
        await B.openLogin(a.platform, { force: !!a.force });
        send(res, 200, { ok: true });
        return true;
      }
      if (a.action === 'breakdown') { const r = K.startBreakdown(String(a.url || '')); send(res, 200, { ok: true, id: r.id }); return true; }
      if (a.action === 'remake') { K.startRemake(Number(a.id), String(a.topic || '')); send(res, 200, { ok: true }); return true; }
    } catch (e) {
      if (e?.code === 'CCBAG_BUSY') { send(res, 409, { code: e.code, currentAccount: e.currentAccount, targetAccount: e.targetAccount, jobs: e.jobs, error: e.message }); return true; }
      send(res, 400, { error: e.message });
      return true;
    }
    send(res, 400, { error: '不支持的操作' });
    return true;
  }

  return false;
}
