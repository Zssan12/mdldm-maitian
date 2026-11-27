// 媒体素材管理后端守护：随麦田 daemon 同生命周期拉起/保活 127.0.0.1:8790（只绑定本机回环，不暴露外网端口）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_MEDIA_HUB_DIR = '/Users/xinyangzhai/media-asset-hub';
const PYTHON_CANDIDATES = [
  '/opt/homebrew/bin/python3.14',
  '/opt/homebrew/bin/python3.12',
  '/opt/homebrew/bin/python3',
  '/usr/local/bin/python3',
];

function findPython(preferred) {
  const list = [preferred, process.env.MAITIAN_MEDIA_HUB_PYTHON, ...PYTHON_CANDIDATES].filter(Boolean);
  for (const bin of list) {
    try { if (fs.existsSync(bin)) return bin; } catch {}
  }
  return 'python3';
}

/** 解析媒体素材后端运行参数；仅允许监听本机回环，避免绕过 8787 鉴权。 */
export function resolveMediaHubConfig(config = {}) {
  const enabled = process.env.HUB_NO_MEDIA_HUB !== '1' && config.mediaHub?.enabled !== false;
  const dir = process.env.MAITIAN_MEDIA_HUB_DIR || config.mediaHub?.dir || DEFAULT_MEDIA_HUB_DIR;
  const port = Number(config.mediaHub?.port) || 8790;
  const host = '127.0.0.1';
  const hubHome = process.env.MEDIA_HUB_HOME || config.mediaHub?.hubHome || path.join(os.homedir(), '.cache', 'media-asset-hub');
  const python = findPython(config.mediaHub?.python);
  const exists = fs.existsSync(path.join(dir, 'media_hub', 'cli.py'));
  return { enabled: enabled && exists, dir, host, port, hubHome, python };
}

async function healthOk(host, port) {
  try {
    const r = await fetch(`http://${host}:${port}/api/health`, { signal: AbortSignal.timeout(1500) });
    return r.ok;
  } catch {
    return false;
  }
}

async function stopPidFileIfAny(pidFile, label, log) {
  if (!fs.existsSync(pidFile)) return;
  let pid = 0;
  try { pid = Number(fs.readFileSync(pidFile, 'utf8').trim()); } catch {}
  if (pid > 1) {
    try {
      process.kill(pid, 'SIGTERM');
      for (let i = 0; i < 15; i++) {
        await new Promise(r => setTimeout(r, 200));
        try { process.kill(pid, 0); } catch { break; }
      }
      log(`已接管并停止${label} (pid ${pid})`);
    } catch {}
  }
  try { fs.unlinkSync(pidFile); } catch {}
}

/**
 * 启动并监管媒体素材管理后端，随 com.maitian.daemon 同步启停与自动拉起。
 */
export async function startMediaHubSupervisor(config = {}, { log = console.log, error = console.error } = {}) {
  const cfg = resolveMediaHubConfig(config);
  if (!cfg.enabled) return null;

  let child = null;
  let stopping = false;
  let starting = null;
  const supPidFile = path.join(cfg.hubHome, 'maitian-supervisor.pid');

  const spawnChild = async () => {
    if (stopping) return false;
    if (starting) return starting;
    starting = (async () => {
      await stopPidFileIfAny(path.join(cfg.hubHome, 'server.pid'), '旧独立媒体素材进程', log);
      await stopPidFileIfAny(supPidFile, '上次托管的媒体素材进程', log);
      if (await healthOk(cfg.host, cfg.port)) {
        log(`媒体素材服务已在线：http://${cfg.host}:${cfg.port}`);
        return true;
      }

      const logDir = path.join(ROOT, 'data');
      fs.mkdirSync(logDir, { recursive: true });
      const logFd = fs.openSync(path.join(logDir, 'media-hub.log'), 'a');
      const extraPath = ['/opt/homebrew/bin', path.join(os.homedir(), '.local/bin'), '/usr/local/bin', process.env.PATH || '/usr/bin:/bin'].join(':');
      const env = { ...process.env, PATH: extraPath, MEDIA_HUB_HOME: cfg.hubHome, PYTHONUNBUFFERED: '1' };

      const proc = spawn(cfg.python, ['-m', 'media_hub.cli', 'serve', '--host', cfg.host, '--port', String(cfg.port)], {
        cwd: cfg.dir,
        env,
        stdio: ['ignore', logFd, logFd],
      });
      try { fs.closeSync(logFd); } catch {}
      child = proc;
      try { fs.mkdirSync(cfg.hubHome, { recursive: true }); fs.writeFileSync(supPidFile, String(proc.pid)); } catch {}

      proc.on('exit', (code, sig) => {
        if (child === proc) child = null;
        try { if (fs.existsSync(supPidFile) && fs.readFileSync(supPidFile, 'utf8').trim() === String(proc.pid)) fs.unlinkSync(supPidFile); } catch {}
        if (!stopping) error(`媒体素材服务退出 (code=${code}, sig=${sig})，将在下次保活或请求前自动拉起`);
      });
      proc.on('error', (err) => {
        if (child === proc) child = null;
        error('媒体素材服务启动出错：' + err.message);
      });

      for (let i = 0; i < 20; i++) {
        if (stopping || !child) break;
        if (await healthOk(cfg.host, cfg.port)) {
          log(`媒体素材服务已随麦田拉起 (pid ${proc.pid}) -> http://${cfg.host}:${cfg.port}`);
          return true;
        }
        await new Promise(r => setTimeout(r, 250));
      }
      return await healthOk(cfg.host, cfg.port);
    })();
    try { return await starting; } finally { starting = null; }
  };

  await spawnChild();

  return {
    ensureAlive: async () => {
      if (stopping) return false;
      if (await healthOk(cfg.host, cfg.port)) return true;
      return spawnChild();
    },
    stop: async () => {
      stopping = true;
      const proc = child;
      child = null;
      if (!proc || proc.killed) return;
      try { proc.kill('SIGTERM'); } catch {}
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          try { proc.kill('SIGKILL'); } catch {}
          resolve();
        }, 1500);
        proc.once('exit', () => { clearTimeout(timer); resolve(); });
      });
    },
  };
}
