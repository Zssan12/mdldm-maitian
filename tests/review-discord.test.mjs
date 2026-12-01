import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-review-'));
const log = path.join(dir, 'sent.txt');
const cli = path.join(dir, 'fake-bothouse.sh');
fs.writeFileSync(cli, `#!/bin/sh\necho "$@" > ${log}.args\ncat >> ${log}\necho ok\n`, { mode: 0o755 });
process.env.MAITIAN_CONFIG = path.join(dir, 'config.json');
process.env.MAITIAN_DB = path.join(dir, 'hub.db');
fs.writeFileSync(process.env.MAITIAN_CONFIG, JSON.stringify({ name: 'z家', discord: { cli, project: 'p1', session: 'discord:42' } }));

const { db } = await import('../src/db.mjs');
await import('../src/followers.mjs');   // 粉丝表由它建，线上 hub.mjs 也先加载它
const R = await import('../src/review.mjs');
const M = await import('../src/muse-review.mjs');
const DAY = 864e5, now = Date.now();
const iso = (t) => new Date(t).toISOString(), day = (t) => new Date(t + 8 * 3600e3).toISOString().slice(0, 10);
function ep(id, n, name, pub, views) {
  db.prepare('INSERT INTO episodes (id, episode, name, dir, schedule, created_at) VALUES (?,?,?,?,?,?)').run(id, n, name, dir, iso(pub), iso(pub));
  for (const [p, v] of Object.entries(views)) {
    db.prepare('INSERT INTO tasks (episode_id, platform, state, detail, url, updated_at) VALUES (?,?,?,?,?,?)').run(id, p, 'published', '', 'https://example.com/' + id + p, iso(pub));
    db.prepare('INSERT INTO metrics (episode_id, platform, day, views, likes, comments, favorites, shares) VALUES (?,?,?,?,?,?,?,?)').run(id, p, day(pub + 3 * DAY), v, v / 10, v / 50, v / 40, v / 100);
  }
}
ep('prev', 1, '上一期｜测试', now - 20 * DAY, { douyin: 5000, bilibili: 1000 });
ep('cur', 2, '这一期｜测试', now - 3.5 * DAY, { douyin: 1500, bilibili: 1200 });

const reply = (o) => '```json\n' + JSON.stringify(o) + '\n```';
const good = reply({ good: ['B站播放 1,200，比上一期多'], bad: ['抖音只有上一期同龄的 30%'], next: ['抖音标题参照「上一期」再试'] });

test('定时复盘（第 3 天）由 Muse 写结论并写进经验清单，出过的不再出', async () => {
  const sent = [], meta = new Map(), prompts = [];
  const opt = { isDone: (k) => meta.has(k), markDone: (k) => meta.set(k, 1), send: async (t) => sent.push(t), ask: async (p) => { prompts.push(p); return good; } };
  await R.runDue(opt);
  const mine = sent.filter(t => /天复盘/.test(t));
  assert.equal(mine.length, 1);
  assert.match(mine[0], /第 2 期发布 3 天复盘/);
  assert.match(mine[0], /下次怎么改：抖音标题参照/);
  assert.match(prompts[0], /抖音明细：播放 1500/);
  const list = fs.readFileSync(R.LESSONS_PATH, 'utf8');
  assert.equal(R.LESSONS_PATH, path.join(dir, 'review-lessons.md'));
  assert.match(list, /- 好在：B站播放 1,200，比上一期多\n- 差在：抖音只有上一期同龄的 30%\n- 下次怎么改：/);
  const n = sent.length;
  await R.runDue(opt);
  assert.equal(sent.length, n);
  await R.reviewAndLearn(db.prepare('SELECT * FROM episodes WHERE id=?').get('cur'), 3, { ask: async () => good });
  assert.equal(fs.readFileSync(R.LESSONS_PATH, 'utf8').match(/<!-- ep:cur -->/g).length, 1);
});

test('Muse 引用数据里没有的数字：指出来让它改一次，还不对就照实写没出结论、不写经验、不记已出', async () => {
  const before = fs.readFileSync(R.LESSONS_PATH, 'utf8'), asked = [], marked = [], sent = [];
  const bad = reply({ good: ['播放 98765'], bad: [], next: ['继续'] });
  await R.runDue({ isDone: (k) => k.startsWith('weekly'), markDone: (k) => marked.push(k), send: async (t) => sent.push(t), ask: async (p) => { asked.push(p); return bad; } });
  assert.equal(asked.length, 2);
  assert.match(asked[1], /98765/);
  assert.match(sent[0], /Muse 这次没出结论：Muse 引用了数据里没有的数字：98765/);
  assert.deepEqual(marked, ['review:cur:3:pending', 'review:cur:3:nums']);   // 没记 review:cur:3
  assert.equal(fs.readFileSync(R.LESSONS_PATH, 'utf8'), before);
  // 改对了就照常用
  let i = 0;
  const out = await R.reviewAndLearn(db.prepare('SELECT * FROM episodes WHERE id=?').get('cur'), 3, { ask: async () => (i++ ? good : bad) });
  assert.equal(out.error, '');
});

test('数字核对允许四舍五入，不允许自己另算', () => {
  const data = '播放 81022，互动率 16.58%，上一期 1,200';
  assert.deepEqual(M.unknownNumbers(['8.1万播放', '互动率 16.6%', '上期 1200'], data), []);
  assert.deepEqual(M.unknownNumbers(['涨了 67.5 倍'], data), ['67.5']);
});

test('问 Muse 固定 2 号位，接频道里现有那条对话；没有就用频道专用编号；回话号位不对就报错', async (t) => {
  const bodies = []; let threads = {}, slot = 2;
  const srv = http.createServer((q, s) => {
    let b = ''; q.on('data', d => { b += d; }); q.on('end', () => {
      if (q.url === '/v1/threads') return s.end(JSON.stringify({ threads }));
      bodies.push(JSON.parse(b)); s.end(JSON.stringify({ slot, choices: [{ message: { content: 'ok' } }] }));
    });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r)); t.after(() => srv.close());
  const dataDir = path.join(dir, 'data'); fs.mkdirSync(path.join(dataDir, 'sessions'), { recursive: true });
  const cfg = { muse: { bridgeUrl: `http://127.0.0.1:${srv.address().port}` }, discord: { dataDir, session: 'discord:42' } };
  await M.askReviewMuse('x', cfg);
  assert.deepEqual([bodies[0].slot, bodies[0].session_key, bodies[0].new_thread], [2, 'discord-muse-review-42', true]);
  fs.writeFileSync(path.join(dataDir, 'sessions', 'muse_ab12.json'), JSON.stringify({ sessions: { s1: { agent_session_id: 'discord-muse-live' } }, active_session: { 'discord:42': 's1' } }));
  threads = { 'discord-muse-live': { slot: 2, slots: { 2: {} } } };
  await M.askReviewMuse('x', cfg);
  assert.deepEqual([bodies[1].session_key, bodies[1].new_thread], ['discord-muse-live', false]);
  slot = 3;
  await assert.rejects(M.askReviewMuse('x', cfg), /不是 2 号位/);
});

test('复盘用 Muse 机器人身份发到原频道', async () => {
  const r = await M.notifyAsMuse('hi');
  assert.equal(r.ok, true);
  assert.match(fs.readFileSync(log + '.args', 'utf8'), /-p muse -s discord:42/);
  assert.match(fs.readFileSync(new URL('../src/hub.mjs', import.meta.url), 'utf8'), /R\.runDue\([^\n]*notifyAsMuse\(t\)/);
});
