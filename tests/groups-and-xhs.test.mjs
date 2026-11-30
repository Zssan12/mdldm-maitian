import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import vm from 'node:vm';

import { xhsAccountsOf, xhsTargets } from '../src/xhs-accounts.mjs';
import { douyinTargets } from '../src/douyin-accounts.mjs';
import { getTargets } from '../src/targets.mjs';
import { accountTargets } from '../src/account-targets.mjs';
import { resolveBrowserProxyPlan } from '../src/proxy.mjs';
import { groupsOf, resolveGroup, groupTargetIds, applyGroupToPlatforms, planGroupProvision, buildGroupViews } from '../src/groups.mjs';

const ROOT = path.resolve(new URL('..', import.meta.url).pathname);

test('multi-platform accounts avoid port/profile collisions and route isolated XHS via domestic proxy', () => {
  const cfg = {
    chromePort: 9333,
    chromeProfile: '/tmp/mt-prof',
    proxy: { enabled: true, domesticPort: 7897, overseasPort: 17897, listenPort: 17898 },
    douyinAccounts: [{ id: 'jieguang', name: '借光' }, { id: 'hao2', name: '号2' }],
    xhsAccounts: [{ id: 'default', name: '借光' }, { id: 'hao2', name: '号2' }],
    bilibiliAccounts: [{ id: 'default', name: '借光' }, { id: 'hao2', name: '号2' }],
  };
  const targets = getTargets(cfg);
  const byId = new Map(targets.map(t => [t.id, t]));
  assert.ok(byId.has('douyin@jieguang'));
  assert.ok(byId.has('xhs'));
  assert.ok(byId.has('xhs@hao2'));
  assert.ok(byId.has('bilibili@hao2'));

  const iso = targets.filter(t => t.id.includes('@'));
  assert.equal(new Set(iso.map(t => t.chromePort)).size, iso.length);
  assert.equal(new Set(iso.map(t => t.chromeProfile)).size, iso.length);
  assert.ok(!iso.some(t => t.chromePort === 9333 || t.chromeProfile === '/tmp/mt-prof'));

  const xhsPlan = resolveBrowserProxyPlan(cfg.proxy, byId.get('xhs@hao2'), { chromePort: 9333, chromeProfile: '/tmp/mt-prof' });
  assert.equal(xhsPlan.mode, 'domestic');
  assert.equal(xhsPlan.port, 7897);

  assert.throws(() => xhsAccountsOf({ ...cfg, xhsAccounts: [{ id: 'hao2', name: '号2', chromePort: 9333 }] }), /冲突/);
  assert.equal(xhsTargets({ chromePort: 9333, chromeProfile: '/tmp/mt-prof' })[0].id, 'xhs');
});

test('groups validation, duplicate-account guard, applyGroupToPlatforms, and one-click provision', () => {
  const baseCfg = {
    chromePort: 9333,
    chromeProfile: '/tmp/mt-prof',
    douyinAccounts: [{ id: 'jieguang', name: '借光' }],
    xhsAccounts: [{ id: 'default', name: '借光' }],
    bilibiliAccounts: [{ id: 'default', name: '借光' }],
    groups: [
      { id: 'jieguang', name: '借光组', topic: '主矩阵', accounts: { douyin: 'jieguang', xhs: 'default', bilibili: 'default' } },
    ],
  };
  const gs = groupsOf(baseCfg);
  assert.equal(gs.length, 1);
  assert.deepEqual(groupTargetIds(baseCfg, 'jieguang'), ['douyin@jieguang', 'xhs', 'bilibili']);
  assert.equal(resolveGroup(baseCfg, '借光组').id, 'jieguang');

  // Provision second full matrix group
  const nextCfg = planGroupProvision(baseCfg, { id: 'tech', name: '科技组', topic: 'AI测评' });
  assert.equal(groupsOf(nextCfg).length, 2);
  assert.deepEqual(groupTargetIds(nextCfg, 'tech'), ['douyin@tech', 'xhs@tech', 'bilibili@tech']);

  // Duplicate binding across enabled groups must be rejected
  assert.throws(() => groupsOf({
    ...nextCfg,
    groups: [
      ...nextCfg.groups,
      { id: 'dup', name: '冲突组', accounts: { douyin: 'tech' } },
    ],
  }), /重复绑定/);

  // applyGroupToPlatforms remaps generic keys to group targets
  const mapped = applyGroupToPlatforms(nextCfg, { douyin: { title: 'a' }, xhs: { title: 'b' }, bilibili: { title: 'c' } }, 'tech');
  assert.deepEqual(Object.keys(mapped).sort(), ['bilibili@tech', 'douyin@tech', 'xhs@tech']);

  // 这组没开的平台（号在账号表里关了）：发片跳过，不落到别的号上
  const closed = { ...nextCfg, bilibiliAccounts: nextCfg.bilibiliAccounts.map(a => a.id === 'tech' ? { ...a, enabled: false } : a) };
  const part = applyGroupToPlatforms(closed, { douyin: { title: 'a' }, xhs: { title: 'b' }, bilibili: { title: 'c' } }, 'tech');
  assert.deepEqual(Object.keys(part).filter(k => !part[k].skip).sort(), ['douyin@tech', 'xhs@tech']);
  assert.equal(part.bilibili.skip, true);
  assert.deepEqual(groupTargetIds(closed, 'tech').sort(), ['douyin@tech', 'xhs@tech']);

  // 这组没绑某个平台的号：那个平台跳过，不落到默认号上
  const dyOnly = { ...nextCfg, groups: nextCfg.groups.map(g => g.id === 'tech' ? { ...g, accounts: { douyin: g.accounts.douyin } } : g) };
  const one = applyGroupToPlatforms(dyOnly, { douyin: { title: 'a' }, xhs: { title: 'b' }, bilibili: { title: 'c' } }, 'tech');
  assert.deepEqual(Object.keys(one).filter(k => !one[k].skip), ['douyin@tech']);
});

test('Web API & UI render matrix groups, xhs accounts, traffic filter, and /p?key redirect safely', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-grp-web-'));
  const cfgPath = path.join(tmp, 'config.json');
  const dbPath = path.join(tmp, 'hub.db');
  fs.mkdirSync(path.join(tmp, 'projects'), { recursive: true });

  const prevCfg = process.env.MAITIAN_CONFIG, prevDb = process.env.MAITIAN_DB;
  process.env.MAITIAN_CONFIG = cfgPath;
  process.env.MAITIAN_DB = dbPath;
  fs.writeFileSync(cfgPath, JSON.stringify({
    name: '麦田矩阵测试',
    web: { port: 0, key: 'grp-secret-key' },
    rootPath: path.join(tmp, 'projects'),
    chromeProfile: path.join(tmp, 'chrome-prof'),
    driver: 'direct',
    douyinAccounts: [{ id: 'jieguang', name: '借光', nickname: '借光', enabled: true }],
    xhsAccounts: [{ id: 'default', name: '借光', enabled: true }],
    bilibiliAccounts: [{ id: 'default', name: '借光', enabled: true }],
    groups: [
      { id: 'jieguang', name: '借光组', topic: '主内容', accounts: { douyin: 'jieguang', xhs: 'default', bilibili: 'default' } },
    ],
  }, null, 2));

  const { db, setMeta } = await import(`../src/db.mjs?t=${Date.now()}`);
  await import('../src/followers.mjs');
  const { startWeb } = await import(`../src/web.mjs?t=${Date.now()}`);
  setMeta('login:douyin@jieguang', 'ok');
  setMeta('loginNick:douyin@jieguang', '借光');

  const srv = startWeb();
  t.after(async () => {
    await new Promise(resolve => srv.close(resolve));
    db.close();
    if (prevCfg === undefined) delete process.env.MAITIAN_CONFIG; else process.env.MAITIAN_CONFIG = prevCfg;
    if (prevDb === undefined) delete process.env.MAITIAN_DB; else process.env.MAITIAN_DB = prevDb;
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  await once(srv, 'listening');
  const base = `http://127.0.0.1:${srv.address().port}`;
  const auth = { cookie: 'mt_key=grp-secret-key' };
  const post = (p, body) => fetch(`${base}${p}`, {
    method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });

  // 1. /p?key=... preserves /p redirect
  const redir = await fetch(`${base}/p?key=grp-secret-key`, { redirect: 'manual' });
  assert.equal(redir.status, 302);
  assert.equal(redir.headers.get('location'), '/p');

  // 2. Provision new group via API
  const prov = await post('/api/groups', { action: 'provision', id: 'hao2', name: '<号2组>', topic: '测试定位' });
  assert.equal(prov.status, 200);
  const provJson = await prov.json();
  assert.equal(provJson.groups.length, 2);
  assert.doesNotMatch(JSON.stringify(provJson), /grp-secret-key|chromePort|chromeProfile/);

  // 3. /api/overview includes groups and accessUrls without leaking key
  const ov = await (await fetch(`${base}/api/overview`, { headers: auth })).json();
  assert.equal(ov.groups.length, 2);
  assert.equal(ov.groups[0].slots.length, 3);
  assert.ok(ov.accessUrls.local.startsWith('http://127.0.0.1:'));
  assert.doesNotMatch(JSON.stringify(ov), /grp-secret-key/);

  // 4. /api/account-traffic includes groups while preserving accounts schema
  const tr = await (await fetch(`${base}/api/account-traffic`, { headers: auth })).json();
  assert.equal(tr.groups.length, 2);
  assert.deepEqual(Object.keys(tr.accounts[0]).sort(), ['accountId', 'id', 'name', 'platform']);

  // 5. Render board.html & pages.html #/groups safely with XSS escaping
  const source = f => fs.readFileSync(path.join(ROOT, 'src/web', f), 'utf8');
  const pageJs = source('pages.html').match(/<script>([\s\S]*?)<\/script>/)[1].replace(/^load\(\); setInterval[^\n]*$/m, '');
  const elements = new Map([['#app', { querySelectorAll: () => [] }]]);
  const gd = await (await fetch(`${base}/api/groups`, { headers: auth })).json();
  const ctx = vm.createContext({
    location: { hash: '#/groups', search: '' }, setInterval() {}, clearInterval() {}, setTimeout() {}, addEventListener() {}, scrollTo() {},
    document: { createElement: () => ({}), querySelector: s => elements.get(s) || null, addEventListener() {}, body: { append() {} } },
    confirm: () => true,
    fetch: async (url) => {
      const map = { '/api/overview': ov, '/api/groups': gd, '/api/integrations': { feishu: {}, site: {} } };
      return { ok: map[url] != null, status: 404, json: async () => map[url] };
    },
  });
  vm.runInContext(source('mt.js'), ctx);
  vm.runInContext(pageJs, ctx);
  await vm.runInContext('load()', ctx);
  const grpHtml = elements.get('#app').innerHTML;
  assert.match(grpHtml, /矩阵账号分组/);
  assert.match(grpHtml, /&lt;号2组&gt;/);
  assert.doesNotMatch(grpHtml, /<号2组>/);
  assert.match(grpHtml, /一键创建并建号/);
});

test('CLI group commands and make-publish --group work end-to-end in isolation', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-grp-cli-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const cfgPath = path.join(tmp, 'config.json');
  const dbPath = path.join(tmp, 'hub.db');
  const projDir = path.join(tmp, 'projects', 'ep-grp');
  fs.mkdirSync(path.join(projDir, '封面'), { recursive: true });
  fs.writeFileSync(cfgPath, JSON.stringify({
    name: '分组测试',
    rootPath: path.join(tmp, 'projects'),
    chromeProfile: path.join(tmp, 'chrome-prof'),
    driver: 'direct',
  }, null, 2));

  const env = { ...process.env, MAITIAN_CONFIG: cfgPath, MAITIAN_DB: dbPath };
  const hub = (...argv) => execFileSync(process.execPath, [path.join(ROOT, 'src/hub.mjs'), ...argv], { env, encoding: 'utf8' });

  assert.match(hub('group', 'add', 'tech', '科技组', '--topic', 'AI科普', '--provision'), /一键创建矩阵分组/);
  const list = JSON.parse(hub('group', 'list', '--json'));
  assert.equal(list.length, 1);
  assert.deepEqual(list[0].accounts, { douyin: 'tech', xhs: 'tech', bilibili: 'tech' });

  const atom = (type) => { const b = Buffer.alloc(16); b.writeUInt32BE(16, 0); b.write(type, 4, 4, 'latin1'); return b; };
  fs.writeFileSync(path.join(projDir, '成片.mp4'), Buffer.concat([atom('ftyp'), atom('moov'), atom('mdat')]));
  fs.writeFileSync(path.join(projDir, '封面', 'cover-3x4.png'), Buffer.from('png'));
  fs.writeFileSync(path.join(projDir, '封面', 'cover-4x3.png'), Buffer.from('png'));
  const mdPath = path.join(projDir, '发布素材.md');
  fs.writeFileSync(mdPath, `# 科技组测试期
> 序号：1

## 三、B站
**标题：**
B站标题
**简介：**
B站简介
**标签：**
#测试

## 四、小红书
**标题：**
小红书标题
**正文：**
小红书正文
#测试

## 五、抖音
**标题：**
抖音标题
**正文：**
抖音正文
#测试
`);

  const mkOut = execFileSync(process.execPath, [path.join(ROOT, 'src/make-publish.mjs'), mdPath, projDir, '--group', 'tech'], { env, encoding: 'utf8' });
  assert.match(mkOut, /校验通过/);
  const pj = JSON.parse(fs.readFileSync(path.join(projDir, 'publish.json'), 'utf8'));
  assert.equal(pj.group, 'tech');
  assert.deepEqual(Object.keys(pj.platforms).sort(), ['bilibili@tech', 'douyin@tech', 'xhs@tech']);

  assert.match(hub('plan', projDir), /已登记计划/);
  const st = hub('status', 'ep-grp');
  assert.match(st, /抖音 · 科技组：计划中/);
  assert.match(st, /小红书 · 科技组：计划中/);
  assert.match(st, /B站 · 科技组：计划中/);
});

test('group disabledPlatforms excludes targets from groupTargetIds, douyinTargets, xhsTargets, accountTargets, and applyGroupToPlatforms', () => {
  const unitCfg = {
    chromePort: 9333,
    chromeProfile: '/tmp/mt-prof-unit',
    douyinAccounts: [{ id: 'jieguang', name: '借光', enabled: true }],
    xhsAccounts: [{ id: 'default', name: '借光', enabled: true }, { id: 'hao2', name: '号2', enabled: true }],
    bilibiliAccounts: [{ id: 'default', name: '借光', enabled: true }],
    groups: [
      { id: 'jieguang', name: '借光组', accounts: { douyin: 'jieguang', xhs: 'default', bilibili: 'default' }, disabledPlatforms: ['xhs', 'bilibili'] },
      { id: 'hao2', name: '号2组', accounts: { xhs: 'hao2' } },
    ],
  };
  assert.deepEqual(groupTargetIds(unitCfg, 'jieguang'), ['douyin@jieguang']);
  assert.deepEqual(douyinTargets(unitCfg).map(x => x.id), ['douyin@jieguang']);
  assert.deepEqual(xhsTargets(unitCfg).map(x => x.id), ['xhs@hao2']);
  assert.deepEqual(accountTargets(unitCfg).map(x => x.id).sort(), ['douyin@jieguang', 'xhs@hao2']);
  const mapped = applyGroupToPlatforms(unitCfg, { douyin: { title: 'd' }, xhs: { title: 'x' }, bilibili: { title: 'b' } }, 'jieguang');
  assert.equal(mapped.xhs.skip, true);
  assert.equal(mapped.bilibili.skip, true);
  assert.equal(mapped['douyin@jieguang'].title, 'd');
  assert.throws(() => groupsOf({ ...unitCfg, groups: [{ id: 'bad', name: 'Bad', disabledPlatforms: ['unknown_plat'], accounts: {} }] }), /不支持平台/);

  const provOnlyDy = planGroupProvision(unitCfg, { id: 'shop', name: '带货组', enabledPlatforms: ['douyin'] });
  assert.deepEqual(provOnlyDy.groups.find(g => g.id === 'shop').disabledPlatforms, ['xhs', 'bilibili']);
  assert.deepEqual(groupTargetIds(provOnlyDy, 'shop'), ['douyin@shop']);
});
