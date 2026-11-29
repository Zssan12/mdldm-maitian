import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const dir = await mkdtemp(path.join(os.tmpdir(), 'maitian-trends-'));
const configFile = path.join(dir, 'config.json');
process.env.MAITIAN_CONFIG = configFile;
process.env.MAITIAN_DB = path.join(dir, 'test.db');
await writeFile(configFile, JSON.stringify({ rootPath: dir, web: { port: 0, key: 'k' }, trendRadar: { pageUrl: 'https://z.example/p#/topics' } }));
const T = await import('../src/trends.mjs');
const { db } = await import('../src/db.mjs');
const { startWeb } = await import('../src/web.mjs');
test.after(async () => { db.close(); await rm(dir, { recursive: true, force: true }); });

const lists = {
  douyin: [{ id: 'a', title: '故宫新发现一批明朝文物', url: 'https://www.douyin.com/hot/a' }, { id: 'b', title: '明星结婚', url: 'https://www.douyin.com/hot/b' }],
  'bilibili-hot-search': [{ id: 'c', title: '柴犬学会开门', url: 'https://search.bilibili.com/all?keyword=c' }],
  weibo: [{ id: 'd', title: '神舟航天员完成交接', url: 'https://s.weibo.com/d' }],
  zhihu: null,
};
const fetcher = async (id) => { if (!lists[id]) throw new Error('HTTP 503'); return lists[id]; };
// 本机时间
const at = (h, m = 0) => new Date(2026, 10, 29, h, m).getTime();

test('关键词匹配按题材顺序，英文不分大小写', () => {
  assert.equal(T.matchTopic('故宫新发现', T.DEFAULT_TOPICS).topic, '历史人文');
  assert.equal(T.matchTopic('新的ai芯片', T.DEFAULT_TOPICS).topic, '科普');
  assert.equal(T.matchTopic('明星结婚', T.DEFAULT_TOPICS), null);
});

test('抓取、在榜时长、推送只推沾边且没推过的，平台失败单独记', async () => {
  const r1 = await T.collectTrends({ fetcher, now: at(8, 0) });
  assert.equal(r1.find(x => x.source === 'zhihu').ok, false);
  await T.collectTrends({ fetcher, now: at(9, 30) });
  const items = T.trendItems({ now: at(9, 30) });
  assert.deepEqual(items.map(x => x.itemId).sort(), ['a', 'c', 'd']);
  assert.equal(items.find(x => x.itemId === 'a').minutes, 90);
  const d = T.buildDigest({ now: at(9, 30) });
  assert.match(d.text, /历史人文[\s\S]*故宫新发现一批明朝文物（第 1 名，在榜 1\.5 小时）/);
  assert.match(d.text, /<https:\/\/www\.douyin\.com\/hot\/a>/);
  assert.doesNotMatch(d.text, /明星结婚/);
  assert.match(d.text, /收进选题池：https:\/\/z\.example\/p#\/topics/);
  const sent = [];
  const r = await T.pushDigest({ now: at(9, 30), send: async (t) => { sent.push(t); return { ok: true }; } });
  assert.equal(r.sent, 3);
  assert.equal(T.buildDigest({ now: at(9, 31) }), null);
});

test('守护进程：过了推送钟点只推一次，开机晚了不补推早上那条', async () => {
  db.exec('DELETE FROM trend_items; DELETE FROM meta;');
  const sent = [];
  const send = async (t) => { sent.push(t); return { ok: true }; };
  const museAsk = async () => { throw new Error('MuseBridge HTTP 503'); };
  await T.trendRadarTick({ now: at(19, 0), fetcher, send, museAsk });
  await T.trendRadarTick({ now: at(19, 5), fetcher, send, museAsk });
  assert.equal(sent.length, 1);
  assert.match(sent[0], /海外（Muse）\*\*\n海外这次没取到/);
  lists.douyin.push({ id: 'e', title: '流浪猫被收养', url: 'https://www.douyin.com/hot/e' });
  await T.trendRadarTick({ now: at(19, 40), fetcher, send, museAsk });   // 到抓取间隔只抓不推
  assert.equal(sent.length, 1);
  assert.ok(T.trendItems({ now: at(19, 40) }).some(x => x.itemId === 'e' && !x.pushedAt));
});

test('海外：每天第一条推送前让 Muse 搜一次，题材和理由照 Muse 标的，单独一节，收进选题池带题材', async () => {
  db.exec('DELETE FROM meta; DELETE FROM topic_pool;');
  let asked = 0;
  const museAsk = async () => { asked++; return '```json\n[{"title_zh":"猫咪学会按电梯","url":"https://www.youtube.com/watch?v=x1","platform":"YouTube","topic":"宠物","why_zh":"萌宠反差，适合橘子芝麻翻拍"},{"title_zh":"Veo 新运镜提示词","url":"https://x.com/a/status/1","platform":"X","topic":"AI视频玩法","why_zh":"能直接套到 Flow"},{"title_zh":"没链接的","url":"","platform":"X","topic":"科普"}]\n```'; };
  const sent = [], send = async (t) => { sent.push(t); return { ok: true }; };
  await T.trendRadarTick({ now: at(9, 1), fetcher, send, museAsk });
  await T.trendRadarTick({ now: at(18, 1), fetcher, send, museAsk });
  assert.equal(asked, 1);
  assert.match(sent[0], /海外（Muse 搜 X\/YouTube\/TikTok）2 条/);
  assert.match(sent[0], /\*\*海外（Muse）\*\*\n· \[YouTube·宠物\] 猫咪学会按电梯——萌宠反差，适合橘子芝麻翻拍\n  <https:\/\/www\.youtube\.com\/watch\?v=x1>/);
  assert.doesNotMatch(sent[0], /没链接的|没取到/);
  const it = T.trendItems({ now: at(9, 2) }).filter(x => x.source === 'muse');
  assert.deepEqual(it.map(x => [x.sourceName, x.topic]), [['Muse·海外', '宠物'], ['Muse·海外', 'AI视频玩法']]);
  assert.equal(T.poolAction({ action: 'add', source: 'muse', itemId: 'https://x.com/a/status/1' }).ok, true);
  assert.equal(T.poolList()[0].topic, 'AI视频玩法');
  assert.ok(T.trendStatus().some(s => s.id === 'muse' && s.okAt));
  db.exec("DELETE FROM trend_items WHERE source='muse'; DELETE FROM topic_pool;");
});

test('选题池和设置接口要登录、能存', async (t) => {
  const srv = startWeb(); t.after(() => srv.close()); await once(srv, 'listening');
  const base = `http://127.0.0.1:${srv.address().port}`, headers = { cookie: 'mt_key=k', 'content-type': 'application/json' };
  assert.equal((await fetch(base + '/api/trends')).status, 401);
  const post = (p, b) => fetch(base + p, { method: 'POST', headers, body: JSON.stringify(b) });
  assert.equal((await post('/api/trends/pool', { action: 'add', source: 'douyin', itemId: 'a' })).status, 200);
  let v = await fetch(base + '/api/trends', { headers }).then(r => r.json());
  assert.equal(v.pool.length, 1); assert.equal(v.pool[0].topic, '历史人文');
  assert.equal(v.items.find(x => x.itemId === 'a').inPool, true);
  await post('/api/trends/pool', { action: 'done', id: v.pool[0].id });
  await post('/api/trends/pool', { action: 'note', id: v.pool[0].id, note: '讲明朝瓷器' });
  v = await fetch(base + '/api/trends', { headers }).then(r => r.json());
  assert.equal(v.pool[0].status, '已做'); assert.equal(v.pool[0].note, '讲明朝瓷器');
  assert.equal((await post('/api/trends/settings', { enabled: true, pushHours: [25], topics: [{ name: 'x', words: ['y'] }] })).status, 400);
  assert.equal((await post('/api/trends/settings', { enabled: true, pushHours: [8, 20], topics: [{ name: '宠物', words: ['猫', '犬'] }] })).status, 200);
  const disk = JSON.parse(await readFile(configFile, 'utf8'));
  assert.deepEqual(disk.trendRadar.pushHours, [8, 20]);
  assert.equal(disk.trendRadar.pageUrl, 'https://z.example/p#/topics');
  v = await fetch(base + '/api/trends', { headers }).then(r => r.json());
  assert.deepEqual(v.items.map(x => x.topic), ['宠物', '宠物']);
  await post('/api/trends/pool', { action: 'remove', id: v.pool[0].id });
  v = await fetch(base + '/api/trends', { headers }).then(r => r.json());
  assert.equal(v.pool.length, 0);
});
