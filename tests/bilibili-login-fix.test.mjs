// 验证 B 站「去登录」根因修复及切号占用保护：
// 1. parsePages 正确解析带标题的 `id: 标题 (url) [selected]` 格式
// 2. 空闲 Chat 页（MuseBridge tasks.json 无在跑 1 号任务、hub.db 无在跑发布）时，人点「去登录」直接切号并带 forHuman:true 打开（含默认借光号与隔离号2）
// 3. MuseBridge 1 号槽位有在跑任务（或 hub.db 有在跑发布任务）时：CLI 与 POST /api/action 均拦截切号，返回 409 CCBAG_BUSY 及具体占用者，不切号；仅 2–5 号槽位在跑不拦截
// 4. 用户二次确认（force: true / --force）后放行切号并带 forHuman:true 打开登录页
// 5. 前端 pages.html 含二次确认弹窗及「仍然切号（会中断它）」按钮
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import net from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  s.on('error', reject);
});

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

async function setupEnv(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'maitian-bili-login-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const cfgPath = path.join(dir, 'config.json');
  const dbPath = path.join(dir, 'hub.db');
  const museTasksPath = path.join(dir, 'muse-tasks.json');
  const port = await freePort();
  await writeFile(cfgPath, JSON.stringify({
    driver: 'direct',
    web: { port, key: 'test-bili-key' },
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
  await writeFile(path.join(dir, 'pages.json'), JSON.stringify({
    next: 2,
    pages: [{ id: 1, title: 'Chat', url: 'https://www.muse.ai/chat' }],
  }));
  await writeFile(museTasksPath, JSON.stringify({}));
  return {
    dir,
    cfgPath,
    dbPath,
    museTasksPath,
    env: {
      ...process.env,
      MAITIAN_CONFIG: cfgPath,
      MAITIAN_DB: dbPath,
      MAITIAN_MUSE_TASKS: museTasksPath,
      CCBAG_ROOT: dir,
      HUB_NO_WEB: '1',
    },
  };
}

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

test('空闲 Chat 页且无在跑任务时，B站「去登录」直接切号并带 forHuman:true 打开（含默认借光号与隔离号2）', async (t) => {
  const { dir, museTasksPath, env } = await setupEnv(t);
  // 2 号槽位（AliasMode，非 CCBagB）有在跑任务也不应拦 CCBagB 切号
  await writeFile(museTasksPath, JSON.stringify({
    vid_slot2: { id: 'vid_slot2', object: 'video', status: 'running', slot: 2, created_at: Math.floor(Date.now() / 1000) - 90 },
  }));

  const outHao2 = execFileSync(process.execPath, [path.join(ROOT, 'src/hub.mjs'), 'login', '--only', 'bilibili@hao2'], { env, encoding: 'utf8' });
  assert.match(outHao2, /B站 · 号2.*CCBagB「号2」/);
  assert.equal(JSON.parse(await readFile(path.join(dir, 'accounts.json'), 'utf8')).active, '号2');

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

test('MuseBridge 1 号槽位在跑任务或 z家 正在发布时拦截切号并提示具体占用者，二次确认 force 后放行', async (t) => {
  const { dir, dbPath, museTasksPath, env } = await setupEnv(t);
  // 造一条 MuseBridge 1 号槽位正在生成视频的任务
  await writeFile(museTasksPath, JSON.stringify({
    vid_busy: {
      id: 'vid_busy',
      object: 'video',
      status: 'running',
      progress: 42,
      slot: 1,
      created_at: Math.floor(Date.now() / 1000) - 180,
    },
  }));

  // 1) CLI 不带 --force 应被拦截，不切号且报错写明 Muse 正在生成视频
  let cliErr = '';
  try {
    execFileSync(process.execPath, [path.join(ROOT, 'src/hub.mjs'), 'login', '--only', 'bilibili@hao2'], { env, encoding: 'utf8', stdio: 'pipe' });
    assert.fail('Muse 1 号在跑时不应直接切号');
  } catch (e) {
    cliErr = (e.stderr || '') + (e.stdout || '');
  }
  assert.match(cliErr, /Muse 正在生成视频.*进度 42%/);
  assert.equal(JSON.parse(await readFile(path.join(dir, 'accounts.json'), 'utf8')).active, '号3');

  // 2) 起隔离 Web 服务测 POST /api/action：首次点「去登录」返回 409 CCBAG_BUSY + 占用详情；用户二次确认 force:true 后放行切号
  const webEnv = { ...env };
  delete webEnv.HUB_NO_WEB;
  const child = spawn(process.execPath, [path.join(ROOT, 'src/hub.mjs'), 'web'], { env: webEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => { try { child.kill('SIGTERM'); } catch {} });
  const baseUrl = await new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error(`web start timeout: ${out}`)), 10000);
    child.stdout.on('data', d => {
      out += d;
      const m = out.match(/http:\/\/localhost:(\d+)\/\?key=(\S+)/);
      if (m) { clearTimeout(timer); resolve(`http://127.0.0.1:${m[1]}`); }
    });
    child.stderr.on('data', d => { out += d; });
    child.on('exit', c => { clearTimeout(timer); reject(new Error(`web exited ${c}: ${out}`)); });
  });

  const authRes = await fetch(`${baseUrl}/?key=test-bili-key`, { redirect: 'manual' });
  const cookie = authRes.headers.get('set-cookie')?.split(';')[0] || '';
  const headers = { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) };

  // 2a) 首次点击 bilibili@hao2 去登录 -> 409 CCBAG_BUSY
  const rBusy = await fetch(`${baseUrl}/api/action`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ type: 'login', platform: 'bilibili@hao2' }),
  });
  assert.equal(rBusy.status, 409);
  const busyBody = await rBusy.json();
  assert.equal(busyBody.code, 'CCBAG_BUSY');
  assert.equal(busyBody.currentAccount, '号3');
  assert.equal(busyBody.targetAccount, '号2');
  assert.match(busyBody.jobs[0].label, /Muse 正在生成视频.*进度 42%/);
  assert.equal(JSON.parse(await readFile(path.join(dir, 'accounts.json'), 'utf8')).active, '号3');

  // 2b) 点当前同号 bilibili@hao3 去登录（不需要切号、不重启浏览器）-> 200 放行
  const rSame = await fetch(`${baseUrl}/api/action`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ type: 'login', platform: 'bilibili@hao3' }),
  });
  assert.equal(rSame.status, 200);

  // 2c) 清掉 Muse 任务，改为 hub.db 中 z家 正在发布 -> 同样返回 409 CCBAG_BUSY 并指出 z家 正在发布
  await writeFile(museTasksPath, JSON.stringify({}));
  const db = new DatabaseSync(dbPath);
  db.prepare("INSERT OR REPLACE INTO episodes (id, episode, name, dir, created_at) VALUES ('ep1', 1, '测试期', '/tmp', '2026-11-30')").run();
  db.prepare("INSERT OR REPLACE INTO tasks (episode_id, platform, state, detail, updated_at) VALUES ('ep1', 'douyin@hao3', 'running', '上传中', '2026-11-30')").run();
  db.close();
  const rPub = await fetch(`${baseUrl}/api/action`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ type: 'login', platform: 'bilibili@hao2' }),
  });
  assert.equal(rPub.status, 409);
  const pubBody = await rPub.json();
  assert.equal(pubBody.code, 'CCBAG_BUSY');
  assert.match(pubBody.jobs.map(j => j.label).join(' '), /z家 正在发布.*测试期/);

  // 2d) 用户二次确认「仍然切号（会中断它）」(force: true) -> 200 并真实切到「号2」
  const rForce = await fetch(`${baseUrl}/api/action`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ type: 'login', platform: 'bilibili@hao2', force: true }),
  });
  assert.equal(rForce.status, 200);
  // 等待子进程完成切号
  for (let i = 0; i < 30; i++) {
    if (JSON.parse(await readFile(path.join(dir, 'accounts.json'), 'utf8')).active === '号2') break;
    await new Promise(r => setTimeout(r, 100));
  }
  assert.equal(JSON.parse(await readFile(path.join(dir, 'accounts.json'), 'utf8')).active, '号2');

  // 3) 前端 pages.html 含二次确认弹窗和按钮文案
  const html = await readFile(path.join(ROOT, 'src/web/pages.html'), 'utf8');
  assert.match(html, /confirmForceSwitchDialog/);
  assert.match(html, /仍然切号（会中断它）/);
});
