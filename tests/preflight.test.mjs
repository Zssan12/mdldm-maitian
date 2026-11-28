import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { execFileSync } from 'node:child_process';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-preflight-'));
process.env.MAITIAN_PREFLIGHT_DIR = path.join(dir, 'cache');
process.env.MAITIAN_CONFIG = path.join(dir, 'config.json');
process.env.MAITIAN_DB = path.join(dir, 'hub.db');
fs.writeFileSync(process.env.MAITIAN_CONFIG, JSON.stringify({ name: 'z家', rootPath: dir, plugin: 'local' }));
const { checkProject, fixProject } = await import('../src/preflight.mjs');
const { validateProject } = await import('../src/validate.mjs');

// 6 秒 2560×1440 横屏：前 2 秒黑屏、声音很小（正弦波 -35dB）
const ff = (...a) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...a]);
ff('-f', 'lavfi', '-i', 'color=c=black:s=2560x1440:d=2:r=30', '-f', 'lavfi', '-i', 'testsrc2=s=2560x1440:d=4:r=30',
  '-f', 'lavfi', '-i', 'sine=f=440:d=6,volume=-35dB', '-filter_complex', '[0:v][1:v]concat=n=2:v=1[v]', '-map', '[v]', '-map', '2:a',
  '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-movflags', '+faststart', path.join(dir, '成片.mp4'));
fs.writeFileSync(path.join(dir, 'publish.json'), JSON.stringify({ id: 'pf1', name: '体检｜测试', video: '成片.mp4',
  platforms: { douyin: { title: '测试', body: '' }, x: { text: '测试' }, bilibili: { title: '测试', desc: '' } } }));

test('体检查出声音太小、开头黑屏、X 分辨率超限，横屏发抖音提醒', async () => {
  const r = await checkProject(dir);
  const by = Object.fromEntries(r.platforms.map(p => [p.id, p.issues.map(i => i.code)]));
  assert.equal(r.ok, false);
  for (const id of ['douyin', 'x', 'bilibili']) { assert.ok(by[id].includes('quiet'), id); assert.ok(by[id].includes('black'), id); }
  assert.ok(by.x.includes('res'));
  assert.ok(by.douyin.includes('landscape'));
  assert.ok(!by.bilibili.includes('res'));
  assert.ok(r.videos['成片.mp4'].black >= 1.9);
});

test('发布校验带上体检：X 分辨率超限算错误，声音和黑屏算提醒', async () => {
  const v = await validateProject(dir);
  assert.ok(v.errors.some(e => /成片体检 X（x）：分辨率/.test(e)));
  assert.ok(v.warnings.some(w => /声音太小/.test(w)));
  assert.ok(v.warnings.some(w => /一键转合规版/.test(w)));
});

test('一键转合规：转出合规版、改 publish.json、原片保留，复查合格', async () => {
  const r = await fixProject(dir, { log: () => {} });
  const pj = JSON.parse(fs.readFileSync(path.join(dir, 'publish.json'), 'utf8'));
  assert.equal(pj.platforms.douyin.video, '成片.合规.mp4');
  assert.equal(pj.platforms.bilibili.video, '成片.合规.mp4');
  assert.match(pj.platforms.x.video, /^成片\.合规-x\.mp4$/);
  assert.ok(fs.existsSync(path.join(dir, '成片.mp4')));
  assert.ok(fs.readdirSync(dir).some(n => n.startsWith('publish.json.体检前-')));
  assert.equal(r.after.ok, true, JSON.stringify(r.after.platforms.map(p => [p.id, p.issues])));
  const xv = r.after.videos['成片.合规-x.mp4'];
  assert.ok(xv.width <= 1920 && xv.height <= 1200);
  assert.ok(xv.lufs >= -20 && xv.black <= 0.5);
});
