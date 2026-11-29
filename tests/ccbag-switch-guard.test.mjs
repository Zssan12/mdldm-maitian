// 验证后台自动切号前先检查 Muse-1 占用（防空白页间隙误杀 CCBagB），以及切回原号后立刻重新拉起 CCBagB 不留死 socket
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
def active(): return json.load(open(os.path.join(root, 'accounts.json')))['active']
for line in sys.stdin:
    m = json.loads(line)
    if 'id' not in m: continue
    if m['method'] == 'initialize':
        with open(os.path.join(root, 'init.log'), 'a') as f:
            f.write(active() + '\n')
        res = {'protocolVersion': '2024-11-05'}
    elif m['method'] == 'tools/call':
        name = m['params']['name']
        text = '## Pages\n1: about:blank [selected]' if name == 'list_pages' else 'ok'
        res = {'content': [{'type': 'text', 'text': text}]}
    else:
        res = {}
    print(json.dumps({'jsonrpc': '2.0', 'id': m['id'], 'result': res}), flush=True)
`;

const FAKE_SWITCH = String.raw`
import json, sys, os
root = os.path.dirname(os.path.abspath(__file__))
f = os.path.join(root, 'accounts.json'); t = json.load(open(f))
assert sys.argv[1] == 'use' and sys.argv[3] == '--stop'
t['active'] = sys.argv[2]
json.dump(t, open(f, 'w'), ensure_ascii=False)
print('已切到 ' + sys.argv[2])
`;

test('后台切号在 Muse-1 占着 tasks.json 时必须拦截；无占用切完回原号后立即重启 CCBagB', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'maitian-switch-guard-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cfgPath = path.join(dir, 'config.json');
  const tasksPath = path.join(dir, 'tasks.json');
  await writeFile(cfgPath, JSON.stringify({
    driver: 'direct',
    douyinAccounts: [
      { id: 'jieguang', name: '借光', ccbagAccount: '借光' },
      { id: 'hao2', name: '号2', ccbagAccount: '号2' },
    ],
  }));
  await writeFile(path.join(dir, 'accounts.json'), JSON.stringify({
    active: '借光',
    accounts: { 借光: {}, 号2: {} },
  }));
  await writeFile(path.join(dir, 'ccbag-mcp.py'), FAKE_MCP);
  await writeFile(path.join(dir, 'douyin-account.py'), FAKE_SWITCH);
  // 1) Muse-1 has a running task even though browser pages only have about:blank
  await writeFile(tasksPath, JSON.stringify({
    img_busy: { id: 'img_busy', object: 'image', status: 'running', slot: 1, created_at: Math.floor(Date.now() / 1000) },
  }));

  const env = { ...process.env, MAITIAN_CONFIG: cfgPath, MAITIAN_MUSE_TASKS: tasksPath, CCBAG_ROOT: dir, HUB_NO_WEB: '1' };
  const script1 = `
    import assert from 'node:assert/strict';
    import { withBrowser, closeConnection } from ${JSON.stringify(path.join(ROOT, 'src/chrome-shim.mjs'))};
    await assert.rejects(
      withBrowser({ platform: 'douyin', accountId: 'hao2' }, async () => 'should-not-run'),
      /CCBagB 正在被占用.*Muse 正在生成图片/
    );
    closeConnection();
  `;
  execFileSync(process.execPath, ['--input-type=module', '-e', script1], { env, encoding: 'utf8' });
  assert.equal(JSON.parse(await readFile(path.join(dir, 'accounts.json'), 'utf8')).active, '借光', '有 Muse-1 占用时不得切号');

  // 2) Clear busy task: runBrowserGroups switches 借光 -> 号2 -> back to 借光 and must re-init CCBagB on 借光!
  await writeFile(tasksPath, JSON.stringify({}));
  const script2 = `
    import { runBrowserGroups, withBrowser, launchChrome, closeConnection } from ${JSON.stringify(path.join(ROOT, 'src/chrome-shim.mjs'))};
    await withBrowser({ platform: 'douyin', accountId: 'hao2' }, async () => { await launchChrome(); });
    await runBrowserGroups([{ platform: 'douyin', accountId: 'hao2' }], x => x, async () => {});
    closeConnection();
  `;
  execFileSync(process.execPath, ['--input-type=module', '-e', script2], { env, encoding: 'utf8' });
  assert.equal(JSON.parse(await readFile(path.join(dir, 'accounts.json'), 'utf8')).active, '借光');
  const inits = (await readFile(path.join(dir, 'init.log'), 'utf8')).trim().split('\n');
  // Last initialize after restore MUST be on 借光 (proving CCBagB was restarted after switching back)
  assert.equal(inits[inits.length - 1], '借光', `切回原号后应立刻重新拉起 CCBagB，实际 init 记录：${inits.join(',')}`);
});
