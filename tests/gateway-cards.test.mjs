import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.TZ = 'Asia/Shanghai';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-gw-cards-'));
process.env.MAITIAN_CONFIG = path.join(tmp, 'config.json');
process.env.MAITIAN_DB = path.join(tmp, 'hub.db');
fs.writeFileSync(process.env.MAITIAN_CONFIG, JSON.stringify({ web: { port: 0, key: 'test' }, rootPath: tmp }));

const { loginExpiries, closedLoginKeys, pushLoginExpiry, waitingForUser, monthUsed, todoData, progressData, flowCredits, parseFlowCredits, spendData, monthStartTick, EXPIRY_WARN_DAYS } = await import('../src/gateway-cards.mjs');
const { db, setMeta } = await import('../src/db.mjs');
test.after(() => { db.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

const NOW = Date.parse('2026-11-29T13:00:00+08:00');
const DAY = 864e5;
const cookies = {
  '/a': [{ host: '.douyin.com', name: 'sessionid', exp: NOW + 3 * DAY }, { host: '.google.com', name: 'SID', exp: NOW + 400 * DAY }, { host: '.jinritemai.com', name: 'sessionid', exp: NOW - DAY }],
  '/b': [{ host: '.bilibili.com', name: 'SESSDATA', exp: NOW - DAY }],
  '/c': [],
};
const profiles = [{ name: '借光', dir: '/a' }, { name: '号2', dir: '/b' }, { name: '号3', dir: '/c' }];
const read = async (d) => cookies[d];

test('登录凭证到期：按号和平台列出，快过期/已过期/正常三态，别的域名同名凭证不算', async () => {
  const rows = await loginExpiries({ profiles, now: NOW, readCookies: read });
  const by = Object.fromEntries(rows.map(r => [r.id, r]));
  assert.deepEqual(Object.keys(by).sort(), ['bilibili@号2', 'douyin@借光', 'google@借光']);
  assert.equal(by['douyin@借光'].state, 'soon');
  assert.equal(by['douyin@借光'].daysLeft, 3);
  assert.equal(by['bilibili@号2'].state, 'expired');
  assert.equal(by['google@借光'].state, 'ok');
  assert.ok(3 <= EXPIRY_WARN_DAYS);
  // 分组里关掉的平台号不提醒到期（兼容账号表 enabled:false 与分组 disabledPlatforms）
  const skip = closedLoginKeys({ bilibiliAccounts: [{ id: 'hao2', name: '号2', enabled: false }], douyinAccounts: [{ id: 'jieguang', name: 'jg', ccbagAccount: '借光' }] });
  assert.ok(skip.has('bilibili@号2'));
  assert.deepEqual((await loginExpiries({ profiles, now: NOW, readCookies: read, skip })).map(r => r.id).sort(), ['douyin@借光', 'google@借光']);

  const groupSkip = closedLoginKeys({
    douyinAccounts: [{ id: 'jieguang', name: '借光', ccbagAccount: '借光', enabled: true }],
    bilibiliAccounts: [{ id: 'hao2', name: '号2', enabled: true }],
    groups: [{ id: 'g2', name: '号2组', accounts: { bilibili: 'hao2' }, disabledPlatforms: ['bilibili'] }],
  });
  assert.deepEqual((await loginExpiries({ profiles, now: NOW, readCookies: read, skip: groupSkip })).map(r => r.id).sort(), ['douyin@借光', 'google@借光']);
});

test('快过期推送：变坏推一次、没变不重发、续上再推一次', async () => {
  const sent = [];
  const notifyFn = async (t) => { sent.push(t); };
  const row = { id: 'douyin@测试', name: '抖音 · 测试', state: 'soon', daysLeft: 3, expiresAt: new Date(NOW + 3 * DAY).toISOString() };
  await pushLoginExpiry([row], { now: NOW, notifyFn });
  await pushLoginExpiry([row], { now: NOW + 300e3, notifyFn });
  assert.equal(sent.length, 1);
  assert.match(sent[0], /快过期：抖音 · 测试\n还剩 3 天/);
  await pushLoginExpiry([{ ...row, state: 'ok', daysLeft: 60, expiresAt: new Date(NOW + 60 * DAY).toISOString() }], { now: NOW + 600e3, notifyFn });
  assert.equal(sent.length, 2);
  assert.match(sent[1], /续上了/);
  // 第一次见到就是正常的：只记状态，不推
  await pushLoginExpiry([{ ...row, id: 'x@y', state: 'ok' }], { now: NOW, notifyFn });
  assert.equal(sent.length, 2);
});

test('等你拍板：只认任务板里去向是用户的提问，待办里的不算', () => {
  const f = path.join(tmp, 'board.jsonl');
  fs.writeFileSync(f, [
    { id: 1366, short: 'Flow 舞蹈', wait_kind: 'user', ask: { title: '卡住了，换哪条路？', at: '2026-11-27T15:02:55Z', kind: '方向' }, post: 'https://discord.com/channels/1/2/2' },
    { id: 1421, short: '两轮未过', wait_kind: 'lead' },
    { id: 767, short: '待办', wait_kind: 'user', backlog: '11-14' },
  ].map(x => JSON.stringify(x)).join('\n') + '\n');
  const w = waitingForUser(f);
  assert.equal(w.length, 1);
  assert.equal(w[0].id, 1366);
  assert.equal(w[0].question, '卡住了，换哪条路？');
  assert.equal(waitingForUser(path.join(tmp, 'nope.jsonl')), null);
});

test('本月已用：逐次下降累加，回升不清零，换月重新起底，旧记录接着算', () => {
  assert.equal(monthUsed('colab:t', 300, NOW).used, 0);
  assert.equal(monthUsed('colab:t', 280.5, NOW + 3600e3).used, 19.5);
  assert.deepEqual(monthUsed('colab:t', 500, NOW + 7200e3), { used: 19.5, added: 219.5, since: new Date(NOW).toISOString() });
  assert.equal(monthUsed('colab:t', 450, NOW + 10800e3).used, 69.5);
  assert.equal(monthUsed('colab:t', 440, Date.parse('2026-12-01T10:00:00+08:00')).used, 0);
  setMeta('spendBase:colab:old:2026-11', JSON.stringify({ balance: 2493.9, at: '2026-11-01T00:00:00.000Z' }));
  assert.deepEqual(monthUsed('colab:old', 2493.75, NOW), { used: 0.15, added: 0, since: '2026-11-01T00:00:00.000Z' });
});

test('共用号按配置标出来，没配的不标', () => {
  const raw = JSON.stringify({ status: 'ok', profiles: [{ profile: 'p1', authenticated: true, credits: 10 }, { profile: 'p2', authenticated: true, credits: 10 }] });
  assert.deepEqual(parseFlowCredits(raw, NOW, ['flow:p1']).accounts.map(a => a.shared), [true, false]);
});

test('换月记起点：1 号读全了就不再读，没读全下轮再读，别的日子不读', async () => {
  const bad = { colab: [{ error: 'x' }], flow: { accounts: [] } }, ok = { colab: [{ balance: 1 }], flow: { accounts: [{ balance: 1 }] } };
  const first = Date.parse('2026-12-01T00:05:00+08:00');
  let n = 0; const read = (v) => async () => { n++; return v; };
  await monthStartTick([], { now: NOW, read: read(ok) });
  assert.equal(n, 0);
  await monthStartTick([], { now: first, read: read(bad) });
  await monthStartTick([], { now: first, read: read(ok) });
  await monthStartTick([], { now: first, read: read(ok) });
  assert.equal(n, 2);
});

test('要你动手：没登录/没确认的号、停用的不算；Muse 待登录列出', async () => {
  const t = await todoData({ platforms: [{ id: 'xhs', name: '小红书', state: 'out' }, { id: 'x', name: 'X', state: 'unknown' }, { id: 'yt', name: 'YouTube', state: 'out', disabled: true }, { id: 'b', name: 'B站', state: 'ok' }],
    museQuota: [{ label: 'Muse-1', loginState: 'ok' }, { slot: 2, label: 'Muse-2', loginState: 'not_logged_in', loginLabel: '未登录' }], boardFile: path.join(tmp, 'none') });
  assert.deepEqual(t.logins.map(x => x.id), ['xhs', 'x']);
  assert.deepEqual(t.muse.map(x => x.name), ['Muse-2']);
  // 带号位给「重新登录」按钮用；兜底链接落到系统页 Muse 区块，不落流量页（用户 11-29）
  assert.deepEqual(t.muse.map(x => [x.slot, x.href]), [[2, '/p#/system#muse-accounts']]);
  assert.equal(t.waiting, null);
});

test('片子进度：Colab 队列只列没跑完的', () => {
  const f = path.join(tmp, 'q.json');
  fs.writeFileSync(f, JSON.stringify({ tasks: { a: { task_id: 't-1', title: '渲染第1集', status: 'running', owner: 'C酱' }, b: { task_id: 't-2', title: '旧的', status: 'done' }, c: { task_id: 't-3', title: '第2集', status: 'queued' } } }));
  const p = progressData({ queueFile: f });
  assert.deepEqual(p.colabQueue.map(x => x.id), ['t-1', 't-3']);
  assert.deepEqual(p.pending, []);
  assert.equal(progressData({ queueFile: path.join(tmp, 'none.json') }).colabQueue, null);
});

test('Flow 积分：解析 gflow 余额与本月已用，失败或占锁时降级提示', async () => {
  const okJson = JSON.stringify({
    status: 'ok',
    profiles: [{ profile: 'zhaixinygpt', email: 'zhaixinygpt@gmail.com', authenticated: true, credits: 25002 }],
  });
  const first = await flowCredits(NOW, async () => ({ ok: true, stdout: okJson }));
  assert.equal(first.href, 'https://labs.google/fx/tools/flow');
  assert.equal(first.accounts.length, 1);
  assert.equal(first.accounts[0].balance, 25002);
  assert.equal(first.accounts[0].used, 0);

  const afterSpend = await flowCredits(NOW + 3600e3, async () => ({
    ok: true,
    stdout: JSON.stringify({ status: 'ok', profiles: [{ profile: 'zhaixinygpt', email: 'zhaixinygpt@gmail.com', authenticated: true, credits: 24984 }] }),
  }));
  assert.equal(afterSpend.accounts[0].balance, 24984);
  assert.equal(afterSpend.accounts[0].used, 18);

  const locked = await flowCredits(NOW, async () => ({
    ok: false,
    stdout: JSON.stringify({ status: 'fail', error: { class: 'ProfileLockedError', title: 'Profile is in use' } }),
  }));
  assert.match(locked.error, /正在生视频/);

  const authBad = parseFlowCredits(JSON.stringify({
    status: 'partial',
    profiles: [{ profile: 'zhaixinygpt', email: 'zhaixinygpt@gmail.com', authenticated: false, credits: null, error: 'aisandbox-pa authentication failed' }],
  }), NOW);
  assert.match(authBad.accounts[0].error, /authentication failed/);

  const timeoutErr = await flowCredits(NOW, async () => ({ ok: false, stdout: '' }));
  assert.match(timeoutErr.error, /读不到积分/);

  const sp = await spendData([], NOW + 7200e3, { readFlow: async () => ({ ok: true, stdout: okJson }) });
  assert.equal(sp.flow.accounts[0].balance, 25002);
});
