// CLI 子命令：hub douyin <...> 与 hub group <...> 的账号与矩阵分组管理
import { db, getMeta } from './db.mjs';
import { config } from './feishu.mjs';
import * as drv from './driver.mjs';
import {
  douyinAccountsOf, douyinTargets, resolveDouyinTarget, isDouyinTarget, getDouyinIdentity,
} from './douyin-accounts.mjs';
import { getTarget } from './targets.mjs';
import { groupsOf, resolveGroup, groupTargetIds } from './groups.mjs';
import { saveDouyinAccounts, syncDouyinFromCcbag, saveGroups, provisionGroupAndSave } from './config-admin.mjs';

/** 执行 `hub douyin <list|add|update|remove|import-ccbag|login|doctor>`。 */
export async function runDouyinCli({ args, opt, loginPage, shimAccount, doctor }) {
  const sub = args[1] || 'list';
  if (sub === 'list') {
    const targets = douyinAccountsOf(config).filter(a => !a.removed);
    if (args.includes('--json')) {
      console.log(JSON.stringify(targets.map(a => {
        const tid = a.id === 'default' ? 'douyin' : `douyin@${a.id}`;
        const idRow = getDouyinIdentity(db, tid);
        return {
          id: a.id, targetId: tid, name: a.name, nickname: a.nickname, uid: a.uid || idRow?.uid || '',
          verifiedNickname: idRow?.nickname || getMeta(`loginNick:${tid}`) || '',
          loginState: getMeta(`login:${tid}`) || 'unchecked',
          loginReason: getMeta(`loginReason:${tid}`) || '',
          enabled: a.enabled, chromePort: a.chromePort, chromeProfile: a.chromeProfile,
          ccbagAccount: a.ccbagAccount, dailyCap: a.dailyCap, quietHours: a.quietHours, note: a.note,
        };
      }), null, 2));
      return;
    }
    if (!targets.length) {
      console.log('还没有单独配置多抖音号（当前走默认单号模式）。用 `hub douyin import-ccbag` 导入本机账号，或 `hub douyin add <id> <名称>` 添加。');
      return;
    }
    for (const a of targets) {
      const tid = a.id === 'default' ? 'douyin' : `douyin@${a.id}`;
      const idRow = getDouyinIdentity(db, tid);
      const st = getMeta(`login:${tid}`) === 'ok' ? '已登录' : getMeta(`login:${tid}`) === 'out' ? '未登录' : '未检查';
      const verified = idRow?.nickname ? ` 实测昵称:${idRow.nickname}` : '';
      const expect = a.nickname ? ` 期望昵称:${a.nickname}` : '';
      const cc = a.ccbagAccount ? ` [CCBagB:${a.ccbagAccount}]` : '';
      console.log(`${a.enabled ? '●' : '○'} ${tid}\t${a.name}${expect}${verified}\t状态:${st}\t端口:${a.chromePort}\t目录:${a.chromeProfile}${cc}${a.note ? `\t备注:${a.note}` : ''}`);
    }
    return;
  }
  if (sub === 'add') {
    const id = args[2], name = args[3];
    if (!id || !name) throw Object.assign(new Error('用法：hub douyin add <账号id> <显示名> [--nickname 期望昵称] [--note 备注]'), { quiet: true });
    const current = douyinAccountsOf(config).filter(a => !a.removed).map(({ id: aid, name: aname, nickname, uid, note, ccbagAccount, dailyCap, quietHours, enabled }) => ({ id: aid, name: aname, nickname, uid, note, ccbagAccount, dailyCap, quietHours, enabled }));
    if (current.some(a => a.id === id)) throw Object.assign(new Error(`抖音账号 ${id} 已存在`), { quiet: true });
    current.push({
      id,
      name,
      nickname: opt('--nickname') || '',
      uid: opt('--uid') || '',
      note: opt('--note') || '',
      ccbagAccount: opt('--ccbag') || '',
      ...(opt('--daily-cap') !== null ? { dailyCap: Number(opt('--daily-cap')) } : {}),
      ...(opt('--quiet-hours') !== null ? { quietHours: opt('--quiet-hours') } : {}),
      enabled: true,
    });
    saveDouyinAccounts({ action: 'replace', douyinAccounts: current });
    const added = douyinAccountsOf(config).find(a => a.id === id);
    console.log(`已添加抖音账号：${id === 'default' ? 'douyin' : 'douyin@' + id}（${added.name}，端口 ${added.chromePort}，目录 ${added.chromeProfile}）`);
    return;
  }
  if (sub === 'update') {
    const id = args[2];
    if (!id) throw Object.assign(new Error('用法：hub douyin update <账号id> [--name 名称] [--nickname 期望昵称] [--note 备注] [--uid UID] [--daily-cap 条数] [--quiet-hours HH:MM-HH:MM|none] [--enable|--disable]'), { quiet: true });
    const current = douyinAccountsOf(config).filter(a => !a.removed).map(({ id: aid, name, nickname, uid, note, ccbagAccount, dailyCap, quietHours, enabled }) => ({ id: aid, name, nickname, uid, note, ccbagAccount, dailyCap, quietHours, enabled }));
    const row = current.find(a => a.id === id);
    if (!row) throw Object.assign(new Error(`找不到抖音账号：${id}`), { quiet: true });
    if (opt('--name') !== null) row.name = opt('--name');
    if (opt('--nickname') !== null) row.nickname = opt('--nickname');
    if (opt('--note') !== null) row.note = opt('--note');
    if (opt('--uid') !== null) row.uid = opt('--uid');
    if (opt('--daily-cap') !== null) row.dailyCap = Number(opt('--daily-cap'));
    if (opt('--quiet-hours') !== null) row.quietHours = opt('--quiet-hours');
    if (args.includes('--enable')) row.enabled = true;
    if (args.includes('--disable')) row.enabled = false;
    saveDouyinAccounts({ action: 'replace', douyinAccounts: current });
    console.log(`已更新抖音账号：${id}（${row.name}，启用：${row.enabled ? '是' : '否'}）`);
    return;
  }
  if (sub === 'remove') {
    const id = args[2];
    if (!id) throw Object.assign(new Error('用法：hub douyin remove <账号id>'), { quiet: true });
    const current = douyinAccountsOf(config).filter(a => !a.removed).map(({ id: aid, name, nickname, uid, note, ccbagAccount, dailyCap, quietHours, enabled }) => ({ id: aid, name, nickname, uid, note, ccbagAccount, dailyCap, quietHours, enabled }));
    if (!current.some(a => a.id === id)) throw Object.assign(new Error(`找不到抖音账号：${id}`), { quiet: true });
    saveDouyinAccounts({ action: 'replace', douyinAccounts: current.filter(a => a.id !== id) });
    console.log(`已移除抖音账号：${id}（资料夹与端口分配已保留，重新添加同 ID 会复用）`);
    return;
  }
  if (sub === 'import-ccbag') {
    const customPath = args[2] && !args[2].startsWith('--') ? args[2] : undefined;
    const res = syncDouyinFromCcbag(customPath);
    console.log(`已从 CCBagB 导入抖音号清单：新增 ${res.added.length} 个（${res.added.join('、') || '无'}），更新 ${res.updated.length} 个，当前共 ${res.douyinAccounts.length} 个抖音账号`);
    return;
  }
  if (sub === 'login') {
    const target = resolveDouyinTarget(config, args[2]);
    await drv.openTargetLogin(target, [loginPage], { force: args.includes('--force') });
    console.log(`已在 CCBagB「${shimAccount(target)}」号里为 ${target.name} 打开登录页，请扫码登录后运行：node src/hub.mjs douyin doctor ${target.accountId}`);
    return;
  }
  if (sub === 'doctor') {
    const targets = args[2] && !args[2].startsWith('--') ? [resolveDouyinTarget(config, args[2]).id] : douyinTargets(config).map(t => t.id);
    await doctor(targets);
    return;
  }
  throw Object.assign(new Error('用法：hub douyin <list|add|update|remove|import-ccbag|login|doctor>'), { quiet: true });
}

/** 执行 `hub group <list|add|remove|login|doctor>`。 */
export async function runGroupCli({ args, opt, nameOf, loginPages, baseOf, isIsolatedTarget, hasCcbagAccount, shimAccount, doctor }) {
  const sub = args[1] || 'list';
  if (sub === 'list') {
    const list = groupsOf(config).filter(g => !g.removed);
    if (args.includes('--json')) { console.log(JSON.stringify(list, null, 2)); return; }
    if (!list.length) { console.log('还没有配置矩阵分组。用 `hub group add <id> <名称> --topic 定位 --provision` 一键新建。'); return; }
    for (const g of list) {
      const slots = Object.entries(g.accounts).map(([p, acc]) => `${nameOf(acc === 'default' ? p : `${p}@${acc}`)}`).join(' + ');
      console.log(`${g.enabled ? '●' : '○'} ${g.id}\t${g.name}${g.topic ? ` [${g.topic}]` : ''}\t${slots}${g.note ? `\t备注:${g.note}` : ''}`);
    }
    return;
  }
  if (sub === 'add') {
    const id = args[2], name = args[3];
    if (!id || !name) throw Object.assign(new Error('用法：hub group add <分组id> <名称> [--topic 内容定位] [--douyin 账号] [--xhs 账号] [--bilibili 账号] [--provision]'), { quiet: true });
    const topic = opt('--topic') || '', note = opt('--note') || '';
    if (args.includes('--provision')) {
      provisionGroupAndSave({ id, name, topic, note, enabled: true });
      console.log(`已一键创建矩阵分组「${name}」（${id}）及独立抖音/小红书/B站账号`);
      return;
    }
    const current = groupsOf(config).filter(g => !g.removed).map(({ id: gid, name: gname, topic: gtopic, note: gnote, channels, topics, enabled, accounts }) => ({ id: gid, name: gname, topic: gtopic, note: gnote, channels, topics, enabled, accounts }));
    if (current.some(g => g.id === id)) throw Object.assign(new Error(`矩阵分组 ${id} 已存在`), { quiet: true });
    const accounts = {};
    if (opt('--douyin')) accounts.douyin = opt('--douyin');
    if (opt('--xhs')) accounts.xhs = opt('--xhs');
    if (opt('--bilibili')) accounts.bilibili = opt('--bilibili');
    current.push({ id, name, topic, note, enabled: true, accounts });
    saveGroups({ action: 'replace', groups: current });
    console.log(`已添加矩阵分组：${id}（${name}）`);
    return;
  }
  if (sub === 'remove') {
    const id = args[2];
    if (!id) throw Object.assign(new Error('用法：hub group remove <分组id>'), { quiet: true });
    const current = groupsOf(config).filter(g => !g.removed).map(({ id: gid, name: gname, topic: gtopic, note: gnote, channels, topics, enabled, accounts }) => ({ id: gid, name: gname, topic: gtopic, note: gnote, channels, topics, enabled, accounts }));
    if (!current.some(g => g.id === id)) throw Object.assign(new Error(`找不到矩阵分组：${id}`), { quiet: true });
    saveGroups({ action: 'replace', groups: current.filter(g => g.id !== id) });
    console.log(`已移除矩阵分组：${id}`);
    return;
  }
  if (sub === 'doctor') {
    const tids = groupTargetIds(config, args[2]);
    if (!tids.length) { console.log(`分组「${resolveGroup(config, args[2]).name}」没有开启的平台，跳过体检`); return; }
    await doctor(tids);
    return;
  }
  if (sub === 'login') {
    const force = args.includes('--force');
    const tids = groupTargetIds(config, args[2]);
    if (!tids.length) throw new Error(`分组「${resolveGroup(config, args[2]).name}」没有开启的平台`);
    const std = tids.filter(id => !isDouyinTarget(id) && !isIsolatedTarget(id) && !hasCcbagAccount(id));
    const iso = tids.filter(id => isDouyinTarget(id) || isIsolatedTarget(id) || hasCcbagAccount(id));
    if (std.length) await drv.openDefaultLogin(std.map(i => loginPages[baseOf(i)]), { force });
    for (const id of iso) {
      const target = isDouyinTarget(id) ? resolveDouyinTarget(config, id) : getTarget(config, id);
      await drv.openTargetLogin(target, [loginPages[baseOf(id)]], { force });
      console.log(`${target.name}：已在 CCBagB「${shimAccount(target)}」号里打开登录页`);
    }
    return;
  }
  throw Object.assign(new Error('用法：hub group <list|add|remove|login|doctor>'), { quiet: true });
}
