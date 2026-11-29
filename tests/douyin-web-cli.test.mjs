import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import vm from 'node:vm';

const ROOT = path.resolve(new URL('..', import.meta.url).pathname);

test('Web API & UI manage multi-Douyin accounts, overview health, shots, and traffic safely', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-dy-web-'));
  const cfgPath = path.join(tmp, 'config.json');
  const dbPath = path.join(tmp, 'hub.db');
  const projDir = path.join(tmp, 'projects', 'ep-100');
  fs.mkdirSync(path.join(projDir, '发布档案'), { recursive: true });
  fs.writeFileSync(path.join(projDir, '发布档案', 'douyin@jieguang.jpg'), Buffer.from('jpeg-bytes'));
  fs.writeFileSync(path.join(projDir, 'publish.json'), JSON.stringify({
    version: 1, id: 'ep-100', episode: 100, name: '测试期｜副标题',
    platforms: { 'douyin@jieguang': { title: '借光标题', body: '正文', topics: ['测试'] }, bilibili: { title: 'B站标题', desc: '简介' } },
  }));

  const prevCfg = process.env.MAITIAN_CONFIG, prevDb = process.env.MAITIAN_DB;
  process.env.MAITIAN_CONFIG = cfgPath;
  process.env.MAITIAN_DB = dbPath;
  const seed = {
    web: { port: 0, key: 'dy-secret-key' },
    rootPath: path.join(tmp, 'projects'),
    driver: 'direct',
    douyinMinGapMinutes: 10,
    douyinAccounts: [
      { id: 'jieguang', name: '借光', nickname: '借光', note: '主号', enabled: true, chromePort: 24501, chromeProfile: path.join(tmp, 'private-dy-jg') },
    ],
  };
  fs.writeFileSync(cfgPath, JSON.stringify(seed, null, 2));

  const { db, upsertEpisode, setTask, setMeta } = await import(`../src/db.mjs?t=${Date.now()}`);
  await import('../src/followers.mjs');
  const { startWeb } = await import('../src/web.mjs');
  upsertEpisode({ id: 'ep-100', episode: 100, name: '测试期｜副标题', dir: projDir, schedule: null });
  setTask('ep-100', 'douyin@jieguang', 'awaiting_user', '核对后点发布');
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
  const auth = { cookie: 'mt_key=dy-secret-key' };

  // 1. Auth & validation on /api/douyin-accounts
  assert.equal((await fetch(`${base}/api/douyin-accounts`)).status, 401);
  assert.equal((await fetch(`${base}/api/douyin-accounts`, { method: 'POST', headers: auth, body: '{}' })).status, 415);

  const got = await (await fetch(`${base}/api/douyin-accounts`, { headers: auth })).json();
  assert.equal(got.douyinAccounts.length, 1);
  assert.equal(got.douyinAccounts[0].id, 'jieguang');
  assert.equal(got.douyinAccounts[0].verifiedNickname, '借光');
  assert.doesNotMatch(JSON.stringify(got), /private-dy-jg|24501|dy-secret-key/);

  // 2. Add second Douyin account atomically; preserves first account's chromePort/chromeProfile
  const post = (p, body) => fetch(`${base}${p}`, {
    method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.equal((await post('/api/douyin-accounts', { action: 'replace', douyinAccounts: [{ id: '../bad', name: '坏', enabled: true }] })).status, 400);
  const saved = await post('/api/douyin-accounts', {
    action: 'replace',
    douyinAccounts: [
      { id: 'jieguang', name: '借光', nickname: '借光', uid: '', note: '主号更新', ccbagAccount: '借光', enabled: true },
      { id: 'hao2', name: '号2', nickname: '副号昵称', uid: '', note: '副号', ccbagAccount: '号2', enabled: true },
    ],
  });
  assert.equal(saved.status, 200);
  const savedBody = await saved.json();
  assert.deepEqual(savedBody.douyinAccounts.map(a => a.id), ['jieguang', 'hao2']);
  const disk = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  assert.equal(disk.douyinAccounts[0].chromePort, 24501);
  assert.equal(disk.douyinAccounts[0].chromeProfile, path.join(tmp, 'private-dy-jg'));

  // 3. /api/overview exposes multi-Douyin health rows with canAct=true and friendly task names
  const ov = await (await fetch(`${base}/api/overview`, { headers: auth })).json();
  const dyHealth = ov.health.platforms.filter(p => p.id.startsWith('douyin@'));
  assert.deepEqual(dyHealth.map(p => p.id), ['douyin@jieguang', 'douyin@hao2']);
  assert.equal(dyHealth[0].canAct, true);
  assert.equal(dyHealth[0].verifiedNickname, '借光');
  assert.equal(ov.episodes[0].tasks.find(x => x.platform === 'douyin@jieguang').name, '抖音 · 借光');

  // 4. /api/account-traffic includes both Douyin accounts
  const tr = await (await fetch(`${base}/api/account-traffic`, { headers: auth })).json();
  assert.deepEqual(tr.accounts.filter(a => a.platform === 'douyin').map(a => a.id), ['douyin@jieguang', 'douyin@hao2']);

  // 5. /shot serves douyin@jieguang.jpg cleanly
  const shot = await fetch(`${base}/shot?id=ep-100&p=${encodeURIComponent('douyin@jieguang')}&full=1`, { headers: auth });
  assert.equal(shot.status, 200);
  assert.equal(await shot.text(), 'jpeg-bytes');

  // 6. System page renders multi-Douyin panel & per-account buttons cleanly (escaping XSS)
  const source = f => fs.readFileSync(path.join(ROOT, 'src/web', f), 'utf8');
  const pageJs = source('pages.html').match(/<script>([\s\S]*?)<\/script>/)[1].replace(/^load\(\); setInterval[^\n]*/m, '');
  const elements = new Map([['#app', { querySelectorAll: () => [] }]]);
  const ctx = vm.createContext({
    location: { hash: '#/system', search: '' }, setInterval() {}, clearInterval() {}, setTimeout() {}, addEventListener() {},
    document: { createElement: () => ({}), querySelector: s => elements.get(s) || null, addEventListener() {}, body: { append() {} } },
    confirm: () => true,
    fetch: async (url) => {
      const map = {
        '/api/overview': ov,
        '/api/bilibili-accounts': { bilibiliAccounts: [{ id: 'default', name: '默认账号', uid: '', enabled: true }] },
        '/api/douyin-accounts': { douyinAccounts: [{ id: 'jieguang', name: '<借光>', nickname: '借光', note: '', uid: '', ccbagAccount: '借光', verifiedNickname: '借光', enabled: true }] },
        '/api/integrations': { feishu: {}, site: {} },
      };
      return { ok: map[url] != null, status: 404, json: async () => map[url] };
    },
  });
  vm.runInContext(source('mt.js'), ctx);
  vm.runInContext(pageJs, ctx);
  await vm.runInContext('load()', ctx);
  const html = elements.get('#app').innerHTML;
  assert.match(html, /抖音多账号设置/);
  assert.match(html, /从 CCBagB 导入/);
  assert.match(html, /aria-label="检查抖音 · 借光"/);
  assert.match(html, /&lt;借光&gt;/);
  assert.doesNotMatch(html, /<借光>/);
});

test('CLI douyin subcommands, make-publish --douyin, validate, plan, status, mark work end-to-end in isolation', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-dy-cli-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const cfgPath = path.join(tmp, 'config.json');
  const dbPath = path.join(tmp, 'hub.db');
  const ccbagPath = path.join(tmp, 'ccbag-accounts.json');
  const projDir = path.join(tmp, 'projects', 'ep-demo');
  fs.mkdirSync(path.join(projDir, '封面'), { recursive: true });
  fs.writeFileSync(cfgPath, JSON.stringify({
    name: '麦田隔离测试',
    rootPath: path.join(tmp, 'projects'),
    chromeProfile: path.join(tmp, 'chrome-profile'),
    driver: 'direct',
    proxy: { enabled: true, domesticPort: 7897, overseasPort: 17897 },
  }, null, 2));
  fs.writeFileSync(ccbagPath, JSON.stringify({
    active: '借光',
    accounts: { '借光': { note: '主号' }, '号2': { note: '占位名' } },
  }, null, 2));

  const env = { ...process.env, MAITIAN_CONFIG: cfgPath, MAITIAN_DB: dbPath };
  const hub = (...argv) => execFileSync(process.execPath, [path.join(ROOT, 'src/hub.mjs'), ...argv], { env, encoding: 'utf8' });

  // 1. Import from CCBagB + add + update + list --json
  assert.match(hub('douyin', 'import-ccbag', ccbagPath), /新增 2 个/);
  assert.match(hub('douyin', 'add', 'kexue', '科普号', '--nickname', '小科普', '--note', '科普短视频'), /douyin@kexue/);
  assert.match(hub('douyin', 'update', 'hao2', '--name', '生活号', '--nickname', '生活日常'), /已更新抖音账号：hao2/);
  const listJson = JSON.parse(hub('douyin', 'list', '--json'));
  assert.deepEqual(listJson.map(x => x.targetId), ['douyin@jieguang', 'douyin@hao2', 'douyin@kexue']);
  assert.equal(listJson.find(x => x.id === 'hao2').name, '生活号');
  assert.equal(new Set(listJson.map(x => x.chromePort)).size, 3);
  assert.equal(new Set(listJson.map(x => x.chromeProfile)).size, 3);

  // 2. make-publish.mjs --douyin jieguang + hub validate + hub plan + hub status + hub mark
  const atom = (type) => { const b = Buffer.alloc(16); b.writeUInt32BE(16, 0); b.write(type, 4, 4, 'latin1'); return b; };
  fs.writeFileSync(path.join(projDir, '成片.mp4'), Buffer.concat([atom('ftyp'), atom('moov'), atom('mdat')]));
  fs.writeFileSync(path.join(projDir, '封面', 'cover-3x4.png'), Buffer.from('png'));
  fs.writeFileSync(path.join(projDir, '封面', 'cover-4x3.png'), Buffer.from('png'));
  const mdPath = path.join(projDir, '发布素材.md');
  fs.writeFileSync(mdPath, `# 测试多平台分发｜借光专版
> 序号：1

## 三、B站
**标题：**
B站测试标题
**简介：**
B站测试简介
**标签：**
#测试 #开源

## 五、抖音
**标题：**
借光抖音标题
**正文：**
借光抖音正文内容
#借光 #测试
`);

  const mkOut = execFileSync(process.execPath, [path.join(ROOT, 'src/make-publish.mjs'), mdPath, projDir, '--douyin', 'jieguang'], { env, encoding: 'utf8' });
  assert.match(mkOut, /校验通过/);
  const pj = JSON.parse(fs.readFileSync(path.join(projDir, 'publish.json'), 'utf8'));
  assert.ok(pj.platforms['douyin@jieguang']);
  assert.equal(pj.platforms.douyin, undefined);

  assert.match(hub('validate', projDir), /校验通过/);
  assert.match(hub('plan', projDir), /已登记计划/);
  const st1 = hub('status', 'ep-demo');
  assert.match(st1, /抖音 · 借光：计划中/);
  assert.match(st1, /B站：计划中/);

  const st2 = hub('mark', 'ep-demo', 'douyin@jieguang', 'published', '已发', '--url', 'https://www.douyin.com/video/74000000001');
  assert.match(st2, /抖音 · 借光：已发布/);
});
