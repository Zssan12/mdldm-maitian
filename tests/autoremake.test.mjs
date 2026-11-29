import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { EventEmitter } from 'node:events';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-autoremake-'));
process.env.MAITIAN_CONFIG = path.join(dir, 'config.json');
process.env.MAITIAN_DB = path.join(dir, 'hub.db');
process.env.MAITIAN_LESSONS = path.join(dir, 'review-lessons.md');
const tpl = path.join(dir, 'tpl.json');
fs.writeFileSync(tpl, JSON.stringify({ name: 'tpl', workdir: '/nope', source: { video: '/x.mp4' }, character: { face_anchor: '窄脸' }, qa: { face_min: 0.363 }, muse: { concurrency: 1 }, tone_override: '搞怪' }));
fs.writeFileSync(process.env.MAITIAN_CONFIG, JSON.stringify({ name: 'z家', autoremake: { template: tpl, root: path.join(dir, 'tasks') }, groups: [{ id: 'g1', name: '测试组', accounts: { douyin: 'default' } }] }));
const { db, upsertEpisode, setTask } = await import('../src/db.mjs');
await import('../src/followers.mjs');   // 复盘要用粉丝表，z家 里由 hub 加载时建
const R = await import('../src/autoremake.mjs');

// 假的流水线进程：按给定退出码结束，结束前可以往项目目录写产物
function fakeSpawn(code, write = () => {}) {
  const calls = [];
  const fn = (cmd, args, opts) => { calls.push({ cmd, args, opts }); const c = new EventEmitter(); setTimeout(() => { write(args); c.emit('exit', code); }, 5); return c; };
  fn.calls = calls;
  return fn;
}
const art = (id) => path.join(dir, 'tasks', `remake-${id}`, 'artifacts');
const put = (id, name, v) => { fs.mkdirSync(art(id), { recursive: true }); fs.writeFileSync(path.join(art(id), name), JSON.stringify(v)); };

test('对标作品一键建任务：project.json 只换原片、人物和门槛照模板；跑到发布停下等确认', async () => {
  const sp = fakeSpawn(0, () => {
    put(1, 'state.json', { stages: { edit: { status: 'completed' }, publish: { status: 'awaiting_human', note: '等你在 z家 点「确认发布」' } } });
    put(1, 'publish_plan.json', { final_sha: 'aaa', platforms: ['douyin'], copy: { douyin: { title: '标题', body: '正文', topics: ['猫'] } } });
  });
  const t = R.createTask({ url: 'https://v.douyin.com/abc/', title: '黑猫', platform: 'douyin', postId: '7', stats: { like: 1 } }, { spawnFn: sp });
  const pj = JSON.parse(fs.readFileSync(t.project, 'utf8'));
  assert.equal(pj.source.url, 'https://v.douyin.com/abc/'); assert.equal(pj.source.video, undefined);
  assert.deepEqual(pj.character, { face_anchor: '窄脸' }); assert.equal(pj.tone_override, undefined);
  assert.deepEqual(sp.calls[0].args.slice(0, 3), ['-m', 'autoremake', 'run']);
  await new Promise(r => setTimeout(r, 30));
  const v = R.tasksView().tasks[0];
  assert.equal(v.state, 'waiting'); assert.match(v.detail, /发布——等你在 z家 点「确认发布」/);
  assert.equal(v.stages.find(s => s.key === 'publish').status, 'awaiting_human');
  assert.equal(v.publish.confirmed, null);
  assert.equal(R.createTask({ url: 'https://v.douyin.com/abc/' }, { spawnFn: sp }).existed, true, '同一条作品不重复建');
});

test('确认发布只认当前这版成片：写确认文件并续跑', async () => {
  put(1, 'publish_plan.json', { final_sha: 'bbb', platforms: ['douyin'], copy: {} });
  const sp = fakeSpawn(0);
  const r = R.start(1, [], { spawnFn: sp }); await r.job;   // 先结束上一个进程
  assert.throws(() => R.confirmPublish(1, 'z家', { spawnFn: fakeSpawn(0) }), /先选发到哪个分组/, '没选分组不许确认');
  assert.throws(() => R.setGroup(1, 'nope'), /找不到矩阵分组/);
  R.setGroup(1, '测试组');
  assert.equal(R.tasksView().tasks[0].group, 'g1');
  assert.deepEqual(R.tasksView().groups, [{ id: 'g1', name: '测试组', targets: ['抖音'] }]);
  R.confirmPublish(1, 'z家', { spawnFn: fakeSpawn(0) });
  const c = JSON.parse(fs.readFileSync(path.join(art(1), 'publish_confirm.json'), 'utf8'));
  assert.equal(c.final_sha, 'bbb'); assert.equal(c.group, 'g1');
  assert.ok(R.tasksView().tasks[0].publish.confirmed);
  put(1, 'publish_plan.json', { final_sha: 'ccc', platforms: ['douyin'], copy: {} });
  assert.equal(R.tasksView().tasks[0].publish.confirmed, null, '成片变了要重新确认');
});

test('回流：发出去第 1 天的数据写进库表和 feedback_report，第 3 天没到不写', () => {
  const t0 = Date.now() - 1.5 * 864e5;
  upsertEpisode({ id: 'ep1', episode: 1, name: '黑猫复刻', dir: '/d', schedule: new Date(t0).toISOString() });
  setTask('ep1', 'douyin', 'published', '已发');
  db.prepare('INSERT INTO metrics (day, episode_id, platform, views, likes, comments, favorites, shares) VALUES (?,?,?,?,?,?,?,?)')
    .run(new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10), 'ep1', 'douyin', 1234, 56, 7, 8, 9);
  put(1, 'publish_log.json', { episode_id: 'ep1', entries: [] });
  assert.deepEqual(R.syncFeedback(), ['1:1']);
  const fb = JSON.parse(fs.readFileSync(path.join(art(1), 'feedback_report.json'), 'utf8'));
  assert.equal(fb.days['1'].total.views, 1234); assert.equal(fb.days['3'], undefined);
  assert.equal(db.prepare('SELECT views FROM autoremake_feedback WHERE task_id=1 AND age=1').get().views, 1234);
  assert.equal(R.tasksView().tasks[0].feedback.days['1'].platforms.douyin.views, 1234);
});
