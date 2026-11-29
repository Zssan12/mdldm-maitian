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
fs.writeFileSync(process.env.MAITIAN_CONFIG, JSON.stringify({
  name: 'z家',
  autoremake: { template: tpl, root: path.join(dir, 'tasks') },
  groups: [{ id: 'g1', name: '测试组', accounts: { douyin: 'default' } }],
  discord: { cli: '/fake/cc-connect', dataDir: '/fake/data', project: 'cjiang', session: 'discord:1571341010225729617' },
}));
process.env.MAITIAN_SKIP_BRIDGE_ROLES = '1';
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

const TINY_PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082', 'hex');
const TINY_JPG = Buffer.from('ffd8ffe000104a46494600010101004800480000ffd9', 'hex');

test('主导 AI 与各环节执行者展示；参考图上传校验与安全防穿越', () => {
  const view = R.tasksView();
  const t = view.tasks[0];
  assert.equal(t.owner.project, 'cjiang');
  assert.equal(t.owner.display, 'C酱');
  assert.ok(t.owner.model);
  assert.equal(t.owner.channel, '#宣传');
  assert.ok(t.stages.every(s => s.actor), '每个环节都要有执行者');
  assert.ok(view.bots.some(b => b.project === 'gjiang' && b.display === '大豆包'));

  assert.throws(() => R.saveFeedbackRef(1, Buffer.from('not-an-image'), 'bad.txt'), /只支持 PNG、JPEG 或 WebP/);
  const r1 = R.saveFeedbackRef(1, TINY_PNG, 'pose-1.png');
  assert.ok(fs.existsSync(r1.path));
  assert.equal(R.taskFile(1, 'ref', r1.id).type, 'image/png');
  assert.equal(R.taskFile(1, 'ref', '../project.json'), null, '阻止路径穿越');
});

test('意见和参考图转交给负责 bot：支持仅建议、仅参考图、图文一起发，落盘时间线并记录产出', async () => {
  const calls = [];
  const mockExec = (cli, args, opts, cb) => {
    calls.push({ cli, args, envKeys: Object.keys(opts.env || {}).filter(k => k.startsWith('CC_')) });
    cb(null, 'timer_mock_001\n', '');
  };
  await assert.rejects(() => R.submitFeedback({ id: 1, stage: 'produce', comment: '   ', refs: [] }, { execFileFn: mockExec }), /请至少写一条建议或附一张参考图/);

  // 1) 仅发文字建议
  const rev1 = await R.submitFeedback({ id: 1, stage: 'produce', shots: ['s05'], comment: '第 5 镜动作更舒展，不要太僵' }, { execFileFn: mockExec });
  assert.equal(rev1.id, 'rev-001');
  assert.equal(rev1.status, 'dispatched');
  assert.equal(rev1.assignee.project, 'cjiang');
  assert.equal(calls.length, 1, '仅文字时不发图片命令，直接 timer add 唤醒负责 bot');
  assert.equal(calls[0].args[0], 'timer');
  assert.equal(calls[0].envKeys.length, 0, '去掉父进程 CC_* 环境变量');
  assert.match(calls[0].args[calls[0].args.indexOf('--prompt') + 1], /第 5 镜动作更舒展/);
  assert.match(calls[0].args[calls[0].args.indexOf('--prompt') + 1], /不要机械硬拼进 Muse/);

  // 2) 仅发参考图（不填文字）
  const ref1 = R.saveFeedbackRef(1, TINY_PNG, 'look-a.png');
  const rev2 = await R.submitFeedback({ id: 1, stage: 'plan', comment: '', refs: [{ id: ref1.id, name: ref1.name }] }, { execFileFn: mockExec });
  assert.equal(rev2.id, 'rev-002');
  assert.equal(rev2.comment, '');
  assert.equal(rev2.refs.length, 1);
  assert.equal(rev2.dispatch.imagesSent, true);
  assert.equal(calls[1].args[0], 'send');
  assert.ok(calls[1].args.includes('--image'));
  assert.equal(calls[2].args[0], 'timer');
  assert.match(calls[2].args[calls[2].args.indexOf('--prompt') + 1], /仅附了参考图/);

  // 3) 文字建议 + 多张参考图一起发（改派给大豆包）
  const ref2 = R.saveFeedbackRef(1, TINY_JPG, 'look-b.jpg');
  const rev3 = await R.submitFeedback({
    id: 1, stage: 'produce', shots: ['s05', 's15'], comment: '结合这两张参考图调光影和手势',
    refs: [{ id: ref1.id, name: ref1.name }, { id: ref2.id, name: ref2.name }], assignee: 'gjiang',
  }, { execFileFn: mockExec });
  assert.equal(rev3.id, 'rev-003');
  assert.equal(rev3.assignee.project, 'gjiang');
  assert.equal(rev3.assignee.display, '大豆包');
  const sendArgs = calls[3].args;
  assert.equal(sendArgs.filter(x => x === '--image').length, 2, '多张参考图全部附带发送');
  assert.equal(sendArgs[sendArgs.indexOf('-p') + 1], 'gjiang');
  const timerPrompt = calls[4].args[calls[4].args.indexOf('--prompt') + 1];
  assert.match(timerPrompt, /结合这两张参考图调光影和手势/);
  assert.match(timerPrompt, /s05、s15/);

  // 4) 负责 bot 改完回写产出版本，时间线倒序可见
  R.updateRevisionResult({ id: 1, revId: 'rev-003', status: 'done', version: 'v2 · s05/c06', summary: '已按参考图重出 s05 并重新剪辑' });
  const revs = R.tasksView().tasks[0].revisions;
  assert.equal(revs.length, 3);
  assert.equal(revs[0].id, 'rev-003');
  assert.equal(revs[0].status, 'done');
  assert.equal(revs[0].result.version, 'v2 · s05/c06');
  assert.equal(revs[0].refs.length, 2);
});
