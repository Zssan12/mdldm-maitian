import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-traffic-alerts-'));
process.env.MAITIAN_CONFIG = path.join(dir, 'config.json');
process.env.MAITIAN_DB = path.join(dir, 'hub.db');
fs.writeFileSync(process.env.MAITIAN_CONFIG, JSON.stringify({ name: 'z家' }));

const { db, setMeta, getMeta } = await import('../src/db.mjs');
const alerts = await import('../src/traffic-alerts.mjs');

const NOW = Date.parse('2026-11-28T12:00:00+08:00');
function reset() {
  for (const t of ['episodes', 'tasks', 'metrics', 'samples', 'meta']) db.prepare(`DELETE FROM ${t}`).run();
}
function episode(id, schedule, name = id) {
  db.prepare('INSERT INTO episodes (id, episode, name, dir, schedule, created_at) VALUES (?,?,?,?,?,?)').run(id, 1, name, dir, schedule, schedule);
}
function task(eid, platform, state = 'published') {
  db.prepare('INSERT INTO tasks (episode_id, platform, state, detail, url, updated_at) VALUES (?,?,?,?,?,?)').run(eid, platform, state, '', 'https://example.com/v', new Date(NOW).toISOString());
}
function metric(day, eid, platform, views) {
  db.prepare('INSERT INTO metrics (day, episode_id, platform, views, likes, comments, favorites, shares, extra, collected_at) VALUES (?,?,?,?,?,?,?,?,?,?)').run(day, eid, platform, views, 0, 0, 0, 0, '{}', new Date(NOW).toISOString());
}
function sample(ts, eid, platform, views) {
  db.prepare('INSERT INTO samples (ts, episode_id, platform, views, likes, comments, favorites, shares) VALUES (?,?,?,?,?,?,?,?)').run(ts, eid, platform, views, 0, 0, 0, 0);
}
const cfg = () => alerts.normalizeTrafficAlertConfig({});

beforeEach(reset);

test('默认阈值来自用户点头的调研例子', () => {
  const c = cfg();
  assert.equal(c.low.enabled, true);
  assert.equal(c.low.ratio, 0.3);
  assert.equal(c.surge.enabled, true);
  assert.equal(c.surge.factor, 3);
  assert.equal(c.noData.enabled, true);
  assert.equal(c.noData.days, 2);
  assert.equal(c.cooldownHours, 24);
});

test('同龄同平台播放低于阈值会判出异常', () => {
  episode('old', '2026-11-20T12:00:00+08:00', '老一期');
  episode('cur', '2026-11-27T12:00:00+08:00', '新一期');
  task('old', 'douyin'); task('cur', 'douyin');
  metric('2026-11-21', 'old', 'douyin', 1000);
  metric('2026-11-28', 'cur', 'douyin', 200);
  const r = alerts.detectTrafficAlerts(cfg(), NOW);
  const hit = r.incidents.find(x => x.rule === 'low');
  assert.ok(hit);
  assert.match(hit.message, /新一期/);
  assert.match(hit.message, /20%/);
});

test('同龄播放不低于阈值不报警', () => {
  episode('old', '2026-11-20T12:00:00+08:00', '老一期');
  episode('cur', '2026-11-27T12:00:00+08:00', '新一期');
  task('old', 'douyin'); task('cur', 'douyin');
  metric('2026-11-21', 'old', 'douyin', 1000);
  metric('2026-11-28', 'cur', 'douyin', 500);
  const r = alerts.detectTrafficAlerts(cfg(), NOW);
  assert.equal(r.incidents.some(x => x.rule === 'low'), false);
});

test('二十四小时播放涨到设定倍数会判出暴涨', () => {
  episode('cur', '2026-11-20T12:00:00+08:00', '突然爆的一期');
  task('cur', 'xhs');
  sample('2026-11-27T03:00', 'cur', 'xhs', 100);
  sample('2026-11-28T03:30', 'cur', 'xhs', 350);
  const r = alerts.detectTrafficAlerts(cfg(), NOW);
  const hit = r.incidents.find(x => x.rule === 'surge');
  assert.ok(hit);
  assert.match(hit.message, /3\.5 倍/);
});

test('平台连续没有新流量数据会判出采集异常', () => {
  episode('cur', '2026-11-20T12:00:00+08:00', '还在采集的一期');
  task('cur', 'bilibili');
  metric('2026-11-25', 'cur', 'bilibili', 100);
  const r = alerts.detectTrafficAlerts(cfg(), NOW);
  const hit = r.incidents.find(x => x.rule === 'noData');
  assert.ok(hit);
  assert.match(hit.message, /B站/);
  assert.match(hit.message, /3 天/);
});

test('补登记的老内容不会因为登记时间新而误报没采到数据', () => {
  episode('old-adopted', '2026-10-01T12:00:00+08:00', '很早以前的一期');
  task('old-adopted', 'bilibili');
  const r = alerts.detectTrafficAlerts(cfg(), NOW);
  assert.equal(r.incidents.some(x => x.rule === 'noData'), false);
});

test('头三天加密采样也算采到了数据', () => {
  episode('cur', '2026-11-26T12:00:00+08:00', '还在头三天的一期');
  task('cur', 'xhs');
  sample('2026-11-28T03:30', 'cur', 'xhs', 100);
  const r = alerts.detectTrafficAlerts(cfg(), NOW);
  assert.equal(r.incidents.some(x => x.rule === 'noData'), false);
});

test('同一次异常不重复发，恢复后再异常受冷却限制', () => {
  const c = cfg();
  const key = 'trafficAlert:test:one';
  assert.equal(alerts.shouldSendTrafficAlert(key, true, c, NOW), true);
  assert.equal(alerts.shouldSendTrafficAlert(key, true, c, NOW + 3600e3), false);
  alerts.shouldSendTrafficAlert(key, false, c, NOW + 7200e3);
  assert.equal(alerts.shouldSendTrafficAlert(key, true, c, NOW + 10800e3), false);
  assert.equal(alerts.shouldSendTrafficAlert(key, true, c, NOW + 25 * 3600e3), true);
});

test('页面提交的配置会校验范围和未知字段', () => {
  assert.equal(alerts.validateTrafficAlertConfig({ low: { enabled: false, ratio: 0.2 }, surge: { enabled: true, factor: 4 }, noData: { enabled: true, days: 3 }, cooldownHours: 12 }).ok, true);
  assert.equal(alerts.validateTrafficAlertConfig({ low: { enabled: true, ratio: 1.2 } }).ok, false);
  assert.equal(alerts.validateTrafficAlertConfig({ surprise: true }).ok, false);
});
