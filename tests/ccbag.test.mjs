import test from 'node:test'; import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maitian-ccbag-'));
fs.writeFileSync(path.join(dir, 'accounts.json'), JSON.stringify({ active: '借光', accounts: { 借光: {}, 号2: {}, 号3: {} } }));
process.env.CCBAG_ROOT = dir;
const cfg = path.join(dir, 'config.json');
fs.writeFileSync(cfg, JSON.stringify({ driver: 'direct',
  douyinAccounts: [{ id: 'jieguang', name: '借光', ccbagAccount: '借光' }, { id: 'hao2', name: '号2抖音', ccbagAccount: '号2' }],
  bilibiliAccounts: [{ id: 'default', name: '借光' }, { id: 'hao3', name: '号3' }],
  xhsAccounts: [{ id: 'default', name: '借光' }, { id: 'hao2', name: '号2' }, { id: 'x', name: '没在CCBagB' }] }));
process.env.MAITIAN_CONFIG = cfg;
const { parsePages, parseEvaluate, activeAccount } = await import('../src/ccbag.mjs');
const { ccbagAccountOf } = await import('../src/chrome-shim.mjs');
const { config } = await import('../src/feishu.mjs');

test('CCBagB 页面列表和脚本返回值能解析', () => {
  assert.deepEqual(parsePages('## Pages\n8: about:blank\n9: https://creator.douyin.com/x [selected]'), [
    { id: 8, url: 'about:blank', selected: false }, { id: 9, url: 'https://creator.douyin.com/x', selected: true }]);
  assert.deepEqual(parseEvaluate('Script ran on page and returned:\n```json\n{"a":1}\n```'), { a: 1 });
  assert.equal(parseEvaluate('```json\n"加载中"\n```'), '加载中');
  assert.equal(activeAccount(), '借光');
});

test('各平台各号对应到 CCBagB 里的号；没对应上的用当前号不切换', () => {
  assert.equal(ccbagAccountOf({ platform: 'douyin', accountId: 'hao2' }), '号2');
  assert.equal(ccbagAccountOf({ platform: 'bilibili', accountId: 'hao3' }), '号3');
  assert.equal(ccbagAccountOf({ platform: 'bilibili' }), '借光');
  assert.equal(ccbagAccountOf({ platform: 'xhs', accountId: 'hao2' }), '号2');
  assert.equal(ccbagAccountOf({ platform: 'xhs', accountId: 'x' }), null);
  assert.equal(ccbagAccountOf(config), null);
  assert.equal(ccbagAccountOf({ platform: 'youtube' }), null);
});
