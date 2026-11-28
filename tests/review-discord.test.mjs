import { test } from 'node:test';
import assert from 'node:assert/strict';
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

test('定时复盘（第 3 天）发到 Discord，并把下次怎么改写进经验清单', async () => {
  const texts = R.due(() => true);
  assert.equal(texts.length, 1);
  assert.match(texts[0], /第 2 期发布 3 天复盘/);
  assert.match(texts[0], /下次怎么改：.*参照上一期「上一期」/);
  const list = fs.readFileSync(R.LESSONS_PATH, 'utf8');
  assert.equal(R.LESSONS_PATH, path.join(dir, 'review-lessons.md'));
  assert.match(list, /抖音只有上一期同龄的 30%，掉得最多/);
  // 再复盘同一期只留最新一节
  R.reviewAndLearn(db.prepare('SELECT * FROM episodes WHERE id=?').get('cur'), 3);
  assert.equal(fs.readFileSync(R.LESSONS_PATH, 'utf8').match(/<!-- ep:cur -->/g).length, 1);
});

test('守护进程的复盘出口是 Discord', () => {
  const src = fs.readFileSync(new URL('../src/hub.mjs', import.meta.url), 'utf8');
  assert.match(src, /R\.due\([^\n]*await notifyDiscord\(t\)/);
});
