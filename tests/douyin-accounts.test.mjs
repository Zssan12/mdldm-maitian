import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  douyinAccountsOf, douyinTargets, resolveDouyinTarget, targetDisplayName,
  planCcbagImport, initDouyinTables, computeVideoFingerprint, checkDuplicateVideo,
  recordVideoFingerprint, acquireDouyinLock, releaseDouyinLock, checkDouyinCooldown,
  recordDouyinRun, verifyDouyinAccountIdentity, serializeDouyinBatches,
  assessDouyinIdentityPage,
} from '../src/douyin-accounts.mjs';
import { initAccountTraffic } from '../src/account-traffic.mjs';
import { getTargets, getTarget } from '../src/targets.mjs';
import { accountTargets } from '../src/account-targets.mjs';

const baseCfg = {
  chromePort: 9333,
  chromeProfile: '/tmp/mt-dy-test-profile',
  bilibiliAccounts: [{ id: 'second', name: 'B副号', uid: '100', chromePort: 22222 }],
  douyinAccounts: [
    { id: 'jieguang', name: '借光', nickname: '借光', note: '主抖音号', enabled: true },
    { id: 'hao2', name: '号2', nickname: '科学小号', note: '副抖音号', enabled: true },
    { id: 'paused', name: '暂停号', enabled: false },
  ],
};

test('multi-Douyin accounts get isolated stable ports/profiles and resolve by id or display name', () => {
  const list = douyinAccountsOf(baseCfg);
  assert.equal(list.length, 3);
  const targets = douyinTargets(baseCfg);
  assert.deepEqual(targets.map(t => t.id), ['douyin@jieguang', 'douyin@hao2']);
  assert.notEqual(targets[0].chromePort, targets[1].chromePort);
  assert.notEqual(targets[0].chromePort, 9333);
  assert.notEqual(targets[0].chromePort, 22222);
  assert.notEqual(targets[0].chromeProfile, targets[1].chromeProfile);
  assert.match(targets[0].chromeProfile, /-douyin\/jieguang$/);

  assert.equal(resolveDouyinTarget(baseCfg, 'jieguang').id, 'douyin@jieguang');
  assert.equal(resolveDouyinTarget(baseCfg, '借光').id, 'douyin@jieguang');
  assert.equal(resolveDouyinTarget(baseCfg, 'douyin@hao2').id, 'douyin@hao2');
  assert.equal(targetDisplayName('douyin@jieguang', baseCfg), '抖音 · 借光');

  // Integrated into targets.mjs & account-targets.mjs
  const allTargets = getTargets(baseCfg);
  assert.ok(allTargets.some(t => t.id === 'douyin@jieguang'));
  assert.ok(allTargets.some(t => t.id === 'douyin@hao2'));
  assert.equal(getTarget(baseCfg, 'douyin@jieguang').name, '抖音 · 借光');

  const trafficTargets = accountTargets(baseCfg);
  assert.deepEqual(trafficTargets.filter(t => t.platform === 'douyin').map(t => t.id), ['douyin@jieguang', 'douyin@hao2']);
});

test('Douyin login landing marketing copy is negative evidence, not a logged-in page', () => {
  const marketingLoginText = '抖音创作者的一站式创作与服务平台\n扫码登录\n验证码登录\n发布视频\n作品管理';
  const out = assessDouyinIdentityPage({
    url: 'https://creator.douyin.com/creator-micro/home',
    text: marketingLoginText,
    api: { statusCode: 8, statusMsg: '用户未登录', user: null },
    domNickname: '',
  });
  assert.equal(out.loggedIn, false);
  assert.match(out.reason, /未登录/);
});

test('Douyin identity requires user evidence; ambiguous pages stay unconfirmed', () => {
  const apiUser = assessDouyinIdentityPage({
    url: 'https://creator.douyin.com/creator-micro/home',
    text: '作品管理',
    api: { statusCode: 0, statusMsg: '', user: { uid: 12345, sec_uid: 'sec', nickname: '借光', follower_count: 20 } },
  });
  assert.equal(apiUser.loggedIn, true);
  assert.equal(apiUser.uid, '12345');
  assert.equal(apiUser.nickname, '借光');

  const ambiguous = assessDouyinIdentityPage({
    url: 'https://creator.douyin.com/creator-micro/home',
    text: '作品管理\n发布视频',
    api: { statusCode: 0, statusMsg: '', user: null },
  });
  assert.equal(ambiguous.loggedIn, false);
  assert.equal(ambiguous.reason, '未读到抖音登录信息');
});

test('douyinAccountsOf rejects invalid ids, duplicate ports, shared profiles, and Bilibili port collisions', () => {
  assert.throws(() => douyinAccountsOf({ ...baseCfg, douyinAccounts: [{ id: '../bad', name: '坏' }] }), /标识无效/);
  assert.throws(() => douyinAccountsOf({ ...baseCfg, douyinAccounts: [{ id: 'a', name: 'A', chromePort: 22222 }] }), /端口.*冲突/);
  assert.throws(() => douyinAccountsOf({
    ...baseCfg,
    douyinAccounts: [
      { id: 'a', name: 'A', chromeProfile: '/tmp/same-dy' },
      { id: 'b', name: 'B', chromeProfile: '/tmp/same-dy' },
    ],
  }), /不能共用浏览器资料目录/);
  assert.throws(() => douyinAccountsOf({
    ...baseCfg,
    douyinAccounts: [
      { id: 'a', name: 'A', uid: '999' },
      { id: 'b', name: 'B', uid: '999' },
    ],
  }), /UID 无效或重复/);
});

test('planCcbagImport imports CCBagB accounts.json read-only and idempotently', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-ccbag-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const ccbagFile = path.join(tmp, 'accounts.json');
  const raw = {
    active: '借光',
    accounts: {
      '借光': { note: '借光号（原机器人浏览器资料夹）' },
      '号2': { note: '占位名，用户报名字后改' },
      '号3': { note: '占位名，用户报名字后改' },
    },
  };
  fs.writeFileSync(ccbagFile, JSON.stringify(raw, null, 2));

  const first = planCcbagImport({ chromeProfile: path.join(tmp, 'profile') }, ccbagFile);
  assert.deepEqual(first.added, ['jieguang', 'hao2', 'hao3']);
  assert.equal(first.douyinAccounts.find(a => a.id === 'jieguang').nickname, '借光');
  assert.equal(first.douyinAccounts.find(a => a.id === 'hao2').nickname, '');
  assert.equal(first.douyinAccounts.find(a => a.id === 'hao2').ccbagAccount, '号2');

  const second = planCcbagImport({ chromeProfile: path.join(tmp, 'profile'), douyinAccounts: first.douyinAccounts }, ccbagFile);
  assert.deepEqual(second.added, []);
  assert.deepEqual(second.updated, []);
  assert.equal(JSON.stringify(JSON.parse(fs.readFileSync(ccbagFile, 'utf8'))), JSON.stringify(raw));
});

test('anti-risk guards enforce cross-account video dedup, serial lock, cooldown, and page nickname verification', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-dy-guards-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const db = new DatabaseSync(path.join(tmp, 'test.db'));
  t.after(() => db.close());
  db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);');
  initAccountTraffic(db);
  initDouyinTables(db);

  // 1. Video fingerprint & cross-account dedup
  const vidA = path.join(tmp, 'a.mp4');
  const vidB = path.join(tmp, 'b.mp4');
  fs.writeFileSync(vidA, Buffer.from('video-content-A-1234567890'));
  fs.writeFileSync(vidB, Buffer.from('video-content-B-0987654321'));
  const fpA = computeVideoFingerprint(vidA);
  const fpB = computeVideoFingerprint(vidB);
  assert.notEqual(fpA, fpB);
  assert.equal(checkDuplicateVideo(db, fpA, 'douyin@jieguang'), null);
  recordVideoFingerprint(db, fpA, 'douyin@jieguang', 'ep-1', 'a.mp4');
  // Same account re-running is allowed by fingerprint guard (episode task lock handles same-ep dedup)
  assert.equal(checkDuplicateVideo(db, fpA, 'douyin@jieguang'), null);
  // Different Douyin account using exact same video is blocked!
  const dup = checkDuplicateVideo(db, fpA, 'douyin@hao2');
  assert.equal(dup.target_id, 'douyin@jieguang');
  assert.equal(dup.episode_id, 'ep-1');

  // 2. Global serial lock
  const owner = acquireDouyinLock(db, 'douyin@jieguang');
  assert.throws(() => acquireDouyinLock(db, 'douyin@hao2'), /串行发片/);
  releaseDouyinLock(db, owner);
  const owner2 = acquireDouyinLock(db, 'douyin@hao2');
  releaseDouyinLock(db, owner2);

  // 3. Cooldown window
  const t0 = 1700000000000;
  recordDouyinRun(db, 'douyin@jieguang', t0);
  const blocked = checkDouyinCooldown(db, 'douyin@hao2', 15, t0 + 5 * 60000);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.waitMs, 10 * 60000);
  assert.equal(checkDouyinCooldown(db, 'douyin@jieguang', 15, t0 + 5 * 60000).ok, true);
  assert.equal(checkDouyinCooldown(db, 'douyin@hao2', 15, t0 + 16 * 60000).ok, true);

  // 4. Live page identity verification (防发错号)
  const target1 = { id: 'douyin@jieguang', accountId: 'jieguang', name: '抖音 · 借光', nickname: '借光', uid: '' };
  const target2 = { id: 'douyin@hao2', accountId: 'hao2', name: '抖音 · 号2', nickname: '科学小号', uid: '' };

  await assert.rejects(
    verifyDouyinAccountIdentity(db, target1, async () => ({ loggedIn: false, reason: '抖音未登录' })),
    /未登录/,
  );
  await assert.rejects(
    verifyDouyinAccountIdentity(db, target1, async () => ({ loggedIn: true, nickname: '别人账号', uid: '111' })),
    /昵称不匹配.*期望「借光」.*实际登录「别人账号」/,
  );
  const ok1 = await verifyDouyinAccountIdentity(db, target1, async () => ({ loggedIn: true, nickname: '借光', uid: '88801', followerCount: 1234 }));
  assert.equal(ok1.nickname, '借光');
  assert.equal(ok1.uid, '88801');

  // Same UID cannot be bound to a second Douyin target!
  await assert.rejects(
    verifyDouyinAccountIdentity(db, target2, async () => ({ loggedIn: true, nickname: '科学小号', uid: '88801' })),
    /已绑定到 douyin@jieguang/,
  );
  // Historical UID mismatch on same target is also rejected!
  await assert.rejects(
    verifyDouyinAccountIdentity(db, target1, async () => ({ loggedIn: true, nickname: '借光', uid: '99999' })),
    /历史绑定不一致/,
  );
});

test('serializeDouyinBatches ensures multiple Douyin accounts never share a parallel batch', () => {
  const batches = [['bilibili', 'douyin@jieguang', 'douyin@hao2'], ['xhs', 'channels']];
  const todo = ['bilibili', 'douyin@jieguang', 'douyin@hao2', 'xhs'];
  assert.deepEqual(serializeDouyinBatches(batches, todo), [
    ['bilibili'],
    ['douyin@jieguang'],
    ['douyin@hao2'],
    ['xhs'],
  ]);
});

test('validateProject validates multi-Douyin bundles, catches non-faststart MP4 and duplicate Douyin videos', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-val-'));
  const prevCfg = process.env.MAITIAN_CONFIG;
  const cfgPath = path.join(tmp, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ rootPath: tmp, chromeProfile: path.join(tmp, 'profile') }));
  process.env.MAITIAN_CONFIG = cfgPath;
  t.after(() => {
    if (prevCfg === undefined) delete process.env.MAITIAN_CONFIG; else process.env.MAITIAN_CONFIG = prevCfg;
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const { validateBundle, validateProject } = await import('../src/validate.mjs');
  // Build a minimal faststart MP4 header (ftyp + moov before mdat) and a bad MP4 (ftyp + mdat before moov)
  const atom = (type, payloadLen = 8) => {
    const b = Buffer.alloc(8 + payloadLen);
    b.writeUInt32BE(8 + payloadLen, 0);
    b.write(type, 4, 4, 'latin1');
    return b;
  };
  fs.writeFileSync(path.join(tmp, 'good1.mp4'), Buffer.concat([atom('ftyp'), atom('moov'), atom('mdat')]));
  fs.writeFileSync(path.join(tmp, 'good2.mp4'), Buffer.concat([atom('ftyp'), atom('moov'), atom('mdat')]));
  fs.writeFileSync(path.join(tmp, 'bad.mp4'), Buffer.concat([atom('ftyp'), atom('mdat'), atom('moov')]));
  fs.mkdirSync(path.join(tmp, '封面'), { recursive: true });
  fs.writeFileSync(path.join(tmp, '封面', 'cover-3x4.png'), Buffer.from('png'));
  fs.writeFileSync(path.join(tmp, '封面', 'cover-4x3.png'), Buffer.from('png'));

  // 1. Valid multi-platform + single Douyin account
  const validPj = {
    version: 1, id: 'ep-01', name: '多平台测试', video: 'good1.mp4',
    covers: { '3x4': '封面/cover-3x4.png', '4x3': '封面/cover-4x3.png' },
    platforms: {
      bilibili: { title: 'B站测试标题', desc: '简介', covers: ['4x3'], tags: ['测试'] },
      'douyin@jieguang': { title: '借光测试标题', body: '借光正文', topics: ['测试'], covers: ['3x4'] },
    },
  };
  fs.writeFileSync(path.join(tmp, 'publish.json'), JSON.stringify(validPj));
  const okRes = await validateProject(tmp);
  assert.equal(okRes.ok, true, okRes.text);

  // 2. Duplicate video across two Douyin accounts in same project must fail
  const dupPj = {
    ...validPj,
    platforms: {
      'douyin@jieguang': { title: '号一标题', body: '正文', covers: ['3x4'] },
      'douyin@hao2': { title: '号二标题', body: '正文', covers: ['3x4'] },
    },
  };
  const dupRes = await validateBundle(dupPj, new Set(['good1.mp4', '封面/cover-3x4.png']), tmp);
  assert.equal(dupRes.ok, false);
  assert.match(dupRes.errors.join('\n'), /指向同一视频/);

  // 3. Separate videos per Douyin account pass
  const splitPj = {
    ...validPj,
    platforms: {
      'douyin@jieguang': { video: 'good1.mp4', title: '号一标题', body: '正文', covers: ['3x4'] },
      'douyin@hao2': { video: 'good2.mp4', title: '号二标题', body: '正文', covers: ['3x4'] },
    },
  };
  const splitRes = await validateBundle(splitPj, new Set(['good1.mp4', 'good2.mp4', '封面/cover-3x4.png', '封面/cover-4x3.png']), tmp);
  assert.equal(splitRes.ok, true, splitRes.text);

  // 4. Non-faststart video fails
  const badFaststart = await validateBundle({ ...validPj, video: 'bad.mp4' }, new Set(['bad.mp4', '封面/cover-3x4.png', '封面/cover-4x3.png']), tmp);
  assert.equal(badFaststart.ok, false);
  assert.match(badFaststart.errors.join('\n'), /faststart/);
});
