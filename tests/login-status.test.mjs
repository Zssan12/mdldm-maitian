import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maitian-login-status-'));
process.env.MAITIAN_CONFIG = path.join(dir, 'config.json');
fs.writeFileSync(process.env.MAITIAN_CONFIG, JSON.stringify({ rootPath: dir, web: { key: 'x' }, chromeProfile: path.join(dir, 'chrome') }));
const { assessProbe } = await import('../src/login-status.mjs');

test('login redirect is explicit negative evidence', () => {
  for (const url of [
    'https://creator.xiaohongshu.com/login?source=official',
    'https://channels.weixin.qq.com/login.html',
    'https://accounts.google.com/signin',
  ]) {
    const r = assessProbe('xhs', { url, ready: false, loginText: false });
    assert.equal(r.state, 'out');
    assert.equal(r.ok, false);
  }
});

test('only a real upload control is positive evidence', () => {
  const r = assessProbe('channels', { url: 'https://channels.weixin.qq.com/platform/post/create', ready: true, loginText: false });
  assert.equal(r.state, 'ok');
  assert.equal(r.ok, true);
});

test('no positive evidence is unknown, never a stale logged-in state', () => {
  const r = assessProbe('xhs', { url: 'https://creator.xiaohongshu.com/publish/publish', ready: false, loginText: false });
  assert.equal(r.state, 'unknown');
  assert.equal(r.ok, false);
  assert.match(r.reason, /没读到已登录证据/);
});

test('visible login copy without a redirect is negative evidence', () => {
  const r = assessProbe('douyin', { url: 'https://creator.douyin.com/creator-micro/content/upload', ready: false, loginText: true });
  assert.equal(r.state, 'out');
});
