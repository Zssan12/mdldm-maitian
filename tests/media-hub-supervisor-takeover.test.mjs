import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

import { stopPidFileIfAny } from '../src/media-hub-supervisor.mjs';

// 旧素材进程不理 SIGTERM、还占着端口：模拟 11-29 13:04 旧进程收 SIGTERM 15 秒才退
async function stubbornServer() {
  const code = `process.on('SIGTERM', () => {});
const s = require('net').createServer().listen(0, '127.0.0.1', () => console.log(s.address().port));`;
  const proc = spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'pipe', 'inherit'] });
  const [buf] = await once(proc.stdout, 'data');
  return { proc, port: Number(String(buf).trim()) };
}

const canBind = (port) => new Promise((resolve) => {
  const s = net.createServer().once('error', () => resolve(false)).listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
});

test('旧进程不肯退：SIGTERM 等不到就 SIGKILL，确认退了、端口放出来才返回 true', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-mh-takeover-'));
  const { proc, port } = await stubbornServer();
  t.after(() => { try { proc.kill('SIGKILL'); } catch {} });
  const pidFile = path.join(tmp, 'maitian-supervisor.pid');
  fs.writeFileSync(pidFile, String(proc.pid));
  assert.equal(await canBind(port), false);
  const logs = [];
  const gone = await stopPidFileIfAny(pidFile, '旧素材进程', (m) => logs.push(m), { termGraceMs: 300, exitWaitMs: 5000 });
  assert.equal(gone, true);
  assert.equal(fs.existsSync(pidFile), false);
  assert.equal(await canBind(port), true);
  assert.match(logs.join('\n'), /已接管并停止旧素材进程/);
});

test('旧进程等满还没退：返回 false、留着 pid 文件，不谎报已停止', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-mh-takeover-'));
  const { proc } = await stubbornServer();
  t.after(() => { try { proc.kill('SIGKILL'); } catch {} });
  const pidFile = path.join(tmp, 'maitian-supervisor.pid');
  fs.writeFileSync(pidFile, String(proc.pid));
  const logs = [];
  const gone = await stopPidFileIfAny(pidFile, '旧素材进程', (m) => logs.push(m), { termGraceMs: 10000, exitWaitMs: 400 });
  assert.equal(gone, false);
  assert.equal(fs.existsSync(pidFile), true);
  assert.doesNotMatch(logs.join('\n'), /已接管并停止/);
  assert.match(logs.join('\n'), /还没退出，端口还占着/);
});
