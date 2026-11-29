import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { execFileSync } from 'node:child_process';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-breakdown-'));
process.env.MAITIAN_CONFIG = path.join(dir, 'config.json');
process.env.MAITIAN_DB = path.join(dir, 'hub.db');
fs.writeFileSync(process.env.MAITIAN_CONFIG, JSON.stringify({ name: 'z家' }));
const K = await import('../src/breakdown.mjs');

// 假 watchvid：三段颜色硬切的 5 秒视频（0–0.6 黑、0.6–2.6 白、2.6–5 黑）+ meta，验证切点、帧条、提示词、存库、复刻
function fakeWatch(url, out) {
  const d = path.join(out, 'x'); fs.mkdirSync(d, { recursive: true });
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=72x128:d=0.6:r=30', '-f', 'lavfi', '-i', 'color=c=white:s=72x128:d=2:r=30', '-f', 'lavfi', '-i', 'color=c=black:s=72x128:d=2.4:r=30',
    '-filter_complex', '[0][1][2]concat=n=3:v=1', '-pix_fmt', 'yuv420p', path.join(d, 'video.mp4')]);
  fs.writeFileSync(path.join(d, 'meta.json'), JSON.stringify({ site: 'douyin', title: '黑猫拟人', owner: '某号', music: '原声', duration: 5, stat: { like: 61765, collect: 36413, share: 9151, reply: 1114 } }));
  return d;
}
const row = (i) => `| 镜${i} 0–1s | 近景俯拍 | 蹲 | 抬头→比爪 | 停脸侧→动作接 | 冷脸2→坏笑3 | 看镜头 | 干脆 | 白底 | 喵 | 反差 | 俯拍 |`;
const card = `## 逐镜动作表\n| ${K.SHOT_COLUMNS.join(' | ')} |\n|${K.SHOT_COLUMNS.map(() => '---').join('|')}|\n${[1, 2, 3].map(row).join('\n')}\n\n` + K.CARD_SECTIONS.slice(1).map(s => `## ${s}\n- 第${s}条`).join('\n\n');

test('粘分享整段拆解：按切点分 3 镜、每镜一条帧条，动作表 3 行存库；复刻按表出逐镜提示词', async () => {
  let sent;
  const r = K.startBreakdown('7.43 复制打开抖音 https://v.douyin.com/abc/ 看看', { watchvid: fakeWatch, ask: async (text, imgs) => { sent = { text, imgs }; return card; } });
  await r.job;
  const b = K.breakdownView()[0];
  assert.equal(b.state, 'done', b.detail);
  assert.deepEqual(b.shots.map(x => [x.start, x.end, x.frames]), [[0, 0.6, 4], [0.6, 2.6, 12], [2.6, 5, 12]]);
  assert.ok(b.shots.every(x => K.stripFile(b.id, x.strip)));
  assert.equal(sent.imgs.length, 1); assert.ok(fs.existsSync(sent.imgs[0]));
  assert.match(sent.text, /镜2 0\.6–2\.6s（第 1 张图第 2 行，12 帧）/); assert.match(sent.text, /共 3 行/); assert.match(sent.text, /不要只看单帧/); assert.match(sent.text, /起始姿态 \| 动作过程 \| 结束姿态→下一镜/);
  assert.equal(b.table.rows.length, 3); assert.ok(b.shots_at); assert.equal(b.table.head[0], '镜号/时间');
  assert.ok(!b.sections.some(x => x.title.includes('逐镜动作表'))); assert.ok(b.sections.some(x => x.title === '全片节奏'));
  assert.match(b.detail, /3 个镜头逐镜动作表/);
  assert.ok(!fs.existsSync(path.join(dir, 'breakdown', 'watchvid', 'x', 'video.mp4')), '帧条抽完删原视频');
  assert.equal(K.stripFile(b.id, '../hub.db'), null);

  let rp;
  await K.startRemake(b.id, '照原片复刻', { ask: async (t) => { rp = t; return '## 逐镜提示词\n| 镜号 |'; } }).job;
  assert.match(rp, /冷脸2→坏笑3/); assert.match(rp, /起始→动作→结束/); assert.match(rp, /不要写 angry、snarl、fierce/); assert.match(rp, /## 自查/);
  const lessons = path.join(dir, 'lessons.md'); fs.writeFileSync(lessons, '# 第3期\n下次怎么改：开头更快');
  await K.startRemake(b.id, '历史人文', { lessonsPath: lessons, ask: async (t) => { rp = t; return '## 选题和一句话\n- 霍去病'; } }).job;
  assert.match(rp, /开头更快/); assert.match(rp, /观众自比/); assert.match(rp, /## 剧本/);
  assert.equal(K.breakdownView()[0].remake_state, 'done');
  assert.throws(() => K.startRemake(b.id, '乱写'), /题材只能选/);
});

test('动作表行数和镜头数对不上、漏栏目时标出来；没链接直接报错', async () => {
  await K.startBreakdown('https://www.bilibili.com/video/BV1', { watchvid: fakeWatch, ask: async () => card.replace(row(3) + '\n', '').replace(/## 为什么火[^#]*/, '') }).job;
  const b = K.breakdownView().find(x => x.url.endsWith('BV1'));
  assert.match(b.detail, /漏了栏目：为什么火/); assert.match(b.detail, /动作表 2 行，和 3 个镜头对不上/);
  assert.throws(() => K.startBreakdown('没有链接'), /没找到链接/);
});
