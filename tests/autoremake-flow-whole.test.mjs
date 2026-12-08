import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { EventEmitter } from 'node:events';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-autoremake-fw-'));
process.env.MAITIAN_CONFIG = path.join(dir, 'config.json');
process.env.MAITIAN_DB = path.join(dir, 'hub.db');
process.env.MAITIAN_LESSONS = path.join(dir, 'review-lessons.md');
process.env.MAITIAN_SKIP_BRIDGE_ROLES = '1';
process.env.MAITIAN_SKIP_BRIDGE_DISPATCH = '1';
const tpl = path.join(dir, 'tpl.json');
fs.writeFileSync(tpl, JSON.stringify({ name: 'tpl', workdir: '/nope', source: { video: '/x.mp4' } }));
fs.writeFileSync(process.env.MAITIAN_CONFIG, JSON.stringify({ name: 'z家', autoremake: { template: tpl, root: path.join(dir, 'tasks') }, groups: [] }));
await import('../src/db.mjs');
const R = await import('../src/autoremake.mjs');

const spy = () => { const calls = []; const fn = (...a) => { calls.push(a); const c = new EventEmitter(); setTimeout(() => c.emit('exit', 0, null), 5); return c; }; fn.calls = calls; return fn; };

test('负责人备注写明直接喂 Flow：建单不起分镜流水线，记成整片 Flow 路线', () => {
  const sp = spy();
  const t = R.createTask({ url: 'https://v.douyin.com/fw1/', title: '小塔姆', ownerNote: '直接把视频喂给flow 走flow复刻。' }, { spawnFn: sp });
  assert.equal(sp.calls.length, 0, '不该拉起流水线进程');
  const pj = JSON.parse(fs.readFileSync(t.project, 'utf8'));
  assert.equal(pj.remake_options.route, R.ROUTE_FLOW_WHOLE);
  assert.equal(t.state, 'pending'); assert.match(t.detail, /Flow/);
  R.start(t.id, [], { spawnFn: sp });
  assert.equal(sp.calls.length, 0, '点继续跑也不起分镜流水线');
});

test('勾「整片喂Flow」标签同样不起；普通单照常起', async () => {
  const sp = spy();
  R.createTask({ url: 'https://v.douyin.com/fw2/', changeTags: ['整片喂Flow'] }, { spawnFn: sp });
  assert.equal(sp.calls.length, 0);
  const t = R.createTask({ url: 'https://v.douyin.com/fw3/', note: '背景搞高级点' }, { spawnFn: sp });
  assert.equal(sp.calls.length, 1, '没写喂 Flow 的照常开跑');
  await t.job;
});

test('被信号停掉（退出码 null）记成已停止，不当失败', () => {
  const st = { source: { status: 'completed' }, produce: { status: 'running' } };
  const d = R.deriveTaskState(st, null, { signal: 'SIGTERM' });
  assert.equal(d.state, 'stopped'); assert.match(d.detail, /手动停止.*生产/);
  assert.equal(R.deriveTaskState(st, 1).state, 'failed', '真失败仍是 failed');
});
