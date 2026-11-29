import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { execFileSync } from 'node:child_process';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-breakdown-'));
process.env.MAITIAN_CONFIG = path.join(dir, 'config.json');
process.env.MAITIAN_DB = path.join(dir, 'hub.db');
fs.writeFileSync(process.env.MAITIAN_CONFIG, JSON.stringify({ name: 'z家' }));
const K = await import('../src/breakdown.mjs');

// 假 watchvid：10 帧小图 + meta，验证拼图、提示词、存库、复刻
function fakeWatch(url, out) {
  const d = path.join(out, 'x'); fs.mkdirSync(path.join(d, 'frames'), { recursive: true });
  for (let i = 0; i < 10; i++) execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=orange:s=64x112', '-frames:v', '1', path.join(d, 'frames', `${String(i * 3).padStart(4, '0')}.5s.jpg`)]);
  fs.writeFileSync(path.join(d, 'meta.json'), JSON.stringify({ site: 'douyin', title: '成功者往往需要历经磨难', owner: '脑内回声', music: '山高路远 - Z先生Y', duration: 86.3, stat: { like: 61765, collect: 36413, share: 9151, reply: 1114 } }));
  return d;
}
const card = K.CARD_SECTIONS.map(s => `## ${s}\n- 第${s}条`).join('\n\n');

test('粘分享整段拆解：两张拼图发 Muse，十个栏目存库；再点复刻按题材出草稿', async () => {
  let sent;
  const r = K.startBreakdown('7.43 复制打开抖音 https://v.douyin.com/abc/ 看看', { watchvid: fakeWatch, ask: async (text, imgs) => { sent = { text, imgs }; return card; } });
  await r.job;
  assert.equal(sent.imgs.length, 2);
  assert.ok(sent.imgs.every(f => fs.existsSync(f)));
  assert.match(sent.text, /共 10 帧/); assert.match(sent.text, /点赞 61765、收藏 36413/); assert.match(sent.text, /## 我们能借的3条/); assert.match(sent.text, /配乐：山高路远 - Z先生Y/);
  const b = K.breakdownView()[0];
  assert.equal(b.url, 'https://v.douyin.com/abc/'); assert.equal(b.state, 'done'); assert.equal(b.sections.length, 10); assert.equal(b.owner, '脑内回声');
  assert.match(b.detail, /看了 10 帧/);

  let rp;
  const lessons = path.join(dir, 'lessons.md'); fs.writeFileSync(lessons, '# 第3期\n下次怎么改：开头更快');
  await K.startRemake(b.id, '历史人文', { lessonsPath: lessons, ask: async (t) => { rp = t; return '## 选题和一句话\n- 霍去病'; } }).job;
  assert.match(rp, /第我们能借的3条条/); assert.match(rp, /开头更快/); assert.match(rp, /观众自比/); assert.match(rp, /## 分镜表/);
  const b2 = K.breakdownView()[0];
  assert.equal(b2.remake_state, 'done'); assert.match(b2.remake, /霍去病/);
  assert.throws(() => K.startRemake(b.id, '乱写'), /题材只能选/);
});

test('Muse 漏栏目时标出来；没链接直接报错', async () => {
  await K.startBreakdown('https://www.bilibili.com/video/BV1', { watchvid: fakeWatch, ask: async () => '## 开头前3秒钩子\n- x' }).job;
  const b = K.breakdownView().find(x => x.url.endsWith('BV1'));
  assert.match(b.detail, /漏了栏目：叙事结构和时间轴/);
  assert.throws(() => K.startBreakdown('没有链接'), /没找到链接/);
});
