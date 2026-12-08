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
    .run(new Date(t0 + 864e5 + 8 * 3600e3).toISOString().slice(0, 10), 'ep1', 'douyin', 1234, 56, 7, 8, 9);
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

test('分组默认承接频道/题材映射：频道优先、题材兜底、未命中落待指定；新建自动填分组与随时改组持久化', async () => {
  const { saveGroups, groupConfigView } = await import('../src/config-admin.mjs');
  const { matchDefaultGroup } = await import('../src/groups.mjs');
  const { config } = await import('../src/feishu.mjs');

  // 扩展隔离配置里的账号与多分组，给不同分组配默认承接频道与题材
  const disk = JSON.parse(fs.readFileSync(process.env.MAITIAN_CONFIG, 'utf8'));
  disk.douyinAccounts = [
    { id: 'default', name: '借光', enabled: true },
    { id: 'hao2', name: '小羽毛', enabled: true },
    { id: 'hao3', name: '芝麻和橘子', enabled: true },
    { id: 'hao4', name: '小商品带货', enabled: true },
  ];
  disk.xhsAccounts = [
    { id: 'default', name: '借光', enabled: true },
    { id: 'hao2', name: '小羽毛', enabled: true },
    { id: 'hao3', name: '芝麻和橘子', enabled: true },
  ];
  fs.writeFileSync(process.env.MAITIAN_CONFIG, JSON.stringify(disk, null, 2));
  config.douyinAccounts = disk.douyinAccounts;
  config.xhsAccounts = disk.xhsAccounts;

  const saved = saveGroups({
    action: 'replace',
    groups: [
      { id: 'g1', name: '测试组', topic: '主内容', channels: ['#宣传'], topics: ['品牌'], enabled: true, accounts: { douyin: 'default' } },
      { id: 'hao2', name: '小羽毛', topic: '擦边', channels: ['#擦边'], topics: ['穿搭', '颜值'], enabled: true, accounts: { douyin: 'hao2', xhs: 'hao2' } },
      { id: 'hao3', name: '芝麻和橘子', topic: '宠物带货', channels: ['#宠物'], topics: ['猫咪', '猫粮'], enabled: true, accounts: { douyin: 'hao3', xhs: 'hao3' } },
      { id: 'hao4', name: '小商品带货', topic: '小商品带货', channels: ['#带货'], topics: ['抽纸', '日用百货'], enabled: true, accounts: { douyin: 'hao4' } },
    ],
  });
  assert.deepEqual(saved.groups.find(g => g.id === 'hao2').channels, ['#擦边']);
  assert.deepEqual(saved.groups.find(g => g.id === 'hao3').topics, ['猫咪', '猫粮']);
  assert.equal(groupConfigView().find(g => g.id === 'hao4').channels[0], '#带货');

  // 老调用方不传 channels/topics 时必须保留既有规则不丢失
  saveGroups({
    action: 'replace',
    groups: groupConfigView().map(({ id, name, topic, note, enabled, accounts }) => ({ id, name, topic, note, enabled, accounts })),
  });
  assert.deepEqual(groupConfigView().find(g => g.id === 'hao2').channels, ['#擦边']);

  // 频道优先于题材（就算题材写着「猫咪」，但来自 #带货 频道应命中「小商品带货」）
  const chFirst = matchDefaultGroup(config, { channel: '#带货', topic: '猫咪' }, R.CHANNEL_LABELS);
  assert.equal(chFirst.group.id, 'hao4');
  assert.equal(chFirst.matchedBy, 'channel');

  // session ID 与友好名互通（discord:1575406014088347759 -> #擦边 -> 小羽毛）
  const sessHit = matchDefaultGroup(config, { session: 'discord:1575406014088347759' }, R.CHANNEL_LABELS);
  assert.equal(sessHit.group.id, 'hao2');
  assert.equal(sessHit.matchedBy, 'channel');

  // 1) 新建任务：来自 #宠物 频道 → 自动匹配到「芝麻和橘子」
  const sp = fakeSpawn(0);
  const tPet = R.createTask({ url: 'https://v.douyin.com/pet1/', title: '橘猫试吃冻干', sourceChannel: '#宠物' }, { spawnFn: sp });
  await new Promise(r => setTimeout(r, 25));
  assert.equal(tPet.group, 'hao3');
  assert.equal(tPet.sourceChannel, '#宠物');
  const vPet = R.tasksView().tasks.find(x => x.id === tPet.id);
  assert.equal(vPet.group, 'hao3');
  assert.equal(vPet.groupSource, 'auto_channel');
  assert.equal(vPet.sourceChannel, '#宠物');
  assert.ok(vPet.groupTargets.some(x => x.includes('芝麻和橘子')));

  // 2) 新建任务：未标频道，靠题材关键词「抽纸」兜底 → 自动匹配到「小商品带货」
  const tTissue = R.createTask({ url: 'https://v.douyin.com/tissue1/', title: '心相印抽纸实测', topic: '抽纸' }, { spawnFn: sp });
  await new Promise(r => setTimeout(r, 25));
  assert.equal(tTissue.group, 'hao4');
  const vTissue = R.tasksView().tasks.find(x => x.id === tTissue.id);
  assert.equal(vTissue.groupSource, 'auto_topic');
  assert.equal(vTissue.sourceChannel, '');
  assert.equal(vTissue.sourceTopic, '抽纸');

  // 3) 新建任务：频道和题材都未命中 → 归入「待指定」（group: null）
  const tNone = R.createTask({ url: 'https://v.douyin.com/unknown1/', title: '海边延时摄影', sourceChannel: '#杂谈' }, { spawnFn: sp });
  await new Promise(r => setTimeout(r, 25));
  assert.equal(tNone.group, null);
  const vNone = R.tasksView().tasks.find(x => x.id === tNone.id);
  assert.equal(vNone.group, null);
  assert.equal(vNone.sourceChannel, '#杂谈');

  // 4) 卡片随时改分组并持久化（待指定 → 小羽毛 → 清回待指定）
  R.setGroup(tNone.id, 'hao2');
  assert.equal(R.tasksView().tasks.find(x => x.id === tNone.id).group, 'hao2');
  assert.equal(R.tasksView().tasks.find(x => x.id === tNone.id).groupSource, 'manual');
  R.setGroup(tNone.id, '');
  assert.equal(R.tasksView().tasks.find(x => x.id === tNone.id).group, null);

  // 5) 兼容历史无来源频道/无分组的任务（不改原文件）
  const legacyDir = path.join(dir, 'legacy-blackcat');
  fs.mkdirSync(path.join(legacyDir, 'artifacts'), { recursive: true });
  const legacyFile = path.join(legacyDir, 'project.json');
  const legacyRaw = JSON.stringify({ name: 'blackcat-legacy', workdir: legacyDir, source: { url: 'https://v.douyin.com/legacy-cat/', why: '历史黑猫' }, publish: {} });
  fs.writeFileSync(legacyFile, legacyRaw);
  const adopted = R.adoptTask(legacyFile);
  const vLegacy = R.tasksView().tasks.find(x => x.id === adopted.id);
  assert.equal(vLegacy.sourceChannel, '');
  assert.equal(vLegacy.group, null);
  assert.equal(fs.readFileSync(legacyFile, 'utf8'), legacyRaw, '读取历史任务不破坏其原文件');

  // 6) groupDetails 完整透出承接规则，同时保持既有 groups 精简结构
  const fullView = R.tasksView();
  assert.ok(fullView.groupDetails.find(g => g.id === 'hao2').channels.includes('#擦边'));
  assert.ok(fullView.knownChannels.includes('#宠物'));
});

test('真实 Discord 频道 ID 映射、工作区溯源父频道、动态同步与未开始状态不误报跑完了', async () => {
  const { execFileSync } = await import('node:child_process');
  const { matchDefaultGroup } = await import('../src/groups.mjs');
  const { config } = await import('../src/feishu.mjs');

  // 1) 单传真实频道 ID（不传字面 #宠物 / #带货）即可命中对应账号分组
  const petById = matchDefaultGroup(config, { session: 'discord:1576632548283514922' }, R.channelLabelMap(config));
  assert.equal(petById?.group?.id, 'hao3', '宠物频道真实 ID 应命中芝麻和橘子');
  const petByBare = matchDefaultGroup(config, { channel: '1576632548283514922' }, R.channelLabelMap(config));
  assert.equal(petByBare?.group?.id, 'hao3', '纯数字宠物频道 ID 应命中芝麻和橘子');
  const shopById = matchDefaultGroup(config, { session: 'discord:1573738471820886016' }, R.channelLabelMap(config));
  assert.equal(shopById?.group?.id, 'hao4', '带货频道真实 ID 应命中小商品带货');
  const sexyById = matchDefaultGroup(config, { session: 'discord:1575406014088347759' }, R.channelLabelMap(config));
  assert.equal(sexyById?.group?.id, 'hao2', '擦边频道真实 ID 应命中小羽毛');
  const promoById = matchDefaultGroup(config, { session: 'discord:1571341010225729617' }, R.channelLabelMap(config));
  assert.equal(promoById?.group?.id, 'g1', '宣传频道真实 ID 应命中测试组');

  // 只传 2 参调用 matchDefaultGroup(cfg, query) 时也会读 cfg.autoremake.channelLabels
  const cfgWithLabels = { ...config, autoremake: { ...(config.autoremake || {}), channelLabels: { 'discord:1576632548283514922': '#宠物', 'discord:1573738471820886016': '#带货' } } };
  assert.equal(matchDefaultGroup(cfgWithLabels, { session: 'discord:1576632548283514922' })?.group?.id, 'hao3');
  assert.equal(matchDefaultGroup(cfgWithLabels, { session: 'discord:1573738471820886016' })?.group?.id, 'hao4');

  // 2) 通过 createTask 只传真实频道 ID 创建任务，自动落对组且不把全 pending 误报为 done
  const spEmpty = fakeSpawn(0);
  const tPetReal = R.createTask({ url: 'https://v.douyin.com/pet-real-id/', title: '猫爬架测试', sourceSession: 'discord:1576632548283514922' }, { spawnFn: spEmpty });
  await tPetReal.job;
  assert.equal(tPetReal.group, 'hao3');
  assert.equal(tPetReal.sourceChannel, '#宠物');
  const vPetReal = R.tasksView().tasks.find(x => x.id === tPetReal.id);
  assert.equal(vPetReal.group, 'hao3');
  assert.equal(vPetReal.sourceChannel, '#宠物');
  assert.equal(vPetReal.state, 'pending', '8 环全未开始时退出码 0 绝不能标成 done（跑完了）');
  assert.notEqual(vPetReal.state, 'done');

  // 3) 校验 deriveTaskState 四种状态边界：全未开始 -> pending；部分完成 -> waiting；全部 8 环完成 -> done；有失败 -> failed
  assert.equal(R.deriveTaskState({}, 0).state, 'pending');
  assert.equal(R.deriveTaskState({ source: { status: 'completed' }, breakdown: { status: 'completed' } }, 0).state, 'waiting');
  const allDoneStages = Object.fromEntries(R.STAGES.map(([k]) => [k, { status: 'completed' }]));
  assert.equal(R.deriveTaskState(allDoneStages, 0).state, 'done');
  assert.equal(R.deriveTaskState({ source: { status: 'completed' }, plan: { status: 'failed', note: '缺素材' } }, 0).state, 'failed');

  // adoptTask 登记未开始的旧项目时也不误报 done
  const unstartedDir = path.join(dir, 'unstarted-legacy');
  fs.mkdirSync(path.join(unstartedDir, 'artifacts'), { recursive: true });
  const unstartedFile = path.join(unstartedDir, 'project.json');
  fs.writeFileSync(unstartedFile, JSON.stringify({ name: 'unstarted', workdir: unstartedDir, source: { url: 'https://v.douyin.com/unstarted-1/' }, publish: {} }));
  const adoptedUnstarted = R.adoptTask(unstartedFile);
  assert.equal(adoptedUnstarted.state, 'pending');

  // 4) 工作区频道自动溯源回父业务频道（team_workspaces.json）
  const wsFile = path.join(dir, 'team_workspaces.json');
  fs.writeFileSync(wsFile, JSON.stringify({
    parents: {
      'discord:1576632548283514922': [{ name: '工作区99', id: '1599999999999999999' }],
    },
  }));
  config.autoremake.workspacesFile = wsFile;
  const tFromWs = R.createTask({ url: 'https://v.douyin.com/from-ws-pet/', title: '工作区发起宠物复刻', sourceSession: 'discord:1599999999999999999' }, { noRun: true });
  assert.equal(tFromWs.sourceSession, 'discord:1576632548283514922');
  assert.equal(tFromWs.sourceChannel, '#宠物');
  assert.equal(tFromWs.group, 'hao3');
  assert.equal(tFromWs.state, 'pending');

  // 5) CLI 真实入口 `hub.mjs remake-create` 自动读取环境变量 CC_SESSION_KEY 与 CC_PROJECT
  const cliOut = execFileSync(process.execPath, [
    path.resolve('src/hub.mjs'), 'remake-create', 'https://v.douyin.com/cli-shop-id/',
    '--title', 'CLI带货频道自动分组测试', '--local', '--no-run', '--json',
  ], {
    env: {
      ...process.env,
      CC_SESSION_KEY: 'discord:1573738471820886016',
      CC_PROJECT: 'gjiang',
    },
    encoding: 'utf8',
  });
  const cliRes = JSON.parse(cliOut);
  assert.equal(cliRes.ok, true);
  assert.equal(cliRes.sourceChannel, '#带货');
  assert.equal(cliRes.sourceSession, 'discord:1573738471820886016');
  assert.equal(cliRes.group, 'hao4');
  assert.equal(cliRes.groupSource, 'auto_channel');
  assert.equal(cliRes.state, 'pending');
  const vCli = R.tasksView().tasks.find(x => x.id === cliRes.id);
  assert.equal(vCli.owner.project, 'gjiang');
  assert.equal(vCli.group, 'hao4');

  // 6) 动态从 BotHouse sessions 接口发现新业务频道（跳过工作区和论坛任务贴）
  const fakeBridgeToml = path.join(dir, 'bridge.toml');
  fs.writeFileSync(fakeBridgeToml, '[management]\nport = 9820\ntoken = "tok"\n');
  const prevSkip = process.env.MAITIAN_SKIP_BRIDGE_ROLES;
  delete process.env.MAITIAN_SKIP_BRIDGE_ROLES;
  try {
    const dynMap = await R.refreshBridgeChannels({
      ...config,
      gateway: { bridgeConfig: fakeBridgeToml },
    }, {
      force: true,
      fetchFn: async () => ({
        ok: true,
        json: async () => ({
          data: {
            sessions: [
              { session_key: 'discord:1588888888888888888', chat_name: '萌宠新频道' },
              { session_key: 'discord:1588888888888888889', chat_name: '工作区21' },
              { session_key: 'discord:1588888888888888890', chat_name: '#1559 补修复刻页频道映射' },
            ],
          },
        }),
      }),
    });
    assert.equal(dynMap['discord:1588888888888888888'], '#萌宠新频道');
    assert.equal(dynMap['discord:1588888888888888889'], undefined, '工作区频道不写入常规频道标签');
    assert.equal(dynMap['discord:1588888888888888890'], undefined, '论坛任务贴不写入常规频道标签');
    assert.equal(R.formatSourceChannel('', 'discord:1588888888888888888', config), '#萌宠新频道');
  } finally {
    process.env.MAITIAN_SKIP_BRIDGE_ROLES = prevSkip;
  }
});

test('同原片多版本按项目区分不丢弃、老库 url UNIQUE 自动迁移、非流水线登记与命令行流水线开跑即登记', async () => {
  const { execFileSync } = await import('node:child_process');
  const { DatabaseSync } = await import('node:sqlite');

  // 1) 同一原片链接登记三个不同项目（模拟黑猫 v1/v2/v3）：全部保留、共享同一 sourceGroupKey、成片可解析
  const sharedUrl = 'https://v.douyin.com/same-blackcat-multi/';
  const makeFakeProj = (name, versionLabel, stageStatus = 'awaiting_human') => {
    const wd = path.join(dir, name);
    fs.mkdirSync(path.join(wd, 'artifacts'), { recursive: true });
    fs.mkdirSync(path.join(wd, 'assets', 'render'), { recursive: true });
    const mp4 = path.join(wd, 'assets', 'render', 'final.mp4');
    fs.writeFileSync(mp4, Buffer.from(`fake-mp4-${name}`));
    fs.writeFileSync(path.join(wd, 'artifacts', 'state.json'), JSON.stringify({
      project: name,
      stages: {
        source: { status: 'completed' },
        edit: { status: 'completed' },
        publish: { status: stageStatus, note: '等待确认' },
      },
    }));
    const pf = path.join(dir, `${name}.json`);
    fs.writeFileSync(pf, JSON.stringify({
      name,
      workdir: wd,
      version_label: versionLabel,
      source: { url: sharedUrl, title: '黑猫拟人复刻', channel: '#擦边' },
      publish: {},
    }));
    return { pf, wd, mp4 };
  };
  const p1 = makeFakeProj('multi-cat-v1', 'v1 初版');
  const p2 = makeFakeProj('multi-cat-v2', 'v2 换脸');
  const p3 = makeFakeProj('multi-cat-v3', 'v3 米色V领');

  const t1 = R.adoptTask(p1.pf, { autoGroup: true });
  const t2 = R.adoptTask(p2.pf, { autoGroup: true });
  const t3 = R.adoptTask(p3.pf, { autoGroup: true });
  assert.notEqual(t1.id, t2.id, '同链接第二版不能被静默丢弃');
  assert.notEqual(t2.id, t3.id, '同链接第三版不能被静默丢弃');
  assert.equal(t1.group, 'hao2');
  assert.equal(t2.group, 'hao2');
  assert.equal(t3.group, 'hao2');

  // 重复同步同一项目只更新状态不重复插行
  const t2Again = R.adoptTask(p2.pf, { state: 'running', detail: '正在重剪' });
  assert.equal(t2Again.id, t2.id);
  assert.equal(t2Again.existed, true);
  assert.equal(t2Again.state, 'running');

  const view = R.tasksView();
  const sameCardTasks = view.tasks.filter(x => x.url === sharedUrl);
  assert.equal(sameCardTasks.length, 3);
  assert.equal(new Set(sameCardTasks.map(x => x.sourceGroupKey)).size, 1, '同原片多版本共享同一分组键');
  assert.ok(sameCardTasks.every(x => x.files.final), '每版都能直接解析并播放成片');
  assert.ok(R.taskFile(t3.id, 'final')?.file.endsWith('final.mp4'));

  // 2) createTask 支持 newVersion=true 对同链接开新版本
  const tv4 = R.createTask({ url: sharedUrl, title: '黑猫拟人复刻', sourceChannel: '#擦边', versionLabel: 'v4 网页新版', newVersion: true }, { noRun: true });
  assert.equal(tv4.existed, undefined);
  assert.notEqual(tv4.id, t3.id);
  assert.equal(R.tasksView().tasks.filter(x => x.url === sharedUrl).length, 4);

  // 3) 非流水线复刻登记入口 registerRemake + CLI `hub.mjs remake-register`
  const manualMp4 = path.join(dir, 'manual-sailor-lowres.mp4');
  const manualHq = path.join(dir, 'manual-sailor-1080p.mp4');
  fs.writeFileSync(manualMp4, Buffer.from('fake-lowres'));
  fs.writeFileSync(manualHq, Buffer.from('fake-1080p'));
  const regOut = execFileSync(process.execPath, [
    path.resolve('src/hub.mjs'), 'remake-register',
    '--video', manualMp4,
    '--hq', manualHq,
    '--cloud', 'gdrive:素材库/成片/99_临时与测试/黑猫拟人水手服/demo.mp4',
    '--url', sharedUrl,
    '--title', '黑猫拟人复刻',
    '--name', 'blackcat-sailor-manual',
    '--version', '灰瞳水手服 · 1080p',
    '--local', '--json',
  ], {
    env: {
      ...process.env,
      CC_SESSION_KEY: 'discord:1575406014088347759',
      CC_PROJECT: 'gjiang',
    },
    encoding: 'utf8',
  });
  const regRes = JSON.parse(regOut);
  assert.equal(regRes.ok, true);
  assert.equal(regRes.group, 'hao2');
  assert.equal(regRes.sourceChannel, '#擦边');
  const vReg = R.tasksView().tasks.find(x => x.id === regRes.id);
  assert.equal(vReg.mode, 'manual');
  assert.equal(vReg.versionLabel, '灰瞳水手服 · 1080p');
  assert.equal(vReg.sourceGroupKey, sameCardTasks[0].sourceGroupKey, '非流水线同原片版本也自动收进同一张卡片');
  assert.ok(vReg.files.final && vReg.files.hq && vReg.hasDistinctHq);
  assert.match(vReg.hq.cloud, /黑猫拟人水手服/);

  // 4) 老库迁移验证：模拟旧版 url TEXT UNIQUE 库，加载新 autoremake.mjs 后自动迁移为 project UNIQUE 且保留旧行 ID
  const migDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-autoremake-mig-'));
  const migDbPath = path.join(migDir, 'hub.db');
  const migCfgPath = path.join(migDir, 'config.json');
  fs.writeFileSync(migCfgPath, fs.readFileSync(process.env.MAITIAN_CONFIG));
  const rawDb = new DatabaseSync(migDbPath);
  rawDb.exec(`CREATE TABLE autoremake_tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, url TEXT UNIQUE, title TEXT, platform TEXT, post_id TEXT, project TEXT, state TEXT, detail TEXT, created_at TEXT, updated_at TEXT)`);
  const oldProj = path.join(migDir, 'old-v1.json');
  const oldWd = path.join(migDir, 'old-v1');
  fs.mkdirSync(path.join(oldWd, 'artifacts'), { recursive: true });
  fs.writeFileSync(oldProj, JSON.stringify({ name: 'old-v1', workdir: oldWd, source: { url: 'https://v.douyin.com/mig-same/' }, publish: {} }));
  rawDb.prepare('INSERT INTO autoremake_tasks (id, url, title, project, state, detail, created_at, updated_at) VALUES (1,?,?,?,?,?,?,?)')
    .run('https://v.douyin.com/mig-same/', '老版本', oldProj, 'waiting', '旧状态', '2026-11-29T00:00:00Z', '2026-11-29T00:00:00Z');
  rawDb.close();

  const newProj = path.join(migDir, 'new-v2.json');
  const newWd = path.join(migDir, 'new-v2');
  fs.mkdirSync(path.join(newWd, 'artifacts'), { recursive: true });
  fs.writeFileSync(newProj, JSON.stringify({ name: 'new-v2', workdir: newWd, source: { url: 'https://v.douyin.com/mig-same/' }, publish: {} }));
  const migOut = execFileSync(process.execPath, [
    path.resolve('src/hub.mjs'), 'remake-adopt', newProj, '--local', '--json',
  ], {
    env: { ...process.env, MAITIAN_DB: migDbPath, MAITIAN_CONFIG: migCfgPath, MAITIAN_SKIP_BRIDGE_ROLES: '1' },
    encoding: 'utf8',
  });
  const migRes = JSON.parse(migOut);
  assert.equal(migRes.ok, true);
  assert.equal(migRes.id, 2, '迁移保留旧行 id=1，同链接新版本获得 id=2');
  const checkDb = new DatabaseSync(migDbPath);
  assert.equal(checkDb.prepare('SELECT COUNT(*) AS c FROM autoremake_tasks WHERE url=?').get('https://v.douyin.com/mig-same/').c, 2);
  checkDb.close();
});

test('抖音口令解析、查重防呆、播报频道选择、多人分工、档位与 IP 三视图、派活播报与重试', async () => {
  // 1) 抖音 App 分享口令提取 + 短链跳转 + 防重复识别 + 待抓取降级
  const shareCopy = '4.61 复制打开抖音，看看【小猫跳水手舞的作品】超丝滑踩点 https://v.douyin.com/share123/ 复制此链接，打开Dou音搜索，直接观看视频！';
  const ext = R.extractVideoInput(shareCopy);
  assert.equal(ext.url, 'https://v.douyin.com/share123/');
  assert.equal(ext.platform, 'douyin');
  assert.equal(ext.titleHint, '小猫跳水手舞');

  const fakeFetch = async (u) => {
    if (String(u).includes('v.douyin.com/share123')) {
      return { ok: false, status: 302, headers: { get: (k) => k.toLowerCase() === 'location' ? 'https://www.douyin.com/video/7711223344556677889?previous_page=app' : null } };
    }
    // 模拟抖音反爬页返回泛型标题，应当判成 partial/pending_fetch 而非写入假标题
    return { ok: true, text: async () => '<html><head><title>抖音-记录美好生活</title></head></html>' };
  };
  const inspected = await R.inspectRemakeInput(shareCopy, { fetchFn: fakeFetch });
  assert.equal(inspected.canonicalUrl, 'https://www.douyin.com/video/7711223344556677889');
  assert.equal(inspected.postId, '7711223344556677889');
  assert.equal(inspected.title, '小猫跳水手舞');
  assert.equal(inspected.metaStatus, 'partial');
  assert.equal(inspected.duplicates.length, 0);

  // 无标题线索且抓取被拦截时，清晰标为 pending_fetch（待抓取）
  const bareInspected = await R.inspectRemakeInput('https://v.douyin.com/share-notitle/', {
    fetchFn: async () => { throw new Error('blocked'); },
  });
  assert.equal(bareInspected.metaStatus, 'pending_fetch');
  assert.match(bareInspected.metaNote, /待抓取/);

  // 2) IP 预设与缩略图读取、真实频道列表与 guildId 构造进度帖链接
  const faceImg = path.join(dir, 'ip-face.png');
  const turnImg = path.join(dir, 'ip-turn.png');
  fs.writeFileSync(faceImg, TINY_PNG);
  fs.writeFileSync(turnImg, TINY_PNG);
  const fakeBoard = path.join(dir, 'board.jsonl');
  fs.writeFileSync(fakeBoard, JSON.stringify({ id: 99, post: 'https://discord.com/channels/1560320195388768438/1577148579317817354/1577148579317817354' }) + '\n');
  const cfgNow = JSON.parse(fs.readFileSync(process.env.MAITIAN_CONFIG, 'utf8'));
  cfgNow.gateway = { boardFile: fakeBoard };
  cfgNow.autoremake.characterPresets = [{
    id: 'test-greyeye',
    name: '灰瞳白皮测试IP',
    sourceLabel: '单测三视图',
    face_ref: faceImg,
    turnaround: turnImg,
    face_anchor: '灰瞳白皮',
    wardrobe: '黑色水手服',
  }];
  fs.writeFileSync(process.env.MAITIAN_CONFIG, JSON.stringify(cfgNow));
  // 同步刷新内存 config 引用
  const { config: liveCfg } = await import('../src/feishu.mjs');
  liveCfg.gateway = cfgNow.gateway;
  liveCfg.autoremake.characterPresets = cfgNow.autoremake.characterPresets;

  const presets = R.listCharacterPresets(liveCfg);
  assert.equal(presets.length, 1);
  assert.equal(presets[0].id, 'test-greyeye');
  assert.equal(R.characterPresetThumb('test-greyeye', liveCfg).file, faceImg);
  assert.equal(R.characterPresetThumb('../nope', liveCfg), null);
  assert.ok(R.knownChannelOptions(liveCfg).some(c => c.session === 'discord:1575406014088347759' && c.label === '#擦边'));

  // 3) 建单落库：播报频道、负责人+协作分工、preview/final 档位、IP 三视图、改法标签+备注、记住常用设置、真实派活与退出播报
  const cliCalls = [];
  const mockCli = (cli, args, opts, cb) => {
    cliCalls.push({ cli, args });
    if (args[0] === 'send') cb(null, '已发到 #擦边（1575406014088347759）\nhttps://discord.com/channels/1560320195388768438/1575406014088347759/1577999000111222333\n', '');
    else cb(null, 'timer_mock_create_01\n', '');
  };
  const sp = fakeSpawn(0, (args) => {
    const projFile = args[args.indexOf('run') + 1];
    const pj = JSON.parse(fs.readFileSync(projFile, 'utf8'));
    const stFile = path.join(pj.workdir, 'artifacts', 'state.json');
    fs.mkdirSync(path.dirname(stFile), { recursive: true });
    fs.writeFileSync(stFile, JSON.stringify({ stages: { source: { status: 'completed' }, edit: { status: 'awaiting_human', note: '初版预览待看方向' } } }));
  });

  const created = R.createTask({
    rawInput: shareCopy,
    title: '小猫水手舞复刻',
    versionLabel: 'v1 · 灰瞳测试',
    reportChannel: '#擦边',
    reportSession: 'discord:1575406014088347759',
    lead: { project: 'gjiang', role: '剪辑合片', note: '先出 24fps 预览' },
    ownerRole: '剪辑合片',
    ownerNote: '先出 24fps 预览',
    assignments: [
      { project: 'gjiang', role: '剪辑合片', note: '先出 24fps 预览' },
      { project: 'cjiang', role: '质检把关', note: '核对脸部与切点' },
    ],
    deliveryMode: 'preview',
    characterPreset: 'test-greyeye',
    changeTags: ['换人', '节奏快切'],
    note: '去掉原片顶部字幕',
    notifyOwner: true,
    rememberDefaults: true,
  }, { spawnFn: sp, execFileFn: mockCli });

  await created.dispatchJob;
  await created.job;

  // 校验 spawn 参数带上 --mode preview
  assert.ok(sp.calls[0].args.includes('--mode'));
  assert.equal(sp.calls[0].args[sp.calls[0].args.indexOf('--mode') + 1], 'preview');

  // 校验落库 project.json 与 view 字段
  const pjSaved = JSON.parse(fs.readFileSync(created.project, 'utf8'));
  assert.equal(pjSaved.delivery_mode, 'preview');
  assert.equal(pjSaved.character.preset_id, 'test-greyeye');
  assert.equal(pjSaved.character.face_ref, faceImg);
  assert.equal(pjSaved.character.turnaround, turnImg);
  assert.equal(pjSaved.owner.project, 'gjiang');
  assert.equal(pjSaved.owner.role, '剪辑合片');
  assert.equal(pjSaved.assignments.length, 2);
  assert.equal(pjSaved.assignments[1].project, 'cjiang');
  assert.deepEqual(pjSaved.remake_options.change_tags, ['换人', '节奏快切']);
  assert.equal(pjSaved.report.session, 'discord:1575406014088347759');
  assert.equal(pjSaved.report.status, 'dispatched');
  assert.match(pjSaved.report.url, /^https:\/\/discord\.com\/channels\/1560320195388768438\/1575406014088347759/);

  // 校验派活（create 时 send + timer add）和退出播报（exit 时 send）都真的触发了
  assert.ok(cliCalls.some(c => c.args[0] === 'send' && c.args[c.args.indexOf('-s') + 1] === 'discord:1575406014088347759'));
  assert.ok(cliCalls.some(c => c.args[0] === 'timer' && c.args[c.args.indexOf('-p') + 1] === 'gjiang' && c.args[c.args.indexOf('-s') + 1] === 'discord:1575406014088347759'));

  // 校验记住上次常用配置
  const defs = R.readRemakeDefaults();
  assert.equal(defs.reportSession, 'discord:1575406014088347759');
  assert.equal(defs.owner, 'gjiang');
  assert.equal(defs.deliveryMode, 'preview');

  // 校验重复粘贴同一口令时，inspectRemakeInput 能查重并给出已有任务
  const dupCheck = await R.inspectRemakeInput(shareCopy, { fetchFn: fakeFetch });
  assert.equal(dupCheck.duplicates.length, 1);
  assert.equal(dupCheck.duplicates[0].id, created.id);

  // 校验 tasksView 返回的完整任务视图与重试链路
  const v = R.tasksView().tasks.find(x => x.id === created.id);
  assert.equal(v.report.channel, '#擦边');
  assert.equal(v.report.status, 'dispatched');
  assert.equal(v.assignments.length, 2);
  assert.equal(v.characterInfo.name, '灰瞳白皮测试IP');
  assert.deepEqual(v.remakeOptions.changeTags, ['换人', '节奏快切']);

  const retrySp = fakeSpawn(0);
  const retryRes = await R.retryTask(created.id, { rerun: true, redispatch: true }, { spawnFn: retrySp, execFileFn: mockCli });
  assert.equal(retryRes.ok, true);
  assert.equal(retryRes.started, true);
  assert.equal(retryRes.report.status, 'dispatched');
});

test('非黑猫三视图预设（greyeye-fair、xiaomao）与空字段预设建单到 plan.build 端到端契约', async () => {
  const { execFileSync } = await import('node:child_process');
  const prevSkipChars = process.env.MAITIAN_SKIP_DEFAULT_CHARACTERS;
  delete process.env.MAITIAN_SKIP_DEFAULT_CHARACTERS;
  try {
  const mockNotes = path.join(dir, 'mock-notes');
  for (const rel of [
    'blackcat-remake-1129/char/人物_无表情脸部特写_锁脸.png',
    'blackcat-remake-1129/char/角色三视图_无表情_锁脸.png',
    'greyeye-turnaround-1130/脸部特写_灰瞳白皮_锁脸.png',
    'greyeye-turnaround-1130/三视图_灰瞳白皮_全身.png',
    'xiaomao-turnaround-1201/小毛三视图_整图.png',
  ]) {
    const p = path.join(mockNotes, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, TINY_PNG);
  }
  const diskCfg = JSON.parse(fs.readFileSync(process.env.MAITIAN_CONFIG, 'utf8'));
  const defaultCfg = {
    ...diskCfg,
    autoremake: { ...diskCfg.autoremake, notesRoot: mockNotes },
  };
  delete defaultCfg.autoremake.characterPresets;

  const builtinPresets = R.listCharacterPresets(defaultCfg);
  const grey = builtinPresets.find(p => p.id === 'greyeye-fair');
  const xm = builtinPresets.find(p => p.id === 'xiaomao');
  assert.ok(grey && grey.wardrobe.length > 0 && grey.face_anchor.length > 0, 'greyeye-fair 预设必须带完整 wardrobe 与 face_anchor');
  assert.ok(xm && xm.wardrobe.length > 0 && xm.face_anchor.length > 0, 'xiaomao 预设必须带完整 wardrobe 与 face_anchor');

  // 即使自定义预设只给图片、不写 wardrobe/face_anchor，建单也显式保留空字符串字段不缺键
  const emptyPresetImg = path.join(dir, 'empty-preset.png');
  fs.writeFileSync(emptyPresetImg, TINY_PNG);
  const emptyCfg = {
    ...diskCfg,
    autoremake: {
      ...diskCfg.autoremake,
      characterPresets: [
        { id: 'empty-fields', name: '空字段预设', face_ref: emptyPresetImg, turnaround: emptyPresetImg, face_anchor: '', wardrobe: '' },
      ],
    },
  };
  const sp = fakeSpawn(0);
  const tEmpty = R.createTask({
    url: 'https://v.douyin.com/preset-empty-1/',
    characterPreset: 'empty-fields',
    notifyOwner: false,
  }, { spawnFn: sp, noRun: true, cfg: emptyCfg });
  const pjEmpty = JSON.parse(fs.readFileSync(tEmpty.project, 'utf8'));
  assert.equal(pjEmpty.character.preset_id, 'empty-fields');
  assert.equal(pjEmpty.character.face_anchor, '');
  assert.equal(pjEmpty.character.wardrobe, '');

  const tGrey = R.createTask({
    url: 'https://v.douyin.com/preset-grey-1/',
    characterPreset: 'greyeye-fair',
    notifyOwner: false,
  }, { spawnFn: sp, noRun: true, cfg: defaultCfg });
  const tXm = R.createTask({
    url: 'https://v.douyin.com/preset-xm-1/',
    characterPreset: 'xiaomao',
    notifyOwner: false,
  }, { spawnFn: sp, noRun: true, cfg: defaultCfg });
  const pjGrey = JSON.parse(fs.readFileSync(tGrey.project, 'utf8'));
  const pjXm = JSON.parse(fs.readFileSync(tXm.project, 'utf8'));
  assert.equal(pjGrey.character.wardrobe, grey.wardrobe);
  assert.equal(pjXm.character.face_anchor, xm.face_anchor);
  assert.equal(pjXm.character.wardrobe, xm.wardrobe);

  // 端到端串联 Python plan.build：对上述三个建单产物（greyeye-fair、xiaomao、空字段预设）均不得报 KeyError
  const venvPy = '/Users/xinyangzhai/agents-demo/notes/remake-oss-research-1129/.venv/bin/python';
  const pyBin = fs.existsSync(venvPy) ? venvPy : 'python3';
  const pyCode = [
    'import json, sys',
    `sys.path.insert(0, ${JSON.stringify(path.resolve('pipeline'))})`,
    'from pathlib import Path',
    'from autoremake.core import Project, write_json',
    'from autoremake import plan',
    'plan.framing = lambda *a, **kw: {}',
    'for proj_path in sys.argv[1:]:',
    '    p = Project(Path(proj_path))',
    '    write_json(p.a("breakdown.json"), {',
    '        "schema": "autoremake.breakdown.v1",',
    '        "source": {"video": "/tmp/dummy.mp4", "width": 120, "height": 216, "fps": 24.0, "duration": 0.5},',
    '        "tone": "搞笑",',
    '        "shots": [{"id": "s01", "start": 0.0, "end": 0.5, "dur": 0.5, "method": "cutout_composite", "has_person": True, "face_ratio": 0.8, "table": {"camera": "平视", "start_pose": "站立", "process": "点头", "end_pose": "站立", "expression": "自然", "gaze": "看镜头", "speed": "中速", "elements": "室内"}}]',
    '    })',
    '    out = plan.build(p)',
    '    assert "wardrobe" in out["character"] and "face_anchor" in out["character"]',
    '    assert out["character"]["wardrobe"]',
    '    assert out["character"]["wardrobe"] in out["shots"]["s01"]["kf_prompt"]',
    '    assert "：。" not in out["shots"]["s01"]["kf_prompt"]',
  ].join('\n');
  execFileSync(pyBin, ['-c', pyCode, tGrey.project, tXm.project, tEmpty.project], { encoding: 'utf8' });
  } finally {
    if (prevSkipChars === undefined) delete process.env.MAITIAN_SKIP_DEFAULT_CHARACTERS;
    else process.env.MAITIAN_SKIP_DEFAULT_CHARACTERS = prevSkipChars;
  }
});

test('默认复刻频道切到 #复刻（discord:1577623734288650250）：未传频道默认落 #复刻、旧缓存平滑迁移、仍支持手动切回其他频道', async () => {
  const diskCfg = JSON.parse(fs.readFileSync(process.env.MAITIAN_CONFIG, 'utf8'));
  const fakeBoard = path.join(dir, 'board-remake-default.jsonl');
  fs.writeFileSync(fakeBoard, JSON.stringify({ id: 100, post: 'https://discord.com/channels/1560320195388768438/1577623734288650250/1577623734288650250' }) + '\n');
  const remakeCfg = {
    ...diskCfg,
    gateway: { ...(diskCfg.gateway || {}), boardFile: fakeBoard },
    autoremake: {
      ...diskCfg.autoremake,
      defaultReportSession: 'discord:1577623734288650250',
      defaultReportChannel: '#复刻',
      channelLabels: {
        'discord:1577623734288650250': '#复刻',
        'discord:1571341010225729617': '#宣传',
        'discord:1575406014088347759': '#擦边',
      },
    },
  };

  // 1) 选项列表首位即 #复刻 且标记 isDefault
  const opts = R.knownChannelOptions(remakeCfg);
  assert.equal(opts[0].session, 'discord:1577623734288650250');
  assert.equal(opts[0].label, '#复刻');
  assert.equal(opts[0].isDefault, true);
  assert.deepEqual(R.defaultRemakeTarget(remakeCfg), {
    session: 'discord:1577623734288650250',
    channel: '#复刻',
    explicit: true,
  });

  // 2) 旧库记忆的 #擦边 默认值在切配置后平滑迁到 #复刻，不覆盖后续手动选择
  const { setMeta } = await import('../src/db.mjs');
  setMeta('remake:lastDefaults', JSON.stringify({
    reportChannel: '#擦边',
    reportSession: 'discord:1575406014088347759',
    owner: 'gjiang',
    ownerRole: '整条跟进',
    deliveryMode: 'preview',
  }));
  const migratedDefs = R.readRemakeDefaults(remakeCfg);
  assert.equal(migratedDefs.reportSession, 'discord:1577623734288650250');
  assert.equal(migratedDefs.reportChannel, '#复刻');
  assert.equal(migratedDefs.defaultAckSession, 'discord:1577623734288650250');

  // 3) 未传频道直接建单时，默认落 #复刻 并向 #复刻 发帖和唤醒负责人（不打到 #宣传）
  const cliCalls = [];
  const mockCli = (cli, args, opts, cb) => {
    cliCalls.push({ cli, args });
    if (args[0] === 'send') cb(null, '已发到 #复刻（1577623734288650250）\nhttps://discord.com/channels/1560320195388768438/1577623734288650250/1577999000111222444\n', '');
    else cb(null, 'timer_mock_remake_def\n', '');
  };
  const tDef = R.createTask({
    url: 'https://v.douyin.com/remake-default-ch-1/',
    title: '未传频道默认去复刻频道',
    lead: { project: 'gjiang', role: '整条跟进' },
    rememberDefaults: false,
  }, { cfg: remakeCfg, noRun: true, execFileFn: mockCli });
  await tDef.dispatchJob;
  assert.equal(tDef.reportSession, 'discord:1577623734288650250');
  assert.equal(tDef.reportChannel, '#复刻');
  assert.equal(tDef.owner.session, 'discord:1577623734288650250');
  assert.equal(tDef.owner.channel, '#复刻');
  assert.equal(tDef.sourceChannel, '');
  assert.ok(cliCalls.some(c => c.args[0] === 'send' && c.args[c.args.indexOf('-s') + 1] === 'discord:1577623734288650250'));
  assert.ok(cliCalls.some(c => c.args[0] === 'timer' && c.args[c.args.indexOf('-s') + 1] === 'discord:1577623734288650250'));

  // 4) 手动改选 #擦边 时保留手动切换能力，并可被后续记住
  cliCalls.length = 0;
  const tManual = R.createTask({
    url: 'https://v.douyin.com/remake-manual-ch-2/',
    title: '手动切回擦边频道',
    reportChannel: '#擦边',
    reportSession: 'discord:1575406014088347759',
    lead: { project: 'gjiang', role: '整条跟进' },
    rememberDefaults: true,
  }, { cfg: remakeCfg, noRun: true, execFileFn: mockCli });
  await tManual.dispatchJob;
  assert.equal(tManual.reportSession, 'discord:1575406014088347759');
  assert.equal(tManual.reportChannel, '#擦边');
  assert.ok(cliCalls.some(c => c.args[0] === 'send' && c.args[c.args.indexOf('-s') + 1] === 'discord:1575406014088347759'));
  assert.equal(R.readRemakeDefaults(remakeCfg).reportSession, 'discord:1575406014088347759');
});

test('手动完成/已发布标识、批量标记、重同步保留以及自动识别已发布（发布队列与账号作品匹配）', async () => {
  const { db, setTask, upsertEpisode } = await import('../src/db.mjs');
  const { saveAccountVideos } = await import('../src/account-traffic.mjs');

  const t1 = R.createTask({ url: 'https://v.douyin.com/mark-manual-1/', title: '手动标记验证作品甲', group: 'g1' }, { noRun: true });
  const t2 = R.createTask({ url: 'https://v.douyin.com/mark-manual-2/', title: '手动标记验证作品乙', group: 'g1' }, { noRun: true });
  const t3 = R.createTask({ url: 'https://v.douyin.com/auto-pub-ep-3/', title: '发布队列自动识别作品丙', group: 'g1' }, { noRun: true });
  const t4 = R.createTask({ url: 'https://v.douyin.com/auto-pub-acct-4/', title: '账号作品匹配识别作品丁', group: 'g1' }, { noRun: true });
  const t5 = R.createTask({ url: 'https://v.douyin.com/short-no-match-5/', title: '短标', group: 'g1' }, { noRun: true });

  // 1) 初始均处于未完成 active
  let viewList = R.tasksView().tasks;
  for (const id of [t1.id, t2.id, t3.id, t4.id, t5.id]) {
    const item = viewList.find(x => x.id === id);
    assert.equal(item.completion.status, 'active');
    assert.equal(item.completion.isCompleted, false);
  }

  // 2) 手动单条标为 done / published，再取消恢复，且 adoptTask 重同步不覆盖手动标识
  const mDone = R.markTask(t1.id, { status: 'done', note: '剪完已收起', by: '测试用户' });
  assert.equal(mDone.completion.status, 'done');
  assert.equal(mDone.completion.source, 'manual');
  assert.equal(mDone.completion.isCompleted, true);
  assert.equal(mDone.completion.note, '剪完已收起');

  R.adoptTask(t1.project, { title: '手动标记验证作品甲（重同步）' });
  const afterAdopt = R.tasksView().tasks.find(x => x.id === t1.id);
  assert.equal(afterAdopt.completion.status, 'done');
  assert.equal(afterAdopt.completion.source, 'manual');

  const mPub = R.markTask(t1.id, { status: 'published' });
  assert.equal(mPub.completion.status, 'published');
  assert.equal(mPub.completion.isCompleted, true);

  assert.throws(() => R.markTask(t1.id, { status: 'invalid_state' }), /无效的完成标识状态/);
  assert.throws(() => R.markTask(999999, { status: 'done' }), /没有这条复刻任务/);

  // 3) 批量标记与恢复待处理
  const batchRes = R.markTasksBatch([t1.id, t2.id], { status: 'published' });
  assert.equal(batchRes.ok, true);
  assert.equal(batchRes.count, 2);
  viewList = R.tasksView().tasks;
  assert.equal(viewList.find(x => x.id === t1.id).completion.status, 'published');
  assert.equal(viewList.find(x => x.id === t2.id).completion.status, 'published');

  R.markTasksBatch([t1.id], { status: '' });
  assert.equal(R.tasksView().tasks.find(x => x.id === t1.id).completion.status, 'active');

  // 4) 自动识别：publish_log.json 关联到 tasks 表 state='published'
  const t3Proj = JSON.parse(fs.readFileSync(t3.project, 'utf8'));
  const epId = 'ep-auto-remake-3';
  upsertEpisode({ id: epId, name: '队列自动识别测试', dir: t3Proj.workdir });
  setTask(epId, 'douyin', 'published', '已发', { url: 'https://www.douyin.com/video/99887766', publishedAt: '2026-12-08T01:00:00.000Z', publishedTitle: '发布队列自动识别作品丙' });
  fs.mkdirSync(path.join(t3Proj.workdir, 'artifacts'), { recursive: true });
  fs.writeFileSync(path.join(t3Proj.workdir, 'artifacts', 'publish_log.json'), JSON.stringify({ episode_id: epId }));

  const v3 = R.tasksView().tasks.find(x => x.id === t3.id);
  assert.equal(v3.completion.status, 'published');
  assert.equal(v3.completion.source, 'auto_episode');
  assert.equal(v3.completion.matchedVideo.url, 'https://www.douyin.com/video/99887766');

  // 手动覆盖为 active 可从自动已发布退回待处理；清空覆盖则恢复自动识别
  R.markTask(t3.id, { status: 'active' });
  assert.equal(R.tasksView().tasks.find(x => x.id === t3.id).completion.status, 'active');
  assert.equal(R.tasksView().tasks.find(x => x.id === t3.id).completion.isCompleted, false);
  R.markTask(t3.id, { status: '' });
  assert.equal(R.tasksView().tasks.find(x => x.id === t3.id).completion.status, 'published');

  // 5) 自动识别：account_videos 匹配 publish_plan 文案标题（同时短标题「短标」不被误匹配）
  const t4Proj = JSON.parse(fs.readFileSync(t4.project, 'utf8'));
  fs.mkdirSync(path.join(t4Proj.workdir, 'artifacts'), { recursive: true });
  fs.writeFileSync(path.join(t4Proj.workdir, 'artifacts', 'publish_plan.json'), JSON.stringify({
    final_sha: 'sha-t4',
    copy: { douyin: { title: '今天这只小黑猫也太粘人了吧', body: '正文', topics: ['黑猫'] } },
  }));
  saveAccountVideos(db, 'douyin', [
    {
      id: '771999111222',
      title: '今天这只小黑猫也太粘人了吧 #黑猫 #日常',
      url: 'https://www.douyin.com/video/771999111222',
      publishedAt: new Date().toISOString(),
      views: 1580,
      likes: 66,
      comments: 3,
      favorites: 9,
      shares: 2,
    },
    {
      id: '771999111333',
      title: '短标',
      url: 'https://www.douyin.com/video/771999111333',
      publishedAt: new Date().toISOString(),
      views: 12,
      likes: 0,
      comments: 0,
      favorites: 0,
      shares: 0,
    },
  ]);

  viewList = R.tasksView().tasks;
  const v4 = viewList.find(x => x.id === t4.id);
  assert.equal(v4.completion.status, 'published');
  assert.equal(v4.completion.source, 'auto_account_video');
  assert.equal(v4.completion.matchedVideo.views, 1580);

  const v5 = viewList.find(x => x.id === t5.id);
  assert.equal(v5.completion.status, 'active');
  assert.equal(v5.completion.isCompleted, false);
});
