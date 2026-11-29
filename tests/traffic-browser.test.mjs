// z家 的浏览器操作都走 CCBagB：用假的 CCBagB 中继（临时目录里的 ccbag-mcp.py / douyin-account.py）验证
// 开页、求值、认领、关页、按号切换和「别的活开着页面就不切」，不碰真实浏览器。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const FAKE_MCP = String.raw`
import json, sys, os
root = os.path.dirname(os.path.abspath(__file__))
state_f = os.path.join(root, 'pages.json')
def load():
    try: return json.load(open(state_f))
    except Exception: return {'next': 1, 'pages': []}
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
        with open(os.path.join(root, 'calls.log'), 'a') as f: f.write(active() + ' ' + name + '\n')
        text = ''
        if name == 'list_pages': text = listing(s)
        elif name == 'new_page':
            pid = s['next']; s['next'] += 1; s['pages'].append({'id': pid, 'url': a['url']}); save(s); text = listing(s, pid)
        elif name == 'close_page': s['pages'] = [p for p in s['pages'] if p['id'] != a['pageId']]; save(s); text = listing(s)
        elif name == 'navigate_page':
            for p in s['pages']:
                if p['id'] == a['pageId']: p['url'] = a['url']; p['init'] = a.get('initScript')
            save(s); text = 'ok'
        elif name == 'evaluate_script':
            p = next(p for p in s['pages'] if p['id'] == a['pageId'])
            if 'boom' in a['function']:
                res = {'isError': True, 'content': [{'type': 'text', 'text': 'Error: boom'}]}
            else:
                text = 'Script ran on page and returned:\n` + '```json' + String.raw`\n' + json.dumps({'account': active(), 'url': p['url'], 'init': p.get('init')}) + '\n` + '```' + String.raw`'
        if not res: res = {'content': [{'type': 'text', 'text': text}]}
    print(json.dumps({'jsonrpc': '2.0', 'id': m['id'], 'result': res}), flush=True)
`;
const FAKE_SWITCH = String.raw`
import json, sys, os
root = os.path.dirname(os.path.abspath(__file__))
f = os.path.join(root, 'accounts.json'); t = json.load(open(f))
assert sys.argv[1:3] and sys.argv[1] == 'use' and sys.argv[3] == '--stop'
t['active'] = sys.argv[2]; json.dump(t, open(f, 'w'), ensure_ascii=False)
open(os.path.join(root, 'pages.json'), 'w').write(json.dumps({'next': 100, 'pages': []}))
print('已切到 ' + sys.argv[2])
`;

test('z家 在 CCBagB 里开页、求值、认领、关页，并按号切换 CCBagB', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'maitian-ccbag-shim-'));
  const cfg = path.join(dir, 'cfg.json'), tasksPath = path.join(dir, 'muse-tasks.json'), dbPath = path.join(dir, 'hub.db');
  const prev = { c: process.env.MAITIAN_CONFIG, r: process.env.CCBAG_ROOT, t: process.env.MAITIAN_MUSE_TASKS, d: process.env.MAITIAN_DB };
  process.env.MAITIAN_CONFIG = cfg; process.env.CCBAG_ROOT = dir; process.env.MAITIAN_MUSE_TASKS = tasksPath; process.env.MAITIAN_DB = dbPath;
  await writeFile(tasksPath, JSON.stringify({}));
  await writeFile(cfg, JSON.stringify({ driver: 'direct', douyinAccounts: [{ id: 'jieguang', name: '借光', ccbagAccount: '借光' }, { id: 'hao2', name: '号2', ccbagAccount: '号2' }] }));
  await writeFile(path.join(dir, 'accounts.json'), JSON.stringify({ active: '借光', accounts: { 借光: {}, 号2: {} } }));
  await writeFile(path.join(dir, 'ccbag-mcp.py'), FAKE_MCP);
  await writeFile(path.join(dir, 'douyin-account.py'), FAKE_SWITCH);
  await writeFile(path.join(dir, 'pages.json'), JSON.stringify({ next: 2, pages: [{ id: 1, url: 'https://example.test/adopt' }] }));
  const { chrome, withBrowser, adoptTargets, closeConnection } = await import('../src/chrome-shim.mjs');
  t.after(async () => {
    closeConnection();
    if (prev.c === undefined) delete process.env.MAITIAN_CONFIG; else process.env.MAITIAN_CONFIG = prev.c;
    if (prev.r === undefined) delete process.env.CCBAG_ROOT; else process.env.CCBAG_ROOT = prev.r;
    if (prev.t === undefined) delete process.env.MAITIAN_MUSE_TASKS; else process.env.MAITIAN_MUSE_TASKS = prev.t;
    if (prev.d === undefined) delete process.env.MAITIAN_DB; else process.env.MAITIAN_DB = prev.d;
    await rm(dir, { recursive: true, force: true });
  });
  const ev = (id, expression) => chrome.debugger.sendCommand({ tabId: id }, 'Runtime.evaluate', { expression });

  // 默认（没指定号）用 CCBagB 当前号
  const tab = await chrome.tabs.create({ url: 'https://example.test/a' });
  assert.deepEqual((await ev(tab.id, 'location.href')).result.value, { account: '借光', url: 'https://example.test/a', init: null });
  assert.match((await ev(tab.id, 'boom')).exceptionDetails.text, /boom/);
  await chrome.debugger.sendCommand({ tabId: tab.id }, 'Page.addScriptToEvaluateOnNewDocument', { source: 'window.x=1' });
  await chrome.debugger.sendCommand({ tabId: tab.id }, 'Page.navigate', { url: 'https://example.test/b' });
  assert.equal((await ev(tab.id, '1')).result.value.init, 'window.x=1');
  const [adopted] = await adoptTargets(/\/adopt$/);
  assert.equal((await chrome.tabs.get(adopted)).url, 'https://example.test/adopt');

  // 别的页面还开着：不切号，报清楚
  const hao2 = { platform: 'douyin', accountId: 'hao2', name: '号2' };
  await assert.rejects(withBrowser(hao2, () => chrome.tabs.create({ url: 'https://example.test/c' })), /没切到「号2」/);
  await chrome.tabs.remove([tab.id, adopted]);

  // 页面都关了：切到号2 再操作，同号操作在号2 里做
  const r = await withBrowser(hao2, async () => { const t2 = await chrome.tabs.create({ url: 'https://example.test/c' }); const v = (await ev(t2.id, '1')).result.value; await chrome.tabs.remove(t2.id); return v; });
  assert.equal(r.account, '号2');
  // 做完切回原来的号
  assert.equal(JSON.parse(await readFile(path.join(dir, 'accounts.json'), 'utf8')).active, '借光');
  // 借光的操作和号2 的操作排队，不会在号2 的资料夹里跑借光的活
  const jg = { platform: 'douyin', accountId: 'jieguang', name: '借光' };
  const [a, b] = await Promise.all([
    withBrowser(hao2, async () => { const t3 = await chrome.tabs.create({ url: 'https://example.test/d' }); const v = (await ev(t3.id, '1')).result.value.account; await chrome.tabs.remove(t3.id); return v; }),
    withBrowser(jg, async () => { const t4 = await chrome.tabs.create({ url: 'https://example.test/e' }); const v = (await ev(t4.id, '1')).result.value.account; await chrome.tabs.remove(t4.id); return v; }),
  ]);
  assert.deepEqual([a, b], ['号2', '借光']);
  assert.equal(JSON.parse(await readFile(path.join(dir, 'accounts.json'), 'utf8')).active, '借光');
});
