import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// 模拟真实 Chrome DevTools MCP 行为：最后一页关不掉，且 new_page 超时时页面已建出。
const FAKE_MCP = String.raw`
import json, sys, os, re
root = os.path.dirname(os.path.abspath(__file__))
state_f = os.path.join(root, 'pages.json')
def load():
    try: return json.load(open(state_f))
    except Exception: return {'next': 2, 'pages': [{'id': 1, 'url': 'about:blank'}]}
def save(s): json.dump(s, open(state_f, 'w'))
def active(): return json.load(open(os.path.join(root, 'accounts.json')))['active']
def listing(s, sel=None):
    return '## Pages\n' + '\n'.join(f"{p['id']}: {p['url']}" + (' [selected]' if p['id'] == sel else '') for p in s['pages'])
for line in sys.stdin:
    m = json.loads(line)
    if 'id' not in m: continue
    res = {}
    if m['method'] == 'tools/call':
        name, a, s = m['params']['name'], m['params']['arguments'], load()
        with open(os.path.join(root, 'calls.log'), 'a') as f:
            f.write(active() + ' ' + name + ' ' + json.dumps(a, ensure_ascii=False) + '\n')
        if name == 'list_pages':
            res = {'content': [{'type': 'text', 'text': listing(s)}]}
        elif name == 'new_page':
            pid = s['next']; s['next'] += 1
            s['pages'].append({'id': pid, 'url': a['url']})
            save(s)
            if 'timeout-leak' in a['url']:
                res = {'isError': True, 'content': [{'type': 'text', 'text': 'Error: Navigation timeout of 30000 ms exceeded'}]}
            else:
                res = {'content': [{'type': 'text', 'text': listing(s, pid)}]}
        elif name == 'evaluate_script':
            page = next((p for p in s['pages'] if p['id'] == a.get('pageId')), None)
            fn = a.get('function') or ''
            out = {'__undef': 1}
            if page is not None and 'location.replace' in fn:
                murl = re.search(r'location\.replace\((?:\\?")([^"\\]+)(?:\\?")\)', fn)
                if murl:
                    page['url'] = murl.group(1)
                    save(s)
            elif page is not None and 'document.readyState' in fn:
                out = {'href': page['url'], 'rs': 'interactive' if page['url'].startswith('http') else 'complete'}
            res = {'content': [{'type': 'text', 'text': json.dumps(out)}]}
        elif name == 'close_page':
            if len(s['pages']) <= 1:
                res = {'isError': True, 'content': [{'type': 'text', 'text': 'The last open page cannot be closed.'}]}
            else:
                s['pages'] = [p for p in s['pages'] if p['id'] != a['pageId']]
                save(s)
                res = {'content': [{'type': 'text', 'text': listing(s)}]}
        elif name == 'navigate_page':
            for p in s['pages']:
                if p['id'] == a['pageId']: p['url'] = a['url']
            save(s)
            res = {'content': [{'type': 'text', 'text': 'ok'}]}
    print(json.dumps({'jsonrpc': '2.0', 'id': m['id'], 'result': res}), flush=True)
`;

const FAKE_SWITCH = String.raw`
import json, sys, os
root = os.path.dirname(os.path.abspath(__file__))
f = os.path.join(root, 'accounts.json'); t = json.load(open(f))
target = sys.argv[2]
with open(os.path.join(root, 'switch.log'), 'a') as lf:
    lf.write(t['active'] + '->' + target + '\n')
t['active'] = target
json.dump(t, open(f, 'w'), ensure_ascii=False)
open(os.path.join(root, 'pages.json'), 'w').write(json.dumps({'next': 10, 'pages': [{'id': 1, 'url': 'about:blank'}]}))
print('已切到 ' + target)
`;

test('last-tab cleanup, new_page timeout orphan cleanup, browser grouping, and default-account routing', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'maitian-ccbag-group-'));
  const cfg = path.join(dir, 'cfg.json');
  const prev = { c: process.env.MAITIAN_CONFIG, r: process.env.CCBAG_ROOT };
  process.env.MAITIAN_CONFIG = cfg;
  process.env.CCBAG_ROOT = dir;
  await writeFile(cfg, JSON.stringify({
    driver: 'direct',
    douyinAccounts: [
      { id: 'jieguang', name: '借光', ccbagAccount: '借光' },
      { id: 'hao2', name: '号2', ccbagAccount: '号2' },
    ],
    bilibiliAccounts: [
      { id: 'default', name: '借光' },
      { id: 'hao2', name: '号2' },
      { id: 'hao3', name: '号3' },
    ],
  }));
  await writeFile(path.join(dir, 'accounts.json'), JSON.stringify({
    active: '号2',
    accounts: { 借光: {}, 号2: {}, 号3: {} },
  }));
  await writeFile(path.join(dir, 'ccbag-mcp.py'), FAKE_MCP);
  await writeFile(path.join(dir, 'douyin-account.py'), FAKE_SWITCH);
  await writeFile(path.join(dir, 'pages.json'), JSON.stringify({ next: 2, pages: [{ id: 1, url: 'https://passport.bilibili.com/login' }] }));

  const shim = await import('../src/chrome-shim.mjs');
  const drv = await import('../src/driver.mjs');
  t.after(async () => {
    shim.closeConnection();
    await drv.close();
    if (prev.c === undefined) delete process.env.MAITIAN_CONFIG; else process.env.MAITIAN_CONFIG = prev.c;
    if (prev.r === undefined) delete process.env.CCBAG_ROOT; else process.env.CCBAG_ROOT = prev.r;
    await rm(dir, { recursive: true, force: true });
  });

  // 1. 最后一页关不掉时，adopt + tabs.remove 会退回 about:blank，不会堵死后续切号
  const [adopted] = await shim.adoptTargets(/passport\.bilibili\.com/);
  assert.ok(adopted);
  await shim.chrome.tabs.remove(adopted);
  const pagesAfterRemove = JSON.parse(await readFile(path.join(dir, 'pages.json'), 'utf8')).pages;
  assert.deepEqual(pagesAfterRemove.map(p => p.url), ['about:blank']);

  // 2. new_page 超时失败时，自动清理孤儿标签页
  await assert.rejects(shim.chrome.tabs.create({ url: 'https://creator.douyin.com/timeout-leak' }), /Navigation timeout/);
  const pagesAfterLeak = JSON.parse(await readFile(path.join(dir, 'pages.json'), 'utf8')).pages;
  assert.equal(pagesAfterLeak.length, 1);
  assert.equal(pagesAfterLeak[0].url, 'about:blank');

  // 2b. interactive:true 直接走 about:blank + location.replace，跳过整页 onload 阻塞
  const directInteractiveTab = await shim.chrome.tabs.create({ url: 'https://creator.douyin.com/timeout-ready', interactive: true });
  assert.ok(directInteractiveTab.id);
  await shim.chrome.tabs.remove(directInteractiveTab.id);
  const pagesAfterInteractive = JSON.parse(await readFile(path.join(dir, 'pages.json'), 'utf8')).pages;
  assert.equal(pagesAfterInteractive.length, 1);
  assert.equal(pagesAfterInteractive[0].url, 'about:blank');

  // 3. runByBrowser 按账号合并，先跑当前激活号(号2)，号间直接切，默认平台(channels)归属借光，最后仅切回一次
  const seen = [];
  const items = [
    { id: 'bilibili', platform: 'bilibili' },
    { id: 'bilibili@hao2', platform: 'bilibili', accountId: 'hao2' },
    { id: 'bilibili@hao3', platform: 'bilibili', accountId: 'hao3' },
    { id: 'douyin@jieguang', platform: 'douyin', accountId: 'jieguang' },
    { id: 'douyin@hao2', platform: 'douyin', accountId: 'hao2' },
    { id: 'channels', platform: 'channels' },
  ];
  await drv.runByBrowser(items, async item => {
    seen.push({ id: item.id, active: shim.currentAccount() });
  });
  assert.deepEqual(seen, [
    { id: 'bilibili@hao2', active: '号2' },
    { id: 'douyin@hao2', active: '号2' },
    { id: 'bilibili', active: '借光' },
    { id: 'douyin@jieguang', active: '借光' },
    { id: 'channels', active: '借光' },
    { id: 'bilibili@hao3', active: '号3' },
  ]);
  const switches = (await readFile(path.join(dir, 'switch.log'), 'utf8')).trim().split('\n');
  assert.deepEqual(switches, ['号2->借光', '借光->号3', '号3->号2']);

  // 4. 默认平台通过 withTargetBrowser 即使停在「号2」也会切到「借光」执行，再用完切回
  let chAcct = null;
  await drv.withTargetBrowser({ id: 'channels', platform: 'channels' }, async () => { chAcct = shim.currentAccount(); });
  assert.equal(chAcct, '借光');
  assert.equal(JSON.parse(await readFile(path.join(dir, 'accounts.json'), 'utf8')).active, '号2');

  // 5. openForLogin 在未处于会话时会自动切到默认号并传 forHuman:true（stay 留在该号）
  const acct = await drv.openForLogin(['https://channels.weixin.qq.com/']);
  assert.equal(acct, '借光');
  assert.equal(JSON.parse(await readFile(path.join(dir, 'accounts.json'), 'utf8')).active, '借光');
  const calls = (await readFile(path.join(dir, 'calls.log'), 'utf8')).trim().split('\n');
  assert.match(calls.at(-1), /"forHuman":\s*true/);

  // 6. pages.html 给默认 bilibili / xhs 账号也渲染「打开登录页」按钮
  const html = await readFile(new URL('../src/web/pages.html', import.meta.url), 'utf8');
  assert.match(html, /\['bilibili',\s*'douyin',\s*'xhs'\]\.includes\(platform\(st\.id\)\)/);
});
