import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-discord-'));
const log = path.join(dir, 'sent.txt');
const cli = path.join(dir, 'fake-bothouse.sh');
fs.writeFileSync(cli, `#!/bin/sh\necho "$@" > ${log}.args\ncat > ${log}\nenv | grep '^CC_' > ${log}.env || true\necho ok\n`, { mode: 0o755 });
process.env.MAITIAN_CONFIG = path.join(dir, 'config.json');
process.env.MAITIAN_DB = path.join(dir, 'hub.db');
process.env.CC_HANDOFF = 'should-not-leak';
fs.writeFileSync(process.env.MAITIAN_CONFIG, JSON.stringify({ name: 'z家', discord: { cli, project: 'p1', session: 'discord:42' } }));

const { db } = await import('../src/db.mjs');
const alerts = await import('../src/traffic-alerts.mjs');
const NOW = Date.parse('2026-11-28T12:00:00+08:00');

test('命中的流量异常默认发到配置的 Discord 频道', async () => {
  db.prepare('INSERT INTO episodes (id, episode, name, dir, schedule, created_at) VALUES (?,?,?,?,?,?)').run('cur', 1, '新一期', dir, '2026-11-20T12:00:00+08:00', '2026-11-20T12:00:00+08:00');
  db.prepare('INSERT INTO tasks (episode_id, platform, state, detail, url, updated_at) VALUES (?,?,?,?,?,?)').run('cur', 'douyin', 'published', '', 'https://example.com/v', new Date(NOW).toISOString());
  const r = await alerts.evaluateTrafficAlerts({ now: NOW });
  assert.equal(r.sent.length, 1);
  assert.match(fs.readFileSync(log, 'utf8'), /连续没采到数据/);
  assert.equal(fs.readFileSync(log + '.args', 'utf8').trim(), 'send -p p1 -s discord:42 --stdin');
  assert.equal(fs.readFileSync(log + '.env', 'utf8').trim(), '');
  const again = await alerts.evaluateTrafficAlerts({ now: NOW + 3600e3 });
  assert.equal(again.sent.length, 0);
});
