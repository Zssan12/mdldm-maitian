import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import {
  parseBridgeRolesConfig,
  parseAntigravityQuotaSummary,
  parseAgyProcessList,
  parseLsofLoopbackPorts,
  parseClaudeUsageText,
  parseClaudeResetTime,
  parseCursorUsage,
  parseCodexUsage,
  resolveRoleQuotas,
  resetRoleQuotaCacheForTest,
  ROLE_QUOTA_RETRY_MS,
  ROLE_QUOTA_STALE_MS,
  ROLE_QUOTA_MAX_AGE_MS,
  ROLE_QUOTA_FAIL_AFTER,
} from '../src/role-quota.mjs';

function memStore() {
  const map = new Map();
  return { get: (k) => map.get(k), set: (k, v) => map.set(k, String(v)), map };
}

test('parseBridgeRolesConfig 解析六角色配置但不保留密钥', () => {
  const toml = `
[[projects]]
  name = "cjiang"
  [projects.agent]
    type = "claudecode"
    [projects.agent.options]
      cmd = "/usr/local/bin/claude"
      provider = "claude-official-opus-5-5"
    [[projects.agent.providers]]
      name = "umapis"
      api_key = "sk-secret"
      base_url = "https://sub.example.com"
    [[projects.agent.providers]]
      name = "claude-official-opus-5-5"
      model = "claude-opus-5-5"

[[projects]]
  name = "cursor"
  [projects.agent]
    type = "acp"
    [projects.agent.options]
      auth_method = "cursor_login"
      model = "grok-4.7[context=256k]"
`;
  const roles = parseBridgeRolesConfig(toml);
  assert.equal(roles.cjiang.agentType, 'claudecode');
  assert.equal(roles.cjiang.options.provider, 'claude-official-opus-5-5');
  assert.equal(roles.cjiang.providers[0].hasKey, true);
  assert.equal(roles.cjiang.providers[0].hasBaseUrl, true);
  assert.equal(roles.cjiang.providers[1].hasKey, false);
  assert.equal(JSON.stringify(roles).includes('sk-secret'), false);
  assert.equal(roles.cursor.options.auth_method, 'cursor_login');
});

test('parseAntigravityQuotaSummary 按模型选分组并输出 5h 与 周', () => {
  const now = Date.parse('2026-11-30T02:00:00Z');
  const payload = {
    response: {
      groups: [
        {
          displayName: 'Gemini Models',
          buckets: [
            { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.905, resetTime: '2026-12-06T15:25:50Z' },
            { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.846, resetTime: '2026-11-30T05:00:59Z' },
            { bucketId: 'gemini-argon-5h', window: '5h', remainingFraction: 0.5, resetTime: '2026-11-30T05:00:59Z' },
          ],
        },
        {
          displayName: 'Claude and GPT models',
          buckets: [
            { bucketId: '3p-5h', window: '5h', remainingFraction: 1, resetTime: '' },
          ],
        },
      ],
    },
  };
  const w = parseAntigravityQuotaSummary(payload, 'gemini-4-neon-high', now);
  assert.deepEqual(w.map(x => [x.label, x.left]), [['5h', 85], ['周', 91]]);
  assert.equal(w[0].resetIn, Math.round((Date.parse('2026-11-30T05:00:59Z') - now) / 1000));

  const argon = parseAntigravityQuotaSummary(payload, 'gemini-4-argon-high', now);
  assert.deepEqual(argon.map(x => [x.label, x.left]), [['5h', 50]]);

  const third = parseAntigravityQuotaSummary(payload, 'claude-opus-5-5', now);
  assert.deepEqual(third.map(x => [x.label, x.left]), [['5h', 100]]);
});

test('parseAgyProcessList 与 parseLsofLoopbackPorts 精确识别 agy 监听口', () => {
  const ps = `
  100 zsh
  32598 /Users/x/.local/libexec/agy --model gemini-4-neon-high --csrf_token=abcd1234
  39994 /Users/x/.local/libexec/agy --model gemini-4-hydrogen-high --csrf_token=efgh5678
  `;
  const procs = parseAgyProcessList(ps, 'gemini-4-hydrogen-high');
  assert.equal(procs[0].pid, '39994');
  assert.equal(procs[0].token, 'efgh5678');

  const lsof = 'p39994\nf12\nn127.0.0.1:52388\nn[::1]:52389\nn*:9999\n';
  assert.deepEqual(parseLsofLoopbackPorts(lsof), [52388, 52389]);
});

test('parseClaudeUsageText 与 parseClaudeResetTime 准确解析 /usage 输出', () => {
  const now = Date.parse('2026-11-30T02:13:00Z');
  const screen = `
  Claude Code v2.1.329
  Current session
  █                                                  2% used
  Resets 6pm (Australia/Sydney)
  Current week (all models)
  ████████████                                       24% used
  Resets Dec 6 at 2pm (Australia/Sydney)
  Extra usage
  `;
  const w = parseClaudeUsageText(screen, now);
  assert.deepEqual(w.map(x => [x.label, x.left]), [['5h', 98], ['周', 76]]);
  assert.ok(w[0].resetIn > 0 && w[0].resetIn <= 6 * 3600);
  assert.ok(w[1].resetIn > 5 * 86400);

  const t = parseClaudeResetTime('6pm (Australia/Sydney)', now);
  assert.ok(t > now);
});

test('parseCursorUsage 按模型匹配 Auto 或 API 桶', () => {
  const now = Date.parse('2026-11-30T02:00:00Z');
  const payload = {
    billingCycleEnd: String(now + 3600_000),
    autoBucketModels: ['default', 'grok-4.7'],
    planUsage: { autoPercentUsed: 100, apiPercentUsed: 15.6 },
  };
  const autoW = parseCursorUsage(payload, 'grok-4.7[context=256k]', now);
  assert.deepEqual(autoW.map(x => [x.label, x.left, x.resetIn]), [['Auto', 0, 3600]]);
  const apiW = parseCursorUsage(payload, 'claude-sonnet-4', now);
  assert.deepEqual(apiW.map(x => [x.label, x.left]), [['API', 84]]);
});

test('parseCodexUsage 解析 Codex 双窗口剩余额度', () => {
  const now = Date.parse('2026-11-30T02:00:00Z');
  const w = parseCodexUsage({
    rate_limit: {
      primary_window: { used_percent: 25, limit_window_seconds: 18000, reset_after_seconds: 1200 },
      secondary_window: { used_percent: 40, limit_window_seconds: 604800, reset_after_seconds: 86400 },
    },
  }, now);
  assert.deepEqual(w.map(x => [x.label, x.left, x.resetIn]), [['5h', 75, 1200], ['周', 60, 86400]]);
});

test('resolveRoleQuotas 正常查询 -> 暂时查不到沿用上次值 -> 一直有问题再报错 -> 恢复', async () => {
  resetRoleQuotaCacheForTest();
  const store = memStore();
  let mode = 'ok';
  let calls = 0;
  const roleList = [
    { name: 'gjiang', agent_type: 'antigravity', model: 'gemini-4-neon-high' },
    { name: 'deep', agent_type: 'acp', model: '' },
  ];
  const tmpCfg = path.join(os.tmpdir(), `rq-cfg-${Date.now()}.toml`);
  fs.writeFileSync(tmpCfg, `
[[projects]]
  name = "gjiang"
  [projects.agent]
    type = "antigravity"
[[projects]]
  name = "deep"
  [projects.agent]
    type = "acp"
`);
  const probeRole = async (r) => {
    calls++;
    if (mode === 'ok') {
      return { supported: true, windows: [{ label: '5h', left: 88, resetIn: 3600, resetAt: new Date(t0 + 3600_000).toISOString() }] };
    }
    throw new Error('临时超时');
  };

  let t0 = 1_796_000_000_000;
  // 1. 首次成功查到
  const r1 = await resolveRoleQuotas(roleList, { bridgeConfig: tmpCfg, now: t0, probeRole, store, waitAll: true });
  assert.equal(r1.gjiang.quotaStatus, 'ok');
  assert.equal(r1.gjiang.quotaStale, false);
  assert.equal(r1.gjiang.windows[0].left, 88);
  assert.equal(r1.deep.quotaStatus, 'unsupported');

  // 2. 第 1 次暂时失败（过 65 秒刷新）-> 沿用上次查到的 88%，不报错
  mode = 'fail';
  t0 += ROLE_QUOTA_STALE_MS + 5000;
  const r2 = await resolveRoleQuotas(roleList, { bridgeConfig: tmpCfg, now: t0, probeRole, store, waitAll: true });
  assert.equal(r2.gjiang.quotaStatus, 'cached');
  assert.equal(r2.gjiang.quotaStale, true);
  assert.equal(r2.gjiang.quotaError, '');
  assert.equal(r2.gjiang.windows[0].left, 88);
  assert.equal(r2.gjiang.windows[0].resetIn, 3600 - 65);

  // 3. 第 2 次暂时失败（再过 35 秒重试）-> 仍沿用上次值
  t0 += ROLE_QUOTA_RETRY_MS + 5000;
  const r3 = await resolveRoleQuotas(roleList, { bridgeConfig: tmpCfg, now: t0, probeRole, store, waitAll: true });
  assert.equal(r3.gjiang.quotaStatus, 'cached');
  assert.equal(r3.gjiang.quotaFailStreak, 2);
  assert.equal(r3.gjiang.windows[0].left, 88);

  // 4. 第 3 次连续失败（达到 ROLE_QUOTA_FAIL_AFTER）-> 正式转为报错
  t0 += ROLE_QUOTA_RETRY_MS + 5000;
  const r4 = await resolveRoleQuotas(roleList, { bridgeConfig: tmpCfg, now: t0, probeRole, store, waitAll: true });
  assert.equal(r4.gjiang.quotaFailStreak, ROLE_QUOTA_FAIL_AFTER);
  assert.equal(r4.gjiang.quotaStatus, 'error');
  assert.equal(r4.gjiang.windows.length, 0);
  assert.match(r4.gjiang.quotaError, /临时超时/);

  // 5. 恢复正常 -> 立即回到 ok 并清空错误
  mode = 'ok';
  t0 += ROLE_QUOTA_RETRY_MS + 5000;
  const r5 = await resolveRoleQuotas(roleList, { bridgeConfig: tmpCfg, now: t0, probeRole, store, waitAll: true });
  assert.equal(r5.gjiang.quotaStatus, 'ok');
  assert.equal(r5.gjiang.quotaStale, false);
  assert.equal(r5.gjiang.quotaError, '');
  assert.equal(r5.gjiang.windows[0].left, 88);

  // 6. 仅失败 1 次但缓存已超过 ROLE_QUOTA_MAX_AGE_MS（30 分钟）-> 不再沿用过久旧值，报错
  mode = 'fail';
  t0 += ROLE_QUOTA_MAX_AGE_MS + 1000;
  const r6 = await resolveRoleQuotas(roleList, { bridgeConfig: tmpCfg, now: t0, probeRole, store, waitAll: true });
  assert.equal(r6.gjiang.quotaStatus, 'error');
  assert.equal(r6.gjiang.windows.length, 0);
  assert.ok(calls >= 6);

  fs.unlinkSync(tmpCfg);
});

test('home.html AI 订阅额度整合角色并改用 5h/周双横条（无圆圈），机器默认收起且先显前 3 台与 Raksmart', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const html = fs.readFileSync(path.join(root, 'src/web/home.html'), 'utf8');
  const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)].map(m => m[1]).join('\n');
  const mtJs = fs.readFileSync(path.join(root, 'src/web/mt.js'), 'utf8');
  const opsJs = fs.readFileSync(path.join(root, 'src/web/ops.js'), 'utf8');
  const ctx = vm.createContext({
    console, Date, Math, Array, Object, Number, String, Boolean, JSON, Intl,
    setInterval() {}, clearInterval() {}, addEventListener() {},
    fetch: () => new Promise(() => {}),
    api: () => new Promise(() => {}),
    topbar: () => '',
    museInviteBtn: () => '',
    location: { search: '', hash: '' },
    document: {
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
      createElement() { return { className: '', innerHTML: '', addEventListener() {}, querySelector() { return { addEventListener() {} }; }, querySelectorAll() { return []; } }; },
    },
  });
  vm.runInContext(mtJs + '\n' + opsJs + '\n' + scripts, ctx);

  const nowIso = new Date().toISOString();
  const cachedIso = new Date(Date.now() - 120_000).toISOString();
  const rs = [
    { name: 'cjiang', display: 'C酱', model: 'claude-opus-5-5', online: true, busy: false, paused: false, task: '', windows: [{ label: '5h', left: 98, resetIn: 3600 }, { label: '周', left: 76, resetIn: 86400 }], quotaStatus: 'ok', quotaCachedAt: nowIso, quotaStale: false, quotaError: '', cooling: '', exhausted: false, lastAt: nowIso },
    { name: 'gjiang', display: '大豆包', model: 'gemini-4-hydrogen-high', online: true, busy: true, paused: false, task: '改代码', windows: [{ label: '5h', left: 82, resetIn: 7200 }, { label: '周', left: 61, resetIn: 172800 }], quotaStatus: 'cached', quotaCachedAt: cachedIso, quotaStale: true, quotaError: '', cooling: '', exhausted: false, lastAt: nowIso },
    { name: 'cursor', display: 'Cursor', model: 'grok-4.7', online: true, busy: false, paused: false, task: '', windows: [], quotaStatus: 'error', quotaCachedAt: '', quotaStale: false, quotaError: '接口连续 3 次超时', cooling: '', exhausted: false, lastAt: nowIso },
    { name: 'gge', display: 'G哥', model: 'xiao/gpt-6.1-sol', online: true, busy: true, paused: false, task: '看问题', windows: [], quotaStatus: 'unsupported', quotaCachedAt: '', quotaStale: false, quotaError: '', cooling: '', exhausted: false, lastAt: nowIso },
  ];

  const cardsHtml = ctx.quotaCards({ at: nowIso, colab: [], api: { usedUsd: 1 }, flow: null }, { servers: [] }, rs);
  const aiStart = cardsHtml.indexOf('AI 订阅额度');
  const aiEnd = cardsHtml.indexOf('服务器流量');
  const aiHtml = cardsHtml.slice(aiStart, aiEnd);
  assert.doesNotMatch(aiHtml, /class="ring|<svg/);
  assert.match(aiHtml, /C酱/);
  assert.match(aiHtml, /大豆包/);
  assert.match(aiHtml, /5h 额度/);
  assert.match(aiHtml, /周额度/);
  assert.match(aiHtml, /98%/);
  assert.match(aiHtml, /76%/);
  assert.match(aiHtml, /82%/);
  assert.match(aiHtml, /61%/);
  assert.match(aiHtml, /在忙/);
  assert.match(aiHtml, /1 个角色暂时查不到，沿用上次查到的额度/);
  assert.match(aiHtml, /Cursor 查额度持续失败/);
  assert.match(aiHtml, /G哥 的接口不报剩余额度/);

  const machines = [
    { name: 'Mac mini', kind: 'mac', online: true, cpu: 20, memUsed: 8e9, memTotal: 24e9, diskUsed: 100e9, diskTotal: 500e9 },
    { name: 'MacBook Pro', kind: 'mac', online: false, note: '睡了' },
    { name: '澳洲 Mac mini', kind: 'mac', online: true, cpu: 3, memUsed: 4e9, memTotal: 16e9, diskUsed: 50e9, diskTotal: 250e9 },
    { name: 'Win3060 笔记本', kind: 'win', online: true, memUsed: 12e9, memTotal: 32e9, diskUsed: 400e9, diskTotal: 900e9 },
    { name: 'Raksmart', kind: 'server', online: true, cpu: 5, memUsed: 1e9, memTotal: 4e9, diskUsed: 10e9, diskTotal: 50e9 },
    { name: 'Oracle 2核12G', kind: 'server', online: true, cpu: 1, memUsed: 1e9, memTotal: 12e9, diskUsed: 10e9, diskTotal: 50e9 },
  ];
  const collapsedHtml = ctx.machinesSectionHTML(machines, [], { id: 'sec-machines', open: false, showAll: false });
  assert.doesNotMatch(collapsedHtml, /<details[^>]*\bopen\b/);
  assert.match(collapsedHtml, /Mac mini/);
  assert.match(collapsedHtml, /MacBook Pro/);
  assert.match(collapsedHtml, /澳洲 Mac mini/);
  assert.match(collapsedHtml, /Raksmart/);
  assert.doesNotMatch(collapsedHtml, /Win3060 笔记本/);
  assert.doesNotMatch(collapsedHtml, /Oracle 2核12G/);
  assert.match(collapsedHtml, /展开其余 2 台机器/);

  const expandedAllHtml = ctx.machinesSectionHTML(machines, [], { id: 'sec-machines', open: true, showAll: true });
  assert.match(expandedAllHtml, /<details[^>]*\bopen\b/);
  assert.match(expandedAllHtml, /Win3060 笔记本/);
  assert.match(expandedAllHtml, /Oracle 2核12G/);
  assert.match(expandedAllHtml, /收起其余 2 台机器/);
});

