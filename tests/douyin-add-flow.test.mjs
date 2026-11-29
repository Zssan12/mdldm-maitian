import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import vm from 'node:vm';

const ROOT = path.resolve(new URL('..', import.meta.url).pathname);
const REAL_DOUYIN_PY = path.join(os.homedir(), '.claude', 'ccbag-browser', 'douyin-account.py');

function setupIsolatedCcbag(dir) {
  const ccRoot = path.join(dir, 'ccbag');
  fs.mkdirSync(path.join(ccRoot, 'accounts', '借光'), { recursive: true });
  fs.mkdirSync(path.join(ccRoot, 'accounts', '号2'), { recursive: true });
  fs.mkdirSync(path.join(ccRoot, 'automation-profile'), { recursive: true });
  fs.writeFileSync(path.join(ccRoot, 'accounts.json'), JSON.stringify({
    active: '号3',
    accounts: {
      '借光': { note: '借光号' },
      '号2': { note: '占位' },
      '号3': { note: '占位' },
    },
  }, null, 2));
  if (fs.existsSync(REAL_DOUYIN_PY)) {
    fs.copyFileSync(REAL_DOUYIN_PY, path.join(ccRoot, 'douyin-account.py'));
  }
  return ccRoot;
}

test('adding Douyin accounts or provisioning groups automatically creates & binds isolated CCBagB folders', async (t) => {
  if (!fs.existsSync(REAL_DOUYIN_PY)) t.skip('douyin-account.py not present');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-dy-add-'));
  const cfgPath = path.join(tmp, 'config.json');
  const dbPath = path.join(tmp, 'hub.db');
  const ccRoot = setupIsolatedCcbag(tmp);
  fs.mkdirSync(path.join(tmp, 'projects'), { recursive: true });

  const prevCfg = process.env.MAITIAN_CONFIG;
  const prevDb = process.env.MAITIAN_DB;
  const prevCcbag = process.env.CCBAG_ROOT;
  process.env.MAITIAN_CONFIG = cfgPath;
  process.env.MAITIAN_DB = dbPath;
  process.env.CCBAG_ROOT = ccRoot;

  fs.writeFileSync(cfgPath, JSON.stringify({
    name: 'z家隔离测试',
    web: { port: 0, key: 'add-dy-key' },
    rootPath: path.join(tmp, 'projects'),
    chromeProfile: path.join(tmp, 'chrome-prof'),
    driver: 'direct',
    douyinAccounts: [
      { id: 'jieguang', name: '借光', nickname: '借光', uid: '', note: '', ccbagAccount: '借光', enabled: true },
      { id: 'hao2', name: '号2', nickname: '', uid: '', note: '', ccbagAccount: '号2', enabled: true },
      { id: 'hao3', name: '号3', nickname: '', uid: '', note: '', ccbagAccount: '号3', enabled: true },
    ],
    xhsAccounts: [{ id: 'default', name: '借光', enabled: true }],
    bilibiliAccounts: [{ id: 'default', name: '借光', enabled: true }],
    groups: [
      { id: 'hao4', name: '小商品带货', topic: '小商品带货', note: '', enabled: true, accounts: {} },
    ],
  }, null, 2));

  const tag = `?t=${Date.now()}-${Math.random()}`;
  const { db } = await import(`../src/db.mjs${tag}`);
  await import(`../src/followers.mjs${tag}`);
  const { startWeb } = await import(`../src/web.mjs${tag}`);
  const { ccbagAccountOf } = await import(`../src/chrome-shim.mjs${tag}`);

  const srv = startWeb();
  t.after(async () => {
    await new Promise(resolve => srv.close(resolve));
    db.close();
    if (prevCfg === undefined) delete process.env.MAITIAN_CONFIG; else process.env.MAITIAN_CONFIG = prevCfg;
    if (prevDb === undefined) delete process.env.MAITIAN_DB; else process.env.MAITIAN_DB = prevDb;
    if (prevCcbag === undefined) delete process.env.CCBAG_ROOT; else process.env.CCBAG_ROOT = prevCcbag;
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  await once(srv, 'listening');
  const base = `http://127.0.0.1:${srv.address().port}`;
  const auth = { cookie: 'mt_key=add-dy-key' };
  const post = (p, body) => fetch(`${base}${p}`, {
    method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });

  // 1. Invalid ID rejected without touching CCBagB
  const badRes = await post('/api/douyin-accounts', { action: 'add', id: '../bad', name: '坏号' });
  assert.equal(badRes.status, 400);
  assert.equal(fs.existsSync(path.join(ccRoot, 'accounts', '坏号')), false);

  // 2. Add hao4 via action: 'add' -> creates CCBagB folder & sets ccbagAccount
  const addRes = await post('/api/douyin-accounts', {
    action: 'add', id: 'hao4', name: '小商品带货', nickname: '', note: '小商品带货',
  });
  assert.equal(addRes.status, 200);
  const addJson = await addRes.json();
  assert.equal(addJson.account.id, 'hao4');
  assert.equal(addJson.account.ccbagAccount, '小商品带货');
  assert.ok(fs.existsSync(path.join(ccRoot, 'accounts', '小商品带货')));
  const ccTable = JSON.parse(fs.readFileSync(path.join(ccRoot, 'accounts.json'), 'utf8'));
  assert.equal(ccTable.active, '号3');
  assert.ok(ccTable.accounts['借光']);
  assert.ok(ccTable.accounts['号2']);
  assert.ok(ccTable.accounts['号3']);
  assert.ok(ccTable.accounts['小商品带货']);
  const disk1 = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  assert.equal(ccbagAccountOf({ platform: 'douyin', accountId: 'hao4' }, disk1), '小商品带货');

  // 3. Duplicate ID rejected
  const dupRes = await post('/api/douyin-accounts', { action: 'add', id: 'hao4', name: '重复' });
  assert.equal(dupRes.status, 400);

  // 4. Add with omitted ID auto-slugifies (号5 -> hao5) and creates CCBagB folder
  const autoRes = await post('/api/douyin-accounts', { action: 'add', name: '号5' });
  assert.equal(autoRes.status, 200);
  const autoJson = await autoRes.json();
  assert.equal(autoJson.account.id, 'hao5');
  assert.equal(autoJson.account.ccbagAccount, '号5');
  assert.ok(fs.existsSync(path.join(ccRoot, 'accounts', '号5')));

  // 5. Provisioning a new group also creates CCBagB folder for its Douyin account
  const provRes = await post('/api/groups', { action: 'provision', id: 'tech', name: '科技测评', topic: '数码' });
  assert.equal(provRes.status, 200);
  const provJson = await provRes.json();
  assert.equal(provJson.douyinAccounts.find(a => a.id === 'tech').ccbagAccount, '科技测评');
  assert.ok(fs.existsSync(path.join(ccRoot, 'accounts', '科技测评')));
});

test('Groups UI includes inline add-Douyin entry in dropdown & footer and updates row selection', async () => {
  const source = f => fs.readFileSync(path.join(ROOT, 'src/web', f), 'utf8');
  const pageJs = source('pages.html').match(/<script>([\s\S]*?)<\/script>/)[1].replace(/^load\(\); setInterval[^\n]*$/m, '');

  const ov = {
    health: { nas: true, chrome: true, login: {}, platforms: [] },
    siteOn: false, episodes: [], followers: [], actions: [], feed: [], driver: 'direct',
    groups: [], accessUrls: { local: 'http://127.0.0.1:8787' },
  };
  let gd = {
    groups: [{ id: 'hao4', name: '小商品带货', topic: '小商品带货', note: '', enabled: true, accounts: {}, slots: [] }],
    availableAccounts: {
      douyin: [{ id: 'jieguang', name: '借光' }, { id: 'hao2', name: '号2' }, { id: 'hao3', name: '号3' }],
      xhs: [{ id: 'default', name: '借光' }],
      bilibili: [{ id: 'default', name: '借光' }],
    },
  };

  const elements = new Map([['#app', { querySelectorAll: () => [] }]]);
  const listeners = {}, calls = [];
  const appendedDialogs = [];
  const selectEl = {
    value: '__new__',
    dataset: { prev: '' },
    innerHTML: '',
    matches: s => s === '#groups-form [name="gDouyin"]',
    closest: s => {
      if (s === '#groups-form') return {};
      if (s === '[data-group-row]') {
        return {
          querySelector: q => ({
            '[name="gId"]': { value: 'hao4' },
            '[name="gName"]': { value: '小商品带货' },
            '[name="gTopic"]': { value: '小商品带货' },
          }[q] || { value: '' }),
        };
      }
      return null;
    },
  };

  const makeInput = (init = '') => ({ value: init, focus() {} });
  const ctx = vm.createContext({
    location: { hash: '#/groups', search: '' },
    setInterval() {}, clearInterval() {}, setTimeout() {}, addEventListener() {}, scrollTo() {},
    confirm: () => true,
    document: {
      createElement: (tag) => {
        if (tag !== 'dialog') return {};
        const inputs = { name: makeInput('小商品带货'), id: makeInput('hao4'), nickname: makeInput(''), note: makeInput('小商品带货') };
        const err = { textContent: '' };
        const btn = { disabled: false };
        const form = { onsubmit: null };
        const dlg = {
          className: '', _html: '', listeners: {},
          set innerHTML(v) { this._html = v; },
          get innerHTML() { return this._html; },
          showModal() {},
          close() { (this.listeners.close || []).forEach(fn => fn()); },
          remove() {},
          addEventListener(ev, fn) { (this.listeners[ev] ||= []).push(fn); },
          querySelector(s) {
            if (s === '[name=name]') return inputs.name;
            if (s === '[name=id]') return inputs.id;
            if (s === '[name=nickname]') return inputs.nickname;
            if (s === '[name=note]') return inputs.note;
            if (s === '.err') return err;
            if (s === '[type=submit]') return btn;
            if (s === '[data-x]') return { onclick: null };
            if (s === 'form') return form;
            return null;
          },
        };
        appendedDialogs.push(dlg);
        return dlg;
      },
      querySelector: s => elements.get(s) || null,
      querySelectorAll: s => (s === '#groups-form [name="gDouyin"]' ? [selectEl] : []),
      addEventListener(type, cb) { (listeners[type] ||= []).push(cb); },
      body: { append() {} },
    },
    fetch: async (url, options) => {
      const body = options ? JSON.parse(options.body) : null;
      calls.push([url, body]);
      if (url === '/api/douyin-accounts' && body?.action === 'add') {
        const acc = { id: body.id || 'hao4', name: body.name, nickname: body.nickname || '', uid: '', note: body.note || '', ccbagAccount: body.name, enabled: true };
        gd = { ...gd, availableAccounts: { ...gd.availableAccounts, douyin: [...gd.availableAccounts.douyin, acc] } };
        return { ok: true, status: 200, json: async () => ({ account: acc, douyinAccounts: gd.availableAccounts.douyin }) };
      }
      const map = { '/api/overview': ov, '/api/groups': gd, '/api/integrations': { feishu: {}, site: {} } };
      return { ok: map[url] != null, status: 404, json: async () => map[url] };
    },
  });

  vm.runInContext(source('mt.js'), ctx);
  vm.runInContext(pageJs, ctx);
  await vm.runInContext('load()', ctx);

  const html = elements.get('#app').innerHTML;
  assert.match(html, /value="__new__">＋ 添加新抖音号…/);
  assert.match(html, /data-add-dy-inline/);

  // Trigger selecting "__new__" in dropdown
  listeners.change.forEach(fn => fn({ target: selectEl }));
  assert.equal(appendedDialogs.length, 1);
  const dlg = appendedDialogs[0];
  assert.match(dlg.innerHTML, /value="hao4"/);
  assert.match(dlg.innerHTML, /value="小商品带货"/);

  // Submit the dialog -> calls POST /api/douyin-accounts action=add and selects hao4
  await dlg.querySelector('form').onsubmit({ preventDefault() {} });
  assert.deepEqual(calls.find(([u, b]) => u === '/api/douyin-accounts' && b?.action === 'add'), [
    '/api/douyin-accounts',
    { action: 'add', id: 'hao4', name: '小商品带货', nickname: '', note: '小商品带货' },
  ]);
  assert.equal(selectEl.value, 'hao4');
  assert.match(selectEl.innerHTML, /小商品带货 \(hao4\)/);
});
