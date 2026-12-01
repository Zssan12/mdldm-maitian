// 走真的 askReviewMuse（HTTP 假网关）和真的 notifyAsMuse（假 bothouse 命令）：三种复盘各失败再成功
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-retry-'));
const sentFile = path.join(dir, 'sent.txt'), cli = path.join(dir, 'fake-bothouse.sh');
fs.writeFileSync(cli, `#!/bin/sh\ncat >> ${sentFile}\nprintf '\\036' >> ${sentFile}\n`, { mode: 0o755 });
let down = true; const bodies = [];
const srv = http.createServer((q, s) => {
  let b = ''; q.on('data', d => { b += d; }); q.on('end', () => {
    if (q.url === '/v1/threads') return s.end('{"threads":{}}');
    const body = JSON.parse(b); bodies.push(body);
    if (down) { s.statusCode = 502; return s.end('muse down'); }
    const p = body.messages[0].content;
    const o = /账号周报/.test(p) ? { comment: '这周平稳', next: ['下周照旧'] }
      : /一期短视频/.test(p) ? { good: ['播放稳'], bad: [], next: ['换标题'] }
      : { headline: '总评一句', diagnosis: '诊断', suggestions: [{ title: '建议', target: '全部', action: '照做', reason: '' }], watchouts: [] };
    s.end(JSON.stringify({ slot: 2, choices: [{ message: { content: JSON.stringify(o) } }] }));
  });
});
await new Promise(r => srv.listen(0, '127.0.0.1', r)); after(() => srv.close());
process.env.MAITIAN_CONFIG = path.join(dir, 'config.json');
process.env.MAITIAN_DB = path.join(dir, 'hub.db');
fs.writeFileSync(process.env.MAITIAN_CONFIG, JSON.stringify({ name: 'z家', muse: { bridgeUrl: `http://127.0.0.1:${srv.address().port}` }, discord: { cli, project: 'p1', session: 'discord:42' } }));
const { db, getMeta, setMeta } = await import('../src/db.mjs');
await import('../src/followers.mjs');
const R = await import('../src/review.mjs');
const { config } = await import('../src/feishu.mjs');
const { notifyAsMuse } = await import('../src/muse-review.mjs');
const { scheduledTrafficAi } = await import('../src/traffic-ai.mjs');
const S = await import('../src/traffic-schedule.mjs');
const DAY = 864e5, H = 3600e3;
const sent = () => { let t = ''; try { t = fs.readFileSync(sentFile, 'utf8'); } catch {} fs.rmSync(sentFile, { force: true }); return t.split('\x1e').filter(Boolean); };
const due = (now, retryOnly = false) => R.runDue({ now, retryOnly, isDone: (k) => !!getMeta(k), markDone: (k) => setMeta(k, 1), send: (t) => notifyAsMuse(t) });
const mon = Date.parse('2026-11-30T10:10:00+08:00');   // 周一

test('单期复盘和周报：失败不记做完、每小时补、数字只发一次、补的只发结论', async () => {
  const pub = mon - 3.2 * DAY, iso = new Date(pub).toISOString();
  db.prepare('INSERT INTO episodes (id, episode, name, dir, schedule, created_at) VALUES (?,?,?,?,?,?)').run('e', 2, '这一期｜测试', dir, iso, iso);
  db.prepare('INSERT INTO tasks (episode_id, platform, state, detail, url, updated_at) VALUES (?,?,?,?,?,?)').run('e', 'douyin', 'published', '', 'https://example.com', iso);
  db.prepare('INSERT INTO metrics (episode_id, platform, day, views, likes, comments, favorites, shares) VALUES (?,?,?,?,?,?,?,?)').run('e', 'douyin', new Date(pub + 8 * H).toISOString().slice(0, 10), 1500, 1, 1, 1, 1);
  down = true;
  await due(mon);
  const first = sent();
  assert.equal(first.length, 2);
  assert.match(first[0], /发布 3 天复盘[\s\S]*全平台播放 1,500[\s\S]*没出结论/);
  assert.match(first[1], /麦田周报[\s\S]*没出点评/);
  assert.ok(!getMeta('review:e:3') && !getMeta('weekly:2026-11-23'));
  await due(mon + H, true);                   // 又失败：不再发
  assert.deepEqual(sent(), []);
  down = false;
  await due(mon + DAY);                       // 次日（周二）的日常那轮也能补
  const fixed = sent();
  assert.equal(fixed.length, 2);
  assert.match(fixed[0], /^📈 第 2 期发布 3 天复盘｜这一期（补结论）\n好在：播放稳/);
  assert.match(fixed[1], /^🗓 麦田周报｜[^\n]*（补结论）\n点评：这周平稳\n下周怎么做：下周照旧$/);
  for (const t of fixed) assert.doesNotMatch(t, /播放 1,500|互动率|涨粉/);
  assert.ok(getMeta('review:e:3') && getMeta('weekly:2026-11-23'));
  const n = bodies.length;
  await due(mon + DAY + H, true); await due(mon + 1.1 * DAY);
  assert.equal(bodies.length, n); assert.deepEqual(sent(), []);
});

test('每小时那轮不提前出没开始过的复盘；周一没开始过的周报周二不出', async () => {
  await due(mon + 7 * DAY, true);
  await due(mon + 8 * DAY);
  assert.deepEqual(sent(), []);
  assert.ok(!getMeta('weekly:2026-11-30:pending'));
});

test('数字没送达就不算发过，补的时候连数字一起发', async () => {
  const meta = new Set(), got = [], opt = { now: mon + 14 * DAY, isDone: (k) => meta.has(k), markDone: (k) => meta.add(k) };
  down = true; await R.runDue({ ...opt, send: async () => ({ ok: false }) });
  down = false; await R.runDue({ ...opt, retryOnly: true, send: async (t) => { got.push(t); return { ok: true }; } });
  assert.equal(got.length, 1);
  assert.match(got[0], /^🗓 麦田周报[\s\S]*涨粉[\s\S]*点评：这周平稳/);
  assert.doesNotMatch(got[0], /补结论/);
});

test('每日总结：失败当天再补，只说一次没出；出了发总结并记上；等待中被重启也能补；出过不再问', async () => {
  const now = new Date(2026, 11, 1, 15, 30).getTime(), day = S.localDayOf(now);
  db.prepare("INSERT INTO followers (platform, day, total) VALUES ('douyin', ?, 100)").run(day);
  S.ensureTrafficSchedule({ now });
  const run = (retryOnly, at = now) => scheduledTrafficAi({ db, cfg: config, now: at, retryOnly, lessonsPath: path.join(dir, 'l.md'), send: (t) => notifyAsMuse(t) });
  assert.equal(await run(true), null);        // 当天还没采，不问
  S.markTrafficScheduleDone({ now, day, followersOk: true });
  const doneAt = JSON.parse(getMeta('trafficAutoSchedule'))[day].doneAt;
  down = true;
  await run(false);
  assert.match(sent().join(), /没出结论/);
  assert.equal(S.trafficAiState(day), false);
  await run(true, now + H); assert.deepEqual(sent(), []);
  down = false;
  await run(true, now + 2 * H);
  const ok = sent();
  assert.equal(ok.length, 1); assert.match(ok[0], /每日流量总结（2026-12-01）\n总评一句/);
  assert.equal(S.trafficAiState(day), true);
  assert.equal(JSON.parse(getMeta('trafficAutoSchedule'))[day].doneAt, doneAt);
  assert.equal(await run(true, now + 3 * H), null);
  db.exec('DELETE FROM traffic_ai_reports'); S.markTrafficAi(day, 'pending');
  await run(true, now + 4 * H); assert.equal(sent().length, 1);
  assert.ok(bodies.every(b => b.slot === 2 && b.model === 'muse-chat'));
});

test('守护进程每小时补一次，复盘和总结都带 retryOnly', () => {
  const hub = fs.readFileSync(new URL('../src/hub.mjs', import.meta.url), 'utf8');
  assert.match(hub, /every\('museRetry', 60 \* MIN\)\) \{ startReview\(true\); startTrafficAi\(true\); \}/);
});
