// 验证 B 站「去登录」根因修复：
// 1. parsePages 正确解析带标题的 `id: 标题 (url) [selected]` 格式
// 2. 人主动点「去登录」（stay:true）在旧资料夹仍有空闲页面（如 Chat / 创作中心）时仍能正常切号；后台自动任务（stay:false）照旧拦截
// 3. openTargetLogin / openForLogin 调 CCBagB new_page 时传 forHuman:true（单开主屏窗口置前）
// 4. `hub login --only bilibili`（借光默认号）和 `--only bilibili@hao2` 都能切到对应 CCBagB 资料夹并带 forHuman:true 打开登录页
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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
    lines = ['## Pages']
    for p in s['pages']:
        label = f"{p['title']} ({p['url']})" if p.get('title') else p['url']
        lines.append(f"{p['id']}: {label}" + (' [selected]' if p['id'] == sel else ''))
    return '\n'.join(lines)
for line in sys.stdin:
    m = json.loads(line)
    if 'id' not in m: continue
    res = {}
    if m['method'] == 'tools/call':
        name, a, s = m['params']['name'], m['params']['arguments'], load()
        with open(os.path.join(root, 'calls.jsonl'), 'a') as f:
            f.write(json.dumps({'account': active(), 'name': name, 'args': a}, ensure_ascii=False) + '\n')
        text = ''
        if name == 'list_pages': text = listing(s)
        elif name == 'new_page':
            pid = s['next']; s['next'] += 1
            s['pages'].append({'id': pid, 'title': '账号登录', 'url': a['url']})
            save(s); text = listing(s, pid)
        elif name == 'close_page':
            s['pages'] = [p for p in s['pages'] if p['id'] != a['pageId']]
            save(s); text = listing(s)
        res = {'content': [{'type': 'text', 'text': text}]}
    print(json.dumps({'jsonrpc': '2.0', 'id': m['id'], 'result': res}), flush=True)
`;

const FAKE_SWITCH = String.raw`
import json, sys, os
root = os.path.dirname(os.path.abspath(__file__))
f = os.path.join(root, 'accounts.json'); t = json.load(open(f))
assert sys.argv[1] == 'use' and sys.argv[3] == '--stop'
t['active'] = sys.argv[2]
json.dump(t, open(f, 'w'), ensure_ascii=False)
open(os.path.join(root, 'pages.json'), 'w').write(json.dumps({'next': 10, 'pages': [{'id': 1, 'url': 'about:blank'}]}))
print('已切到 ' + sys.argv[2])
`;

test('parsePages 解析带标题的页面列表与纯 URL 列表', async () => {
  const { parsePages } = await import('../src/ccbag.mjs');
  assert.deepEqual(parsePages([
    '## Pages',
    '5: about:blank [selected]',
    '6: 账号登录 (https://passport.bilibili.com/login?gourl=https%3A%2F%2Fmember.bilibili.com%2F)',
    '7: 抖音创作者中心 (https://creator.douyin.com/creator-micro/content/upload) [selected]',
  ].join('\n')), [
    { id: 5, url: 'about:blank', selected: true },
    { id: 6, url: 'https://passport.bilibili.com/login?gourl=https%3A%2F%2Fmember.bilibili.com%2F', selected: false },
    { id: 7, url: 'https://creator.douyin.com/creator-micro/content/upload', selected: true },
  ]);
});

test('B站「去登录」：旧资料夹有空闲页面时仍能切号，且带 forHuman:true 打开登录页（含默认借光号与隔离号2）', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'maitian-bili-login-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const cfgPath = path.join(dir, 'config.json');
  await writeFile(cfgPath, JSON.stringify({
    driver: 'direct',
    bilibiliAccounts: [
      { id: 'default', name: '借光', uid: '', enabled: true },
      { id: 'hao2', name: '号2', uid: '', enabled: true },
      { id: 'hao3', name: '号3', uid: '', enabled: true },
    ],
    douyinAccounts: [
      { id: 'jieguang', name: '借光', ccbagAccount: '借光', enabled: true },
      { id: 'hao2', name: '号2', ccbagAccount: '号2', enabled: true },
      { id: 'hao3', name: '号3', ccbagAccount: '号3', enabled: true },
    ],
  }, null, 2));
  await writeFile(path.join(dir, 'accounts.json'), JSON.stringify({
    active: '号3',
    accounts: { 借光: {}, 号2: {}, 号3: {} },
  }));
  await writeFile(path.join(dir, 'ccbag-mcp.py'), FAKE_MCP);
  await writeFile(path.join(dir, 'douyin-account.py'), FAKE_SWITCH);
  // 复现 11-30 03:37 现场：CCBagB 当前在「号3」，且还开着 1 个 Chat 页面
  await writeFile(path.join(dir, 'pages.json'), JSON.stringify({
    next: 2,
    pages: [{ id: 1, title: 'Chat', url: 'https://www.muse.ai/chat' }],
  }));

  const env = { ...process.env, MAITIAN_CONFIG: cfgPath, CCBAG_ROOT: dir, HUB_NO_WEB: '1' };

  // 1) 点 B站·号2「去登录」：应能越过号3 的空闲 Chat 页面，切到「号2」并带 forHuman:true 打开 B站登录页
  const outHao2 = execFileSync(process.execPath, [path.join(ROOT, 'src/hub.mjs'), 'login', '--only', 'bilibili@hao2'], { env, encoding: 'utf8' });
  assert.match(outHao2, /B站 · 号2.*CCBagB「号2」/);
  assert.equal(JSON.parse(await readFile(path.join(dir, 'accounts.json'), 'utf8')).active, '号2');

  // 2) 点 B站·借光（默认号 bilibili，无 @）「去登录」：此前被漏进 openForLogin 不切号，现在也应切到「借光」并带 forHuman:true
  const outJg = execFileSync(process.execPath, [path.join(ROOT, 'src/hub.mjs'), 'login', '--only', 'bilibili'], { env, encoding: 'utf8' });
  assert.match(outJg, /B站 · 借光.*CCBagB「借光」/);
  assert.equal(JSON.parse(await readFile(path.join(dir, 'accounts.json'), 'utf8')).active, '借光');

  const calls = (await readFile(path.join(dir, 'calls.jsonl'), 'utf8')).trim().split('\n').map(l => JSON.parse(l));
  const newPages = calls.filter(c => c.name === 'new_page');
  assert.equal(newPages.length, 2);
  assert.equal(newPages[0].account, '号2');
  assert.equal(newPages[0].args.forHuman, true);
  assert.match(newPages[0].args.url, /member\.bilibili\.com/);
  assert.equal(newPages[1].account, '借光');
  assert.equal(newPages[1].args.forHuman, true);
  assert.match(newPages[1].args.url, /member\.bilibili\.com/);
});
