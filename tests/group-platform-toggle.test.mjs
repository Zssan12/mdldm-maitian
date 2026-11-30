import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import vm from 'node:vm';

const ROOT = path.resolve(new URL('..', import.meta.url).pathname);

test('group disabledPlatforms skips checks/traffic/publish/todo and persists toggles via API', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-grp-toggle-'));
  const cfgPath = path.join(tmp, 'config.json');
  const dbPath = path.join(tmp, 'hub.db');
  fs.mkdirSync(path.join(tmp, 'projects'), { recursive: true });

  const prevCfg = process.env.MAITIAN_CONFIG, prevDb = process.env.MAITIAN_DB;
  process.env.MAITIAN_CONFIG = cfgPath;
  process.env.MAITIAN_DB = dbPath;
  fs.writeFileSync(cfgPath, JSON.stringify({
    name: 'z家测试',
    web: { port: 0, key: 'toggle-secret' },
    rootPath: path.join(tmp, 'projects'),
    chromeProfile: path.join(tmp, 'chrome-prof'),
    driver: 'direct',
    gateway: { win: false, nezha: 'http://127.0.0.1:1/ws', management: 'http://127.0.0.1:1', boardFile: path.join(tmp, 'none.jsonl'), colabHomes: [] },
    muse: { enabled: false },
    douyinAccounts: [{ id: 'jieguang', name: '借光', nickname: '借光', enabled: true }],
    xhsAccounts: [{ id: 'default', name: '借光', enabled: true }],
    bilibiliAccounts: [{ id: 'default', name: '借光', enabled: true }],
    groups: [
      { id: 'jieguang', name: '借光组', topic: '主内容', accounts: { douyin: 'jieguang', xhs: 'default', bilibili: 'default' } },
    ],
  }, null, 2));

  const { db, setMeta } = await import('../src/db.mjs');
  await import('../src/followers.mjs');
  const { startWeb } = await import('../src/web.mjs');
  setMeta('login:douyin@jieguang', 'ok');
  setMeta('login:xhs', 'out');
  setMeta('loginReason:xhs', '未登录');
  setMeta('login:bilibili', 'out');
  setMeta('loginReason:bilibili', '未登录');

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
  const auth = { cookie: 'mt_key=toggle-secret' };
  const post = (p, body) => fetch(`${base}${p}`, {
    method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });

  // Before toggle: xhs & bilibili appear in gateway todo.logins
  const gwBefore = await (await fetch(`${base}/api/gateway`, { headers: auth })).json();
  assert.deepEqual(gwBefore.todo.logins.map(x => x.id).sort(), ['bilibili', 'xhs']);

  // Toggle xhs and bilibili off in jieguang group
  const r1 = await post('/api/groups', { action: 'toggle-platform', groupId: 'jieguang', platform: 'xhs', enabled: false });
  assert.equal(r1.status, 200);
  const r2 = await post('/api/groups', { action: 'toggle-platform', groupId: 'jieguang', platform: 'bilibili', enabled: false });
  assert.equal(r2.status, 200);

  // Persisted to config.json
  const diskCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  assert.deepEqual(diskCfg.groups[0].disabledPlatforms.sort(), ['bilibili', 'xhs']);

  // Overview + health + gateway todo immediately drop xhs & bilibili (no red "未登录", no "要你动手")
  const ov = await (await fetch(`${base}/api/overview`, { headers: auth })).json();
  const xhsHealth = ov.health.platforms.find(p => p.id === 'xhs');
  const blHealth = ov.health.platforms.find(p => p.id === 'bilibili');
  assert.equal(xhsHealth.disabled, true);
  assert.equal(xhsHealth.disabledByGroup, true);
  assert.equal(blHealth.disabled, true);
  assert.equal(ov.health.platforms.find(p => p.id === 'douyin@jieguang').state, 'ok');

  const gwAfter = await (await fetch(`${base}/api/gateway`, { headers: auth })).json();
  assert.deepEqual(gwAfter.todo.logins, []);

  // Account traffic API excludes disabled xhs & bilibili
  const tr = await (await fetch(`${base}/api/account-traffic`, { headers: auth })).json();
  assert.deepEqual(tr.accounts.map(a => a.id), ['douyin@jieguang']);

  // Groups API + rendered HTML shows 未启用 and inline 启用/暂不启用 controls
  const gd = await (await fetch(`${base}/api/groups`, { headers: auth })).json();
  const jgSlots = Object.fromEntries(gd.groups[0].slots.map(s => [s.platform, s]));
  assert.equal(jgSlots.douyin.disabled, false);
  assert.equal(jgSlots.xhs.disabled, true);
  assert.equal(jgSlots.bilibili.disabled, true);

  const source = f => fs.readFileSync(path.join(ROOT, 'src/web', f), 'utf8');
  const pageJs = source('pages.html').match(/<script>([\s\S]*?)<\/script>/)[1].replace(/^load\(\); setInterval[^\n]*$/m, '');
  const elements = new Map([['#app', { querySelectorAll: () => [] }]]);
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
  const html = elements.get('#app').innerHTML;
  assert.match(html, /未启用/);
  assert.match(html, /已暂不启用/);
  assert.match(html, /暂不启用/);
  assert.match(html, /data-plat-toggle="xhs" data-group="jieguang"[^>]*data-on="1"/);
  assert.match(html, /name="pPlatOn" value="xhs"/);
  assert.match(html, /name="gPlatOn" value="bilibili"/);

  // Re-enable xhs via toggle-platform restores it cleanly
  const r3 = await post('/api/groups', { action: 'toggle-platform', groupId: 'jieguang', platform: 'xhs', enabled: true });
  assert.equal(r3.status, 200);
  const gd2 = await (await fetch(`${base}/api/groups`, { headers: auth })).json();
  assert.equal(gd2.groups[0].slots.find(s => s.platform === 'xhs').disabled, false);
  const gwRe = await (await fetch(`${base}/api/gateway`, { headers: auth })).json();
  assert.deepEqual(gwRe.todo.logins.map(x => x.id), ['xhs']);

  // Provision with selective enabledPlatforms persists disabledPlatforms
  const r4 = await post('/api/groups', { action: 'provision', id: 'shop2', name: '新带货组', enabledPlatforms: ['douyin'] });
  assert.equal(r4.status, 200);
  const r4j = await r4.json();
  assert.deepEqual(r4j.groups.find(g => g.id === 'shop2').disabledPlatforms, ['xhs', 'bilibili']);
});
