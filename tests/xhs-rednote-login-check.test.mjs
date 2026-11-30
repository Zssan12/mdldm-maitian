// 验证小红书按账号记住站点（国内版 / 海外版 rednote）、检查按钮复用已有页面不抢前台、
// 即时「检查中…」与结果昵称展示、rednote 作品列表（斜杠日期 + 加载更多）与登录凭证识别。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const FAKE_MCP = String.raw`
import json, sys, os
root = os.path.dirname(os.path.abspath(__file__))
state_f = os.path.join(root, 'pages.json')
behavior_f = os.path.join(root, 'behavior.json')
def load():
    try: return json.load(open(state_f))
    except Exception: return {'next': 10, 'pages': [{'id': 1, 'url': 'about:blank'}]}
def save(s): json.dump(s, open(state_f, 'w'))
def active(): return json.load(open(os.path.join(root, 'accounts.json')))['active']
def behavior():
    try: return json.load(open(behavior_f))
    except Exception: return {}
def listing(s, sel=None):
    lines = ['## Pages']
    for p in s['pages']:
        lines.append(f"{p['id']}: {p['url']}" + (' [selected]' if p['id'] == sel else ''))
    return '\n'.join(lines)
for line in sys.stdin:
    m = json.loads(line)
    if 'id' not in m: continue
    res = {}
    if m['method'] == 'tools/call':
        name, a, s, acc, beh = m['params']['name'], m['params']['arguments'], load(), active(), behavior()
        with open(os.path.join(root, 'calls.jsonl'), 'a') as f:
            f.write(json.dumps({'account': acc, 'name': name, 'args': a}, ensure_ascii=False) + '\n')
        text = ''
        if name == 'list_pages':
            text = listing(s)
        elif name == 'new_page':
            pid = s['next']; s['next'] += 1
            url = a['url']
            acc_beh = beh.get(acc, {})
            if 'xiaohongshu.com' in url and not acc_beh.get('domesticLoggedIn'):
                url = 'https://creator.xiaohongshu.com/login?source=official'
            elif 'rednote.com' in url and not acc_beh.get('rednoteLoggedIn'):
                url = 'https://creator.rednote.com/login?source=official'
            s['pages'].append({'id': pid, 'url': url})
            save(s)
            text = listing(s, pid)
        elif name == 'close_page':
            s['pages'] = [p for p in s['pages'] if p['id'] != a['pageId']]
            save(s)
            text = listing(s)
        elif name == 'evaluate_script':
            page = next((p for p in s['pages'] if p['id'] == a['pageId']), None)
            url = page['url'] if page else ''
            acc_beh = beh.get(acc, {})
            if 'rednote.com' in url and '/login' not in url and acc_beh.get('rednoteLoggedIn'):
                payload = {
                    'url': url, 'readyState': 'complete', 'loginText': False,
                    'ready': '/publish/' in url, 'domNickname': acc_beh.get('nickname', ''),
                    'api': {'ok': True, 'code': 0, 'success': True, 'userName': acc_beh.get('nickname', ''), 'userId': acc_beh.get('uid', 'u1')},
                }
            elif 'xiaohongshu.com' in url and '/login' not in url and acc_beh.get('domesticLoggedIn'):
                payload = {
                    'url': url, 'readyState': 'complete', 'loginText': False,
                    'ready': '/publish/' in url, 'domNickname': acc_beh.get('nickname', ''),
                    'api': {'ok': True, 'code': 0, 'success': True, 'userName': acc_beh.get('nickname', ''), 'userId': acc_beh.get('uid', 'u2')},
                }
            else:
                payload = {
                    'url': url, 'readyState': 'complete', 'loginText': True,
                    'ready': False, 'domNickname': '', 'api': {'ok': True, 'code': -1, 'success': False, 'userName': '', 'userId': ''},
                }
            fence = chr(96) * 3
            text = fence + 'json\n' + json.dumps(payload, ensure_ascii=False) + '\n' + fence
        res = {'content': [{'type': 'text', 'text': text}]}
    print(json.dumps({'jsonrpc': '2.0', 'id': m['id'], 'result': res}), flush=True)
`;

const FAKE_SWITCH = String.raw`
import json, sys, os
root = os.path.dirname(os.path.abspath(__file__))
f = os.path.join(root, 'accounts.json'); t = json.load(open(f))
t['active'] = sys.argv[2]
json.dump(t, open(f, 'w'), ensure_ascii=False)
open(os.path.join(root, 'pages.json'), 'w').write(json.dumps({'next': 10, 'pages': [{'id': 1, 'url': 'about:blank'}]}))
print('已切到 ' + sys.argv[2])
`;

async function setupEnv(t, { active = '号2', pages = [{ id: 1, url: 'about:blank' }], behavior = {} } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'maitian-xhs-rednote-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cfgPath = path.join(dir, 'config.json');
  const dbPath = path.join(dir, 'hub.db');
  await writeFile(cfgPath, JSON.stringify({
    driver: 'direct',
    rootPath: dir,
    xhsAccounts: [
      { id: 'default', name: '借光', enabled: true },
      { id: 'hao2', name: '号2', enabled: true },
      { id: 'hao3', name: '号3', enabled: true },
    ],
  }, null, 2));
  await writeFile(path.join(dir, 'accounts.json'), JSON.stringify({
    active,
    accounts: { 借光: {}, 号2: {}, 号3: {} },
  }));
  await writeFile(path.join(dir, 'pages.json'), JSON.stringify({ next: 20, pages }));
  await writeFile(path.join(dir, 'behavior.json'), JSON.stringify(behavior));
  await writeFile(path.join(dir, 'ccbag-mcp.py'), FAKE_MCP);
  await writeFile(path.join(dir, 'douyin-account.py'), FAKE_SWITCH);
  return {
    dir,
    dbPath,
    env: {
      ...process.env,
      MAITIAN_CONFIG: cfgPath,
      MAITIAN_DB: dbPath,
      CCBAG_ROOT: dir,
      HUB_NO_WEB: '1',
    },
  };
}

test('xhs doctor 复用已打开的 rednote 页面：零新开页、零关页、读出昵称并按账号记住站点', async (t) => {
  const { dir, dbPath, env } = await setupEnv(t, {
    active: '号2',
    pages: [
      { id: 1, url: 'about:blank' },
      { id: 2, url: 'https://creator.rednote.com/publish/publish?source=official&target=video' },
    ],
    behavior: { 号2: { rednoteLoggedIn: true, domesticLoggedIn: false, nickname: '小羽毛', uid: '5f5274' } },
  });

  const out = execFileSync(process.execPath, [path.join(ROOT, 'src/hub.mjs'), 'doctor', '--only', 'xhs@hao2', '--quiet'], { env, encoding: 'utf8' });
  assert.match(out, /已登录.*小羽毛.*海外版 rednote/);

  const calls = (await readFile(path.join(dir, 'calls.jsonl'), 'utf8')).trim().split('\n').map(l => JSON.parse(l));
  assert.equal(calls.filter(c => c.name === 'new_page').length, 0, '已有小红书页面时不得新开标签');
  assert.equal(calls.filter(c => c.name === 'close_page').length, 0, '复用的原页面不得被关闭');

  const db = new DatabaseSync(dbPath, { readOnly: true });
  const meta = Object.fromEntries(db.prepare('SELECT key, value FROM meta').all().map(r => [r.key, r.value]));
  db.close();
  assert.equal(meta['login:xhs@hao2'], 'ok');
  assert.equal(meta['loginNick:xhs@hao2'], '小羽毛');
  assert.equal(meta['xhsSite:xhs@hao2'], 'https://creator.rednote.com');

  // 记住站点后，「去登录」按账号走 rednote，其他未记住的号仍默认国内版
  execFileSync(process.execPath, [path.join(ROOT, 'src/hub.mjs'), 'login', '--only', 'xhs@hao2'], { env, encoding: 'utf8' });
  execFileSync(process.execPath, [path.join(ROOT, 'src/hub.mjs'), 'login', '--only', 'xhs@hao3'], { env, encoding: 'utf8' });
  const loginCalls = (await readFile(path.join(dir, 'calls.jsonl'), 'utf8')).trim().split('\n').map(l => JSON.parse(l)).filter(c => c.name === 'new_page');
  assert.equal(loginCalls.length, 2);
  assert.match(loginCalls[0].args.url, /^https:\/\/creator\.rednote\.com\//);
  assert.equal(loginCalls[0].args.forHuman, true);
  assert.match(loginCalls[1].args.url, /^https:\/\/creator\.xiaohongshu\.com\//);
  assert.equal(loginCalls[1].args.forHuman, true);
});

test('xhs doctor 无现成页面时后台静默检查（background:true 且不带 forHuman），首次自动识别 rednote 并记住，未登录号报未登录', async (t) => {
  const { dir, dbPath, env } = await setupEnv(t, {
    active: '号2',
    pages: [{ id: 1, url: 'about:blank' }],
    behavior: {
      号2: { rednoteLoggedIn: true, domesticLoggedIn: false, nickname: '小羽毛', uid: '5f5274' },
      号3: { rednoteLoggedIn: false, domesticLoggedIn: false },
    },
  });

  // 首次检查号2：先试默认国内版（out），自动回退检查 rednote（ok），后台静默不抢前台
  const out1 = execFileSync(process.execPath, [path.join(ROOT, 'src/hub.mjs'), 'doctor', '--only', 'xhs@hao2', '--quiet'], { env, encoding: 'utf8' });
  assert.match(out1, /已登录.*小羽毛/);

  const calls1 = (await readFile(path.join(dir, 'calls.jsonl'), 'utf8')).trim().split('\n').map(l => JSON.parse(l));
  const newPages1 = calls1.filter(c => c.name === 'new_page');
  assert.equal(newPages1.length, 2);
  for (const c of newPages1) {
    assert.equal(c.args.background, true, '后台检查必须传 background:true');
    assert.equal(c.args.forHuman, undefined, '后台检查绝不传 forHuman');
  }

  // 第二次检查号2：已记住 rednote，直接只开 1 次 rednote
  await writeFile(path.join(dir, 'calls.jsonl'), '');
  const out2 = execFileSync(process.execPath, [path.join(ROOT, 'src/hub.mjs'), 'doctor', '--only', 'xhs@hao2', '--quiet'], { env, encoding: 'utf8' });
  assert.match(out2, /已登录.*小羽毛/);
  const newPages2 = (await readFile(path.join(dir, 'calls.jsonl'), 'utf8')).trim().split('\n').map(l => JSON.parse(l)).filter(c => c.name === 'new_page');
  assert.equal(newPages2.length, 1);
  assert.match(newPages2[0].args.url, /^https:\/\/creator\.rednote\.com\//);

  // 未登录的号3：准确报未登录，且不覆盖为 rednote
  const out3 = execFileSync(process.execPath, [path.join(ROOT, 'src/hub.mjs'), 'doctor', '--only', 'xhs@hao3', '--quiet'], { env, encoding: 'utf8' });
  assert.match(out3, /未登录|跳到了登录页/);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const meta = Object.fromEntries(db.prepare('SELECT key, value FROM meta').all().map(r => [r.key, r.value]));
  db.close();
  assert.equal(meta['login:xhs@hao3'], 'out');
  assert.equal(meta['loginNick:xhs@hao3'], '');
  assert.equal(meta['xhsSite:xhs@hao3'], undefined);
});

test('account-xhs 兼容 rednote 站点：支持 YYYY/M/D 斜杠日期与「加载更多」分页按钮', async () => {
  const sourceUrl = new URL('../src/account-xhs.mjs', import.meta.url);
  const mkCard = (id, views, timeStr, title = id) => ({
    innerText: `${title}\n${timeStr}\n${views}\n0\n3\n1\n1`,
    getAttribute: k => k === 'data-impression' ? JSON.stringify({ noteTarget: { value: { noteId: id } } }) : '',
    querySelector: k => k === '.note-card__title' ? { innerText: title } : null,
    querySelectorAll: k => k === '.note-card__stat' ? [String(views), '0', '3', '1', '1'].map(innerText => ({ innerText })) : [],
  });
  let page = 0;
  const pages = [
    { cards: [mkCard('n1', 503, '2026/11/30 23:46', '小黑猫')], text: '全部 2\n加载更多' },
    { cards: [mkCard('n1', 503, '2026/11/30 23:46', '小黑猫'), mkCard('n2', 60, '2026/6/26 11:58', '旧笔记')], text: '全部 2\n没有更多了' },
  ];
  const loadMoreBtn = {
    disabled: false,
    className: 'd-button custom-button',
    innerText: '加载更多',
    getAttribute: () => null,
    getBoundingClientRect: () => ({ width: 120, height: 40 }),
    click() { page = 1; },
  };
  const document = {
    body: { get innerText() { return pages[page].text; }, scrollHeight: 1000 },
    documentElement: { scrollHeight: 1000 },
    querySelectorAll(sel) {
      if (sel === '.note-card') return pages[page].cards;
      if (sel === 'button,[role="button"],a') return page === 0 ? [loadMoreBtn] : [];
      return [];
    },
    querySelector: sel => sel === '.note-card' ? pages[page].cards[0] : null,
  };
  const browser = vm.createContext({
    document,
    location: { href: 'https://creator.rednote.com/new/note-manager' },
    window: { scrollTo() {} },
    getComputedStyle: () => ({ overflowY: 'visible' }),
  });
  let seenUrl = '', seenBg = null;
  const ctx = vm.createContext({
    URL, Date, Set, Map, console,
    withTab: async (url, fn, opts) => { seenUrl = url; seenBg = opts?.background; return fn(9); },
    evaluate: async (_tab, expr) => vm.runInContext(expr, browser),
    sleep: async () => {},
  });
  const src = fs.readFileSync(sourceUrl, 'utf8').replace(/^import .*from '\.\/driver\.mjs';\n/m, '').replace(/^export /gm, '');
  vm.runInContext(src, ctx);
  const rows = JSON.parse(JSON.stringify(await vm.runInContext("collectXhsVideos({ origin: 'https://creator.rednote.com' })", ctx)));
  assert.equal(seenUrl, 'https://creator.rednote.com/new/note-manager');
  assert.equal(seenBg, true);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].url, 'https://www.rednote.com/explore/n1');
  assert.equal(rows[0].publishedAt, '2026-11-30T15:46:00.000Z');
  assert.equal(rows[1].publishedAt, '2026-06-26T03:58:00.000Z');
});

test('gateway-cards loginExpiries 识别 rednote.com 登录凭证到期时间', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'maitian-gw-xhs-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cfgPath = path.join(dir, 'config.json');
  await writeFile(cfgPath, JSON.stringify({ driver: 'direct', rootPath: dir }));
  process.env.MAITIAN_CONFIG = cfgPath;
  process.env.MAITIAN_DB = path.join(dir, 'hub.db');
  const { loginExpiries } = await import('../src/gateway-cards.mjs');
  const now = Date.parse('2026-12-01T00:00:00Z');
  const rows = await loginExpiries({
    profiles: [{ name: '号2', dir: '/fake/hao2' }],
    now,
    readCookies: async () => [{ host: '.rednote.com', name: 'web_session', exp: now + 30 * 864e5 }],
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, 'xhs@号2');
  assert.equal(rows[0].state, 'ok');
});

test('前端「检查」按钮点击即显示检查中，结束后提示结果与页面昵称', async () => {
  const source = file => fs.readFileSync(new URL('../src/web/' + file, import.meta.url), 'utf8');
  const page = source('pages.html').match(/<script>([\s\S]*?)<\/script>/)[1].replace(/^load\(\); setInterval[^\n]*/m, '');
  const elements = new Map([['#app', { querySelectorAll: () => [] }]]);
  const listeners = {}, toasts = [];
  let stage = 'before';
  const makeOverview = () => ({
    health: {
      nas: true, chrome: true, login: {},
      platforms: [
        {
          id: 'xhs@hao2', basePlatform: 'xhs', name: '小红书 · 号2',
          state: stage === 'done' ? 'ok' : 'out',
          verifiedNickname: stage === 'done' ? '小羽毛' : '',
          reason: stage === 'done' ? '已核对昵称：小羽毛 · 海外版 rednote' : '跳到了登录页',
          canAct: true,
        },
      ],
    },
    groups: [{
      id: 'hao2', name: '小羽毛', topic: '擦边', enabled: true,
      slots: [{
        platform: 'xhs', platformName: '小红书', accountId: 'hao2', targetId: 'xhs@hao2', name: '号2',
        loginState: stage === 'done' ? 'ok' : 'out',
        verifiedNickname: stage === 'done' ? '小羽毛' : '',
        loginReason: stage === 'done' ? '已核对昵称：小羽毛 · 海外版 rednote' : '跳到了登录页',
        disabled: false,
      }],
    }],
    actions: stage === 'running'
      ? [{ type: 'doctor', platform: 'xhs@hao2', group: '', done: false, ok: null, startedAt: new Date().toISOString() }]
      : stage === 'done'
        ? [{ type: 'doctor', platform: 'xhs@hao2', group: '', done: true, ok: true, startedAt: '2026-12-01T00:00:00.000Z', endedAt: '2026-12-01T00:00:02.000Z' }]
        : [],
    siteOn: false, episodes: [], followers: [], feed: [],
  });
  let resolveAction;
  const ctx = vm.createContext({
    location: { hash: '#/groups', search: '' }, setInterval() {}, clearInterval() {}, setTimeout() {}, addEventListener() {},
    document: {
      createElement: () => ({}), querySelector: s => elements.get(s) || null,
      addEventListener(type, cb) { (listeners[type] ||= []).push(cb); }, body: { append() {} },
    },
    confirm: () => true,
    fetch: async (url) => {
      if (url === '/api/action') {
        await new Promise(r => { resolveAction = r; });
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      if (url === '/api/overview') return { ok: true, status: 200, json: async () => makeOverview() };
      if (url === '/api/groups') return { ok: true, status: 200, json: async () => ({ groups: makeOverview().groups, availableAccounts: { douyin: [], xhs: [], bilibili: [] }, knownChannels: [] }) };
      return { ok: false, status: 404, json: async () => null };
    },
  });
  vm.runInContext(source('mt.js'), ctx);
  vm.runInContext(page, ctx);
  ctx.toast = (m) => toasts.push(m);

  await vm.runInContext('load()', ctx);
  assert.match(elements.get('#app').innerHTML, />检查<\/button>/);
  assert.match(elements.get('#app').innerHTML, /跳到了登录页/);

  // 点击检查按钮：甚至在 /api/action 返回之前，按钮与状态标签立刻变成「检查中…」
  const chip = { className: 'st-chip not_logged_in', innerHTML: '<i>✕</i>未登录' };
  const btn = {
    textContent: '检查',
    disabled: false,
    dataset: { act: JSON.stringify({ type: 'doctor', platform: 'xhs@hao2' }) },
    closest: () => ({ querySelector: () => chip }),
  };
  const clickPromise = listeners.click[0]({ target: { closest: s => s === '[data-act]' ? btn : null } });
  assert.equal(btn.textContent, '检查中…');
  assert.equal(chip.className, 'st-chip checking');
  assert.match(chip.innerHTML, /检查中…/);

  // 请求返回、后台运行中：重画页面后依然显示「检查中…」
  stage = 'running';
  resolveAction();
  await clickPromise;
  const runningHtml = elements.get('#app').innerHTML;
  assert.match(runningHtml, /st-chip checking.*检查中…/);
  assert.match(runningHtml, />检查中…<\/button>/);

  // 检查结束：toast 带昵称，表格行显示「已登录」与「小羽毛」
  stage = 'done';
  await vm.runInContext('load()', ctx);
  assert.ok(toasts.some(t => /小红书 · 号2：已登录（小羽毛）/.test(t)), `完成 toast 应含结果与昵称，实际: ${JSON.stringify(toasts)}`);
  const doneHtml = elements.get('#app').innerHTML;
  assert.match(doneHtml, /已登录/);
  assert.match(doneHtml, /小羽毛/);
});
