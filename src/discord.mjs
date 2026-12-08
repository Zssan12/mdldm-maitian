// 发 Discord：借本机 bothouse 桥的 send 命令发到指定频道，不另建机器人或 webhook。
// 配置 config.discord = { cli, dataDir, project, session, alertProject?, alertSession? }；
// 也可以配 config.discordAlerts = { project?, session } 覆盖服务提醒目标；没配单独提醒频道时回落到 config.discord.session。
// 没配就只写日志。失败只打印，不影响主流程。
import { execFile } from 'node:child_process';
import { config } from './feishu.mjs';

export function discordTarget(cfg = config) {
  const d = cfg?.discord || {};
  return d.cli && d.project && d.session ? d : null;
}

export function discordAlertConfig(cfg = config) {
  const d = cfg?.discord || {};
  const a = cfg?.discordAlerts || {};
  const project = a.project || d.alertProject || d.project || '';
  const session = a.session || d.alertSession || d.session || '';
  if (!project && !session) return cfg;
  return {
    ...cfg,
    discord: {
      ...d,
      ...(project ? { project } : {}),
      ...(session ? { session } : {}),
    },
  };
}

export function discordAlertTarget(cfg = config) {
  return discordTarget(discordAlertConfig(cfg));
}

export function notifyDiscord(text, { cfg = config } = {}) {
  console.log(`[Discord] ${String(text).replace(/\n/g, ' | ')}`);
  const d = discordTarget(cfg);
  if (!d) return Promise.resolve({ ok: false, error: '还没配置 Discord 发送目标' });
  const args = ['send', '-p', d.project, '-s', d.session, '--stdin', ...(d.dataDir ? ['--data-dir', d.dataDir] : [])];
  // 桥的工作区环境变量会把消息绑到当前任务，去掉后按 -p/-s 发
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('CC_')));
  return new Promise((ok) => {
    const p = execFile(d.cli, args, { env, timeout: 30000 }, (e, out, err) => {   // 来源：沿用 feishu.mjs 发送超时 10 秒，桥 send 要等平台回执，再留余量
      if (e) { console.error('Discord 通知失败：', String(err || e.message).trim().slice(0, 300)); ok({ ok: false, error: String(err || e.message).trim() }); }
      else ok({ ok: true, out: String(out).trim() });
    });
    p.stdin.on('error', () => {});
    p.stdin.end(String(text));
  });
}

export function notifyDiscordAlert(text, { cfg = config } = {}) {
  return notifyDiscord(text, { cfg: discordAlertConfig(cfg) });
}
