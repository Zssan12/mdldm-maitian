// 验证后台自动开页绝不传 forHuman:true，而人点「去登录」（含多 URL 批量打开）全部传 forHuman:true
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
    except Exception: return {'next': 2, 'pages': [{'id': 1, 'url': 'about:blank'}]}
def save(s): json.dump(s, open(state_f, 'w'))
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
        name, a, s = m['params']['name'], m['params']['arguments'], load()
        with open(os.path.join(root, 'calls.jsonl'), 'a') as f:
            f.write(json.dumps({'name': name, 'args': a}, ensure_ascii=False) + '\n')
        text = ''
        if name == 'list_pages': text = listing(s)
        elif name == 'new_page':
            pid = s['next']; s['next'] += 1
            s['pages'].append({'id': pid, 'url': a['url']})
            save(s); text = listing(s, pid)
        elif name == 'close_page':
            s['pages'] = [p for p in s['pages'] if p['id'] != a['pageId']]
            save(s); text = listing(s)
        elif name == 'evaluate_script':
            text = '{"ok":true}'
        res = {'content': [{'type': 'text', 'text': text}]}
    print(json.dumps({'jsonrpc': '2.0', 'id': m['id'], 'result': res}), flush=True)
`;

test('后台 withTab 不传 forHuman，人点 openForLogin 全部 URL 均传 forHuman:true', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'maitian-bg-virtual-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cfgPath = path.join(dir, 'config.json');
  await writeFile(cfgPath, JSON.stringify({ driver: 'direct' }));
  await writeFile(path.join(dir, 'accounts.json'), JSON.stringify({ active: '借光', accounts: { 借光: {} } }));
  await writeFile(path.join(dir, 'ccbag-mcp.py'), FAKE_MCP);

  const script = `
    import * as drv from ${JSON.stringify(path.join(ROOT, 'src/driver.mjs'))};
    await drv.withTab('https://api.bilibili.com/x/web-interface/nav', async () => 'ok', { wait: 10 });
    await drv.openForLogin(['https://member.bilibili.com/', 'https://creator.douyin.com/']);
    await drv.close();
  `;
  execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, MAITIAN_CONFIG: cfgPath, CCBAG_ROOT: dir, HUB_NO_WEB: '1' },
    encoding: 'utf8',
  });

  const calls = (await readFile(path.join(dir, 'calls.jsonl'), 'utf8')).trim().split('\n').map(l => JSON.parse(l));
  const newPages = calls.filter(c => c.name === 'new_page');
  assert.equal(newPages.length, 3);
  assert.equal(newPages[0].args.forHuman, undefined, '后台 withTab 不得传 forHuman');
  assert.equal(newPages[1].args.forHuman, true, 'openForLogin 第 1 个 URL 必须传 forHuman:true');
  assert.equal(newPages[2].args.forHuman, true, 'openForLogin 第 2 个 URL 也必须传 forHuman:true');
});
