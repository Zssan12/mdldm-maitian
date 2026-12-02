import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { fetchNewapiOverview, readNewapiConfig } = await import('../src/newapi-status.mjs');

const NOW = Date.parse('2026-12-02T17:30:00+11:00');

test('未配置中转站凭据时优雅降级且不编数、不泄露路径', async () => {
  const emptyFile = path.join(os.tmpdir(), `no-zzzxx-${Date.now()}.env`);
  const out = await fetchNewapiOverview({}, { envFile: emptyFile, env: {}, now: NOW });
  assert.equal(out.configured, false);
  assert.equal(out.ok, false);
  assert.equal(out.alert, false);
  assert.equal(out.baseUrl, 'https://zzzxx.online');
  assert.equal(out.consoleUrl, 'https://zzzxx.online/dashboard/overview');
  assert.equal(out.profitUrl, 'https://zzzxx.online/dashboard/profit');
  assert.equal(out.channelsUrl, 'https://zzzxx.online/channels');
  assert.equal(out.concurrency, null);
  assert.equal(out.hourStats, null);
  assert.equal(out.profit, null);
  assert.equal(out.channels, null);
  assert.doesNotMatch(JSON.stringify(out), /no-zzzxx/);
});

test('readNewapiConfig 忽略通用 BASE_URL / API_KEY 并校验非回环 HTTPS', async () => {
  const cfg = readNewapiConfig({}, {
    envFile: '',
    env: { BASE_URL: 'https://evil.example.com', API_KEY: 'other_service_key' },
  });
  assert.equal(cfg.configured, false);
  assert.equal(cfg.accessToken, '');
  assert.equal(cfg.baseUrl, 'https://zzzxx.online');

  const badHttp = await fetchNewapiOverview({}, {
    envFile: '',
    env: { ZZZXX_BASE_URL: 'http://zzzxx.online', ZZZXX_ACCESS_TOKEN: 'nap_test_123' },
    now: NOW,
    fetchFn: async () => { throw new Error('must not fetch plain http remote'); },
  });
  assert.equal(badHttp.ok, false);
  assert.equal(badHttp.alert, true);
  assert.match(badHttp.error, /HTTPS/);
  assert.doesNotMatch(JSON.stringify(badHttp), /nap_test_123/);
});

test('完整只读拉取：单枚只读 PAT 覆盖并发、近1小时请求与报错率、盈利(exclude_self=true)、渠道分页与异常标红，且凭据绝不进返回体', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'na-env-'));
  const envFile = path.join(tmpDir, 'zzzxx-readonly.env');
  const secretPat = 'nap_super_secret_readonly_12345';
  fs.writeFileSync(envFile, `ZZZXX_BASE_URL="https://zzzxx.online/"\nZZZXX_ACCESS_TOKEN=${secretPat}\n`);

  const seenUrls = [];
  const fetchFn = async (url, init = {}) => {
    seenUrls.push({ url, auth: init.headers?.authorization || '' });
    const u = new URL(url);
    if (u.pathname === '/api/status') {
      return new Response(JSON.stringify({ success: true, data: { quota_per_unit: 500000, version: 'v1.0.0-z', system_name: 'Z' } }), { status: 200 });
    }
    if (u.pathname === '/api/dashboard/concurrency') {
      assert.equal(init.headers?.authorization, `Bearer ${secretPat}`);
      return new Response(JSON.stringify({ success: true, data: { scope: 'global', audience: 'all', sampled_at: 1764657000, total: 7, items: [{ channel_id: 14, current: 5 }, { channel_id: 26, current: 2 }] } }), { status: 200 });
    }
    if (u.pathname === '/api/log/') {
      const t = u.searchParams.get('type');
      return new Response(JSON.stringify({ success: true, data: { total: t === '2' ? 80 : 20, items: [] } }), { status: 200 });
    }
    if (u.pathname === '/api/log/stat') {
      return new Response(JSON.stringify({ success: true, data: { quota: 1250000, rpm: 12, tpm: 45000 } }), { status: 200 });
    }
    if (u.pathname === '/api/log/profit') {
      assert.equal(u.searchParams.get('window'), '24h');
      assert.equal(u.searchParams.get('exclude_self'), 'true');
      assert.equal(init.headers?.authorization, `Bearer ${secretPat}`);
      return new Response(JSON.stringify({
        success: true,
        data: {
          exclude_self: true,
          excluded_requests: 15,
          self_requests: 15,
          summary: {
            requests: 200,
            revenue: 5000000,
            cost: 1500000,
            profit: 3500000,
            margin_rate: 0.7,
            coverage_rate: 0.95,
            unknown_costs: 2,
            errors: 4,
          },
        },
      }), { status: 200 });
    }
    if (u.pathname === '/api/channel/') {
      const p = Number(u.searchParams.get('p') || '1');
      if (p === 1) {
        const bulk = Array.from({ length: 100 }, (_, i) => ({
          id: i + 1,
          name: i + 1 === 14 ? '主线渠道-A' : i + 1 === 26 ? '备用渠道-B' : `渠道-${i + 1}`,
          group: 'default',
          status: i + 1 === 99 ? 3 : 1,
          other_info: i + 1 === 99 ? JSON.stringify({ status_reason: 'HTTP 503 上游不可用' }) : '{}',
          response_time: 420,
        }));
        return new Response(JSON.stringify({ success: true, data: { items: bulk, total: 101, page: 1, page_size: 100 } }), { status: 200 });
      }
      return new Response(JSON.stringify({
        success: true,
        data: { items: [{ id: 101, name: '停用测试渠道', group: 'vip', status: 2, other_info: '{}' }], total: 101, page: 2, page_size: 100 },
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ success: false, message: 'unexpected' }), { status: 404 });
  };

  try {
    const out = await fetchNewapiOverview({}, { envFile, env: {}, now: NOW, fetchFn });
    assert.equal(out.configured, true);
    assert.equal(out.ok, true);
    assert.equal(out.alert, true);
    assert.equal(out.version, 'v1.0.0-z');
    assert.equal(out.concurrency.total, 7);
    assert.equal(out.concurrency.items[0].channelName, '主线渠道-A');
    assert.equal(out.concurrency.items[1].channelName, '备用渠道-B');
    assert.equal(out.hourStats.totalRequests, 100);
    assert.equal(out.hourStats.errorRequests, 20);
    assert.equal(out.hourStats.errorRate, 0.2);
    assert.equal(out.hourStats.errorSpike, true);
    assert.equal(out.hourStats.rpm, 12);
    assert.equal(out.hourStats.usedUsd, 2.5);
    assert.equal(out.profit.mode, 'profit');
    assert.equal(out.profit.excludeSelf, true);
    assert.equal(out.profit.excludedRequests, 15);
    assert.equal(out.profit.revenueUsd, 10);
    assert.equal(out.profit.costUsd, 3);
    assert.equal(out.profit.profitUsd, 7);
    assert.equal(out.profit.marginRate, 0.7);
    assert.equal(out.channels.total, 101);
    assert.equal(out.channels.enabled, 99);
    assert.equal(out.channels.autoDisabled, 1);
    assert.equal(out.channels.manualDisabled, 1);
    assert.equal(out.channels.issues[0].id, 99);
    assert.equal(out.channels.issues[0].reason, 'HTTP 503 上游不可用');
    assert.ok(out.alerts.some(a => a.includes('自动禁用')));
    assert.ok(out.alerts.some(a => a.includes('报错率 20.0%')));

    const serialized = JSON.stringify(out);
    assert.doesNotMatch(serialized, new RegExp(secretPat));
    assert.doesNotMatch(serialized, /zzzxx-readonly\.env/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('部分接口失败时优雅降级不编数，其余指标正常展示', async () => {
  const pat = 'nap_partial_err';
  const fetchFn = async (url) => {
    const u = new URL(url);
    if (u.pathname === '/api/status') return new Response(JSON.stringify({ success: true, data: { quota_per_unit: 500000 } }), { status: 200 });
    if (u.pathname === '/api/dashboard/concurrency') return new Response(JSON.stringify({ success: true, data: { total: 1, items: [] } }), { status: 200 });
    if (u.pathname === '/api/log/') return new Response(JSON.stringify({ success: true, data: { total: u.searchParams.get('type') === '2' ? 10 : 0, items: [] } }), { status: 200 });
    if (u.pathname === '/api/log/stat') return new Response(JSON.stringify({ success: true, data: { quota: 500000, rpm: 1, tpm: 500 } }), { status: 200 });
    if (u.pathname === '/api/log/profit') {
      return new Response(JSON.stringify({ success: false, code: 'ACCESS_TOKEN_SCOPE_DENIED', message: 'missing log:read' }), { status: 403 });
    }
    if (u.pathname === '/api/channel/') return new Response(JSON.stringify({ success: true, data: { items: [{ id: 1, name: 'C1', status: 1, group: 'default' }], total: 1 } }), { status: 200 });
    return new Response('{}', { status: 404 });
  };

  const out = await fetchNewapiOverview({}, { envFile: '', env: { ZZZXX_ACCESS_TOKEN: pat }, now: NOW, fetchFn });
  assert.equal(out.ok, true);
  assert.equal(out.alert, true);
  assert.match(out.profit.error, /盈利概况读不到/);
  assert.equal(out.profit.profitUsd, undefined);
  assert.equal(out.concurrency.total, 1);
  assert.equal(out.channels.enabled, 1);
  assert.doesNotMatch(JSON.stringify(out), new RegExp(pat));
});

test('home.html 中转站运行概况卡片正确渲染未接入、正常盈利与异常标红状态', () => {
  const html = fs.readFileSync(path.join(ROOT, 'src/web/home.html'), 'utf8');
  const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)].map(m => m[1]).join('\n');
  const mtJs = fs.readFileSync(path.join(ROOT, 'src/web/mt.js'), 'utf8');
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
  vm.runInContext(mtJs + '\n' + scripts, ctx);

  const unconfigured = ctx.newapiSection({
    configured: false,
    consoleUrl: 'https://zzzxx.online/dashboard/overview',
    profitUrl: 'https://zzzxx.online/dashboard/profit',
    channelsUrl: 'https://zzzxx.online/channels',
  });
  assert.match(unconfigured, /未接入/);
  assert.match(unconfigured, /中转站后台 ↗/);
  assert.doesNotMatch(unconfigured, /panel mc na-card red/);

  const alertHtml = ctx.newapiSection({
    configured: true,
    ok: true,
    alert: true,
    alerts: ['1 个渠道被自动禁用', '近 1 小时报错率 20.0%（20/100）'],
    systemName: 'Z',
    version: 'v1.0.0-z',
    at: new Date(NOW).toISOString(),
    consoleUrl: 'https://zzzxx.online/dashboard/overview',
    profitUrl: 'https://zzzxx.online/dashboard/profit',
    channelsUrl: 'https://zzzxx.online/channels',
    concurrency: { total: 6, scope: 'global', items: [{ channelId: 14, channelName: '主线A', current: 6 }] },
    hourStats: { totalRequests: 100, errorRequests: 20, errorRate: 0.2, errorSpike: true, rpm: 15, tpm: 9000, usedUsd: 2.5 },
    profit: { mode: 'profit', excludeSelf: true, excludedRequests: 4, requests: 96, revenueUsd: 10, costUsd: 3, profitUsd: 7, marginRate: 0.7, unknownCosts: 0, loss: false },
    channels: { total: 10, enabled: 9, autoDisabled: 1, manualDisabled: 0, coolingSupported: false, issues: [{ id: 9, name: '故障渠道', group: 'default', status: 3, reason: '503' }] },
  });
  assert.match(alertHtml, /panel mc na-card red/);
  assert.match(alertHtml, /报错飙升/);
  assert.match(alertHtml, /1 自动禁用/);
  assert.match(alertHtml, /\+\$7\.00/);
  assert.match(alertHtml, /70\.0%/);
  assert.match(alertHtml, /已排除自己 4 次/);
  assert.match(alertHtml, /主线A/);
  assert.match(alertHtml, /故障渠道/);
});
