// 角色剩余额度查询与缓存降级：对齐 Discord（bothouse）各角色查额度方式，暂时查不到时沿用上次成功值，持续查不到再报错
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { getMeta, setMeta } from './db.mjs';

const HOME = os.homedir();

export const ROLE_QUOTA_STALE_MS = 60 * 1000;   // 来源：沿用 bothouse engine.go replyFooterUsageStaleAfter（60 秒）
export const ROLE_QUOTA_RETRY_MS = 30 * 1000;   // 来源：沿用 bothouse engine.go replyFooterUsageRetryAfter（30 秒）
export const ROLE_QUOTA_MAX_AGE_MS = 30 * 60 * 1000;   // 来源：沿用 bothouse engine.go replyFooterUsageMaxAge（30 分钟，超过且持续失败不再沿用）
export const ROLE_QUOTA_FAIL_AFTER = 3;   // 来源：沿用 service-health.mjs MUSE_FAIL_STREAK（连续 3 次查不到再转为报错）
export const ROLE_QUOTA_PROBE_TIMEOUT_MS = 20 * 1000;   // 来源：沿用 bothouse engine.go replyFooterUsageProbeTimeout（20 秒）
export const ROLE_QUOTA_FIRST_WAIT_MS = 500;   // 来源：沿用 bothouse engine.go replyFooterUsageFirstWait（冷启动首查最多等 500ms）
const ROLE_QUOTA_HTTP_TIMEOUT_MS = 10 * 1000;   // 来源：沿用 bothouse accountquota/client.go httpClient 10 秒超时
const ROLE_QUOTA_RPC_TIMEOUT_MS = 3 * 1000;   // 来源：沿用 bothouse engine.go replyFooterUsageTimeout 3 秒本机回环查询超时
const PERCENT_SCALE = 100;   // 来源：百分比刻度 0-100（沿用 bothouse antigravity/usage_cloud.go）
const CLAUDE_SESSION_SECONDS = 5 * 3600;   // 来源：沿用 bothouse claude_usage.go claudeUsageSessionWindowSeconds（5 小时）
const CLAUDE_WEEK_SECONDS = 7 * 24 * 3600;   // 来源：沿用 bothouse claude_usage.go claudeUsageWeekWindowSeconds（7 天）

const execOut = (cmd, args, opts = {}) => new Promise((ok) => {
  execFile(cmd, args, { timeout: ROLE_QUOTA_PROBE_TIMEOUT_MS, maxBuffer: 4 << 20, ...opts }, (err, stdout, stderr) => {
    ok({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || ''), error: err });
  });
});

// 带 stdin 的命令执行（curl -K - 传认证头，避免 token 出现在命令行参数里）
const execWithInput = (cmd, args, input, ms = ROLE_QUOTA_HTTP_TIMEOUT_MS) => new Promise((ok) => {
  const p = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '', stderr = '', done = false;
  const finish = (res) => { if (!done) { done = true; clearTimeout(t); ok(res); } };
  const t = setTimeout(() => { try { p.kill(); } catch {} finish({ ok: false, stdout, stderr: stderr || 'timeout' }); }, ms);
  p.stdout.on('data', (b) => { stdout += b; });
  p.stderr.on('data', (b) => { stderr += b; });
  p.on('error', (e) => finish({ ok: false, stdout, stderr: e.message }));
  p.on('close', (code) => finish({ ok: code === 0, stdout, stderr }));
  p.stdin.on('error', () => {});
  p.stdin.end(input);
});

const clampPct = (v) => Math.max(0, Math.min(PERCENT_SCALE, Math.round(v)));

// ---- 解析 ~/.cc-connect-maomao/config.toml 里的角色配置（只读结构字段，不保留密钥） ----
function stripTomlComment(line) {
  let quote = '';
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\' && quote === '"') { i++; continue; }
      if (ch === quote) quote = '';
    } else {
      if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '#') return line.slice(0, i);
    }
  }
  return line;
}

function parseTomlScalar(raw) {
  const v = raw.trim();
  if (v === 'true') return true;
  if (v === 'false') return false;
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    const inner = v.slice(1, -1);
    return v.startsWith('"') ? inner.replace(/\\"/g, '"').replace(/\\\\/g, '\\') : inner;
  }
  if (/^-?\d+$/.test(v)) return Number(v);
  return v;
}

export function parseBridgeRolesConfig(tomlText) {
  const roles = {};
  let proj = null, sec = '', curProv = null;
  for (const rawLine of String(tomlText || '').split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;
    if (line === '[[projects]]') {
      proj = { name: '', agentType: '', options: {}, providers: [] };
      sec = 'project';
      curProv = null;
      continue;
    }
    const hdr = line.match(/^(\[\[?[^\]]+\]\]?)$/);
    if (hdr) {
      const h = hdr[1];
      if (!h.startsWith('[projects') && !h.startsWith('[[projects')) { proj = null; sec = ''; curProv = null; continue; }
      if (!proj) continue;
      if (h === '[[projects.agent.providers]]') {
        curProv = { name: '', hasKey: false, hasBaseUrl: false };
        proj.providers.push(curProv);
        sec = 'provider';
      } else if (h === '[projects.agent]') {
        sec = 'agent';
      } else if (h === '[projects.agent.options]') {
        sec = 'options';
      } else {
        sec = h;
      }
      continue;
    }
    if (!proj) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const val = parseTomlScalar(line.slice(eq + 1));
    if (sec === 'project' && key === 'name') {
      proj.name = String(val);
      if (proj.name) roles[proj.name] = proj;
    } else if (sec === 'agent' && key === 'type') {
      proj.agentType = String(val);
    } else if (sec === 'options') {
      proj.options[key] = val;
    } else if (sec === 'provider' && curProv) {
      if (key === 'name') curProv.name = String(val);
      if (key === 'api_key' && String(val).trim()) curProv.hasKey = true;
      if (key === 'base_url' && String(val).trim()) curProv.hasBaseUrl = true;
    }
  }
  return roles;
}

// ---- 1. Antigravity（大豆包）：沿用 bridge/agent/antigravity/usage.go nativeQuota ----
export function parseAntigravityQuotaSummary(payload, model = '', now = Date.now()) {
  const groups = payload?.response?.groups || payload?.groups;
  if (!Array.isArray(groups)) return null;
  const cleanModel = String(model || '').trim().split('[')[0];
  let prefix = '';
  if (cleanModel.startsWith('gemini-')) prefix = 'gemini-';
  else if (cleanModel.startsWith('claude-') || cleanModel.startsWith('gpt-')) prefix = '3p-';
  else if (cleanModel === '') prefix = 'gemini-';
  else return null;

  if (cleanModel.startsWith('gemini-4-argon')) {
    for (const g of groups) {
      for (const b of g.buckets || []) {
        if (String(b.bucketId || '').startsWith('gemini-argon-')) prefix = 'gemini-argon-';
      }
    }
  }

  const windows = [];
  for (const g of groups) {
    for (const b of g.buckets || []) {
      const bid = String(b.bucketId || '');
      if (!bid.startsWith(prefix) || (prefix === 'gemini-' && bid.startsWith('gemini-argon-'))) continue;
      if (b.disabled || b.remainingFraction == null || !Number.isFinite(Number(b.remainingFraction))) continue;
      const frac = Number(b.remainingFraction);
      if (frac < 0 || frac > 1) continue;
      const wName = String(b.window || '');
      const label = wName === 'weekly' ? '周' : (wName || bid);
      const resetAtMs = b.resetTime ? Date.parse(b.resetTime) : 0;
      const resetIn = Number.isFinite(resetAtMs) && resetAtMs > 0 ? Math.max(0, Math.round((resetAtMs - now) / 1000)) : 0;
      windows.push({
        label,
        left: clampPct(frac * PERCENT_SCALE),
        resetIn,
        resetAt: Number.isFinite(resetAtMs) && resetAtMs > 0 ? new Date(resetAtMs).toISOString() : '',
      });
    }
  }
  if (!windows.length) return null;
  // 5h 排在 周 前面，和 Discord 页脚顺序一致
  windows.sort((a, b) => (a.label === '5h' ? -1 : b.label === '5h' ? 1 : 0));
  return windows;
}

export function parseAgyProcessList(psOutput, targetModel = '') {
  const procs = [];
  const cleanModel = String(targetModel || '').trim().split('[')[0];
  for (const line of String(psOutput || '').split(/\r?\n/)) {
    const m = line.match(/^\s*(\d+)\s+(.*)$/);
    if (!m) continue;
    const pid = m[1], cmd = m[2];
    if (!cmd.includes('--csrf_token=') || !/(?:^|\/|\s)agy(?:\s|$)/.test(cmd)) continue;
    const tok = (cmd.match(/--csrf_token=([^\s]+)/) || [])[1];
    if (!tok) continue;
    const mod = ((cmd.match(/--model\s+(\S+)/) || [])[1] || '').split('[')[0];
    procs.push({ pid, token: tok, model: mod, exact: !!cleanModel && mod === cleanModel });
  }
  procs.sort((a, b) => Number(b.exact) - Number(a.exact));
  return procs;
}

export function parseLsofLoopbackPorts(lsofOutput) {
  const ports = [];
  for (const line of String(lsofOutput || '').split(/\r?\n/)) {
    const m = line.match(/^n(?:127\.0\.0\.1|\[::1\]):(\d+)$/);
    if (m) {
      const port = Number(m[1]);
      if (port > 0 && port <= 65535 && !ports.includes(port)) ports.push(port);
    }
  }
  return ports;
}

async function fetchAntigravityQuota(roleCfg, model, now = Date.now()) {
  const ps = await execOut('ps', ['-eo', 'pid,command'], { timeout: ROLE_QUOTA_RPC_TIMEOUT_MS });
  if (!ps.ok) throw new Error('无法读取进程列表');
  const procs = parseAgyProcessList(ps.stdout, model || roleCfg?.options?.model || '');
  if (!procs.length) throw new Error('没有运行中的 agy 进程');
  let lastErr = 'agy 本地接口无响应';
  for (const proc of procs) {
    const lsof = await execOut('lsof', ['-nP', '-a', '-p', proc.pid, '-iTCP', '-sTCP:LISTEN', '-Fn'], { timeout: ROLE_QUOTA_RPC_TIMEOUT_MS });
    if (!lsof.ok) continue;
    for (const port of parseLsofLoopbackPorts(lsof.stdout)) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-codeium-csrf-token': proc.token },
          body: '{}',
          signal: AbortSignal.timeout(ROLE_QUOTA_RPC_TIMEOUT_MS),
        });
        if (!res.ok) { lastErr = `agy 返回 HTTP ${res.status}`; continue; }
        const data = await res.json();
        const windows = parseAntigravityQuotaSummary(data, model || roleCfg?.options?.model || '', now);
        if (windows?.length) return { supported: true, windows };
        lastErr = 'agy 返回里没有可用额度窗口';
      } catch (e) {
        lastErr = e.message;
      }
    }
  }
  throw new Error(lastErr);
}

// ---- 2. Claude Code（C酱）：沿用 bridge/agent/claudecode/claude_usage.go PTY /usage ----
const CLAUDE_PTY_PY = String.raw`
import fcntl, os, pty, re, select, struct, subprocess, sys, termios, time

class VTGrid:
    def __init__(self):
        self.lines = [[]]
        self.r = 0
        self.c = 0
        self.buf = ""
    def ensure(self, r, c=None):
        while len(self.lines) <= min(r, 500):
            self.lines.append([])
        if c is not None and r < len(self.lines):
            while len(self.lines[r]) <= min(c, 500):
                self.lines[r].append(" ")
    def write(self, data):
        self.buf += data.decode("utf-8", "replace")
        i, s, n = 0, self.buf, len(self.buf)
        while i < n:
            ch = s[i]
            if ch == "\x1b":
                if i + 1 >= n: break
                nx = s[i + 1]
                if nx == "[":
                    m = re.match(r"\x1b\[([0-9;?<>]*?)([A-Za-z@\x60])", s[i:])
                    if not m:
                        if n - i > 32: i += 1; continue
                        break
                    self._csi(m.group(1), m.group(2))
                    i += len(m.group(0))
                    continue
                elif nx == "]":
                    end = s.find("\x07", i + 2)
                    st = s.find("\x1b\\", i + 2)
                    if end == -1 and st == -1:
                        if n - i > 256: i += 1; continue
                        break
                    i = (end + 1) if (end != -1 and (st == -1 or end < st)) else (st + 2)
                    continue
                else:
                    i += 2; continue
            elif ch == "\r": self.c = 0
            elif ch == "\n": self.r += 1; self.ensure(self.r)
            elif ch == "\b": self.c = max(0, self.c - 1)
            elif ch == "\t":
                for _ in range(4 - (self.c % 4)): self._put(" ")
            elif ord(ch) >= 32: self._put(ch)
            i += 1
        self.buf = s[i:]
    def _put(self, ch):
        self.ensure(self.r, self.c)
        if self.r < len(self.lines) and self.c < len(self.lines[self.r]):
            self.lines[self.r][self.c] = ch
        self.c += 1
    def _csi(self, params, final):
        if params.startswith((">", "<")):
            return
        p = params.lstrip("?")
        def pint(d=1):
            try:
                v = int(p.split(";")[0]) if p else d
                return v if v > 0 else d
            except: return d
        if final == "A": self.r = max(0, self.r - pint(1))
        elif final == "B": self.r += pint(1); self.ensure(self.r)
        elif final == "C": self.c += pint(1)
        elif final == "D": self.c = max(0, self.c - pint(1))
        elif final == "G": self.c = max(0, pint(1) - 1)
        elif final == "d": self.r = max(0, pint(1) - 1); self.ensure(self.r)
        elif final in ("H", "f"):
            parts = p.split(";") if p else []
            rr = int(parts[0]) - 1 if parts and parts[0] else 0
            cc = int(parts[1]) - 1 if len(parts) > 1 and parts[1] else 0
            self.r, self.c = max(0, rr), max(0, cc); self.ensure(self.r)
        elif final == "J" and p in ("", "2"):
            self.lines = [[]]; self.r = self.c = 0
        elif final == "K":
            self.ensure(self.r)
            if p in ("", "0"): self.lines[self.r] = self.lines[self.r][:self.c]
            elif p == "2": self.lines[self.r] = []; self.c = 0
    def text(self):
        return "\n".join("".join(row).rstrip() for row in self.lines)

cmd, probe_dir = sys.argv[1], sys.argv[2]
os.makedirs(probe_dir, exist_ok=True)
env = {k: v for k, v in os.environ.items() if k != "CLAUDECODE"}
env["DISABLE_TELEMETRY"] = "true"
env["DISABLE_COST_WARNINGS"] = "true"
env["TERM"] = "xterm-256color"
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 120, 0, 0))
proc = subprocess.Popen(
    [cmd, "--tools", "", "--permission-mode", "plan", "--no-chrome"],
    cwd=probe_dir, env=env, stdin=slave, stdout=slave, stderr=slave, close_fds=True, start_new_session=True
)
os.close(slave)
vt = VTGrid()
sent_wake = sent_usage = sent_retry = False
trust_seen_at = trust_down_at = trust_confirm_at = usage_at = 0.0
trust_downs = 0
t0 = time.time()
try:
    while time.time() - t0 < 16:
        r, _, _ = select.select([master], [], [], 0.15)
        if r:
            try:
                chunk = os.read(master, 4096)
                if not chunk: break
                vt.write(chunk)
            except OSError: break
        txt = vt.text()
        low = txt.lower()
        if "choose the text style" in low or "select login method" in low or "not logged in" in low:
            time.sleep(0.45)
            while select.select([master], [], [], 0.05)[0]:
                vt.write(os.read(master, 4096))
            break
        if "rate limited" in low:
            time.sleep(0.45)
            while select.select([master], [], [], 0.05)[0]:
                vt.write(os.read(master, 4096))
            break
        if ("trust this folder" in low or "quick safety check" in low) and "yes, i trust this folder" in low and "enter to confirm" in low:
            now_t = time.time()
            if trust_seen_at == 0.0:
                trust_seen_at = now_t
            yes_selected = bool(re.search(r"^[>❯]\s*Yes,\s*I\s+trust\s+this\s+folder", txt, re.M | re.I))
            if yes_selected and trust_confirm_at == 0.0 and now_t - trust_seen_at >= 0.3:
                trust_confirm_at = now_t
                os.write(master, b"\r")
            elif not yes_selected and trust_downs < 2 and now_t - trust_seen_at >= 0.3 and now_t - trust_down_at >= 0.35:
                trust_down_at = now_t
                trust_downs += 1
                os.write(master, b"\x1b[B")
            continue
        if not sent_wake and re.search(r"^[>❯]\s*$", txt, re.M):
            sent_wake = True
            os.write(master, b"\r")
        elif sent_wake and not sent_usage and time.time() - t0 > 1.2:
            sent_usage = True
            usage_at = time.time()
            os.write(master, b"/usage\r")
        elif sent_usage and not sent_retry and time.time() - usage_at > 1.5 and "Current session" not in txt:
            sent_retry = True
            os.write(master, b"/usage\r")
        if "Current session" in txt and "Current week" in txt and len(re.findall(r"\d+\s*%\s*used", txt, re.I)) >= 2:
            time.sleep(0.45)
            while select.select([master], [], [], 0.05)[0]:
                vt.write(os.read(master, 4096))
            break
        if proc.poll() is not None:
            break
finally:
    try: os.close(master)
    except OSError: pass
    proc.terminate()
    try: proc.wait(timeout=2)
    except Exception: proc.kill()
print(vt.text())
`;

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

function tzParts(ms, timeZone) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: 'numeric', day: 'numeric',
    hour: 'numeric', minute: 'numeric', second: 'numeric', hourCycle: 'h23',
  });
  const out = {};
  for (const p of fmt.formatToParts(ms)) if (p.type !== 'literal') out[p.type] = Number(p.value);
  return out;
}

function zonedToUtcMs(year, month, day, hour, minute, timeZone) {
  const target = Date.UTC(year, month - 1, day, hour, minute, 0);
  let at = target;
  for (let i = 0; i < 3; i++) {
    const p = tzParts(at, timeZone);
    at += target - Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  }
  return at;
}

export function parseClaudeResetTime(raw, now = Date.now()) {
  if (!raw) return 0;
  let label = String(raw).trim(), timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const tzMatch = label.match(/^(.*?)\s*\(([^()]+)\)\s*$/);
  if (tzMatch) { label = tzMatch[1].trim(); timeZone = tzMatch[2].trim(); }
  try { tzParts(now, timeZone); } catch { return 0; }

  const cur = tzParts(now, timeZone);
  const parseHourMin = (hStr, mStr, ap) => {
    let h = Number(hStr), m = Number(mStr || 0);
    if (ap) { const p = ap.toLowerCase(); h = (h % 12) + (p === 'pm' ? 12 : 0); }
    return (h >= 0 && h <= 23 && m >= 0 && m <= 59) ? [h, m] : null;
  };

  let m = label.match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/i);
  if (m) {
    const hm = parseHourMin(m[1], m[2], m[3]);
    if (!hm) return 0;
    let at = zonedToUtcMs(cur.year, cur.month, cur.day, hm[0], hm[1], timeZone);
    if (at <= now) at = zonedToUtcMs(cur.year, cur.month, cur.day + 1, hm[0], hm[1], timeZone);
    return at;
  }

  m = label.match(/^([A-Za-z]{3})\s+(\d{1,2})(?:,|\s+at)?\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/i);
  if (m) {
    const mon = MONTHS[m[1].toLowerCase()];
    const day = Number(m[2]);
    const hm = parseHourMin(m[3], m[4], m[5]);
    if (!mon || !day || !hm) return 0;
    let at = zonedToUtcMs(cur.year, mon, day, hm[0], hm[1], timeZone);
    if (at <= now) at = zonedToUtcMs(cur.year + 1, mon, day, hm[0], hm[1], timeZone);
    return at;
  }
  return 0;
}

function extractClaudeBlock(lines, header) {
  const hLow = header.toLowerCase();
  const start = lines.findIndex((l) => l.trim().toLowerCase().startsWith(hLow));
  if (start < 0) return null;
  let used = null, resetRaw = '';
  for (let i = start + 1; i < lines.length; i++) {
    const s = lines[i].trim();
    if (!s) continue;
    const low = s.toLowerCase();
    if (low.startsWith('current ') || low.startsWith('extra usage')) break;
    if (used == null) {
      const um = s.match(/\b(\d{1,3})\s*%\s*used\b/i);
      if (um) { used = Number(um[1]); continue; }
    }
    if (!resetRaw) {
      const rm = s.match(/^resets\s+(.+?)\s*$/i);
      if (rm) resetRaw = rm[1].trim();
    }
  }
  return used == null ? null : { used, resetRaw };
}

export function parseClaudeUsageText(screenText, now = Date.now()) {
  const text = String(screenText || '').trim();
  if (!text) return null;
  const low = text.toLowerCase();
  if (low.includes('choose the text style')) {
    throw new Error('Claude Code 未完成初始化引导（需先选择样式或登录）');
  }
  if (low.includes("didn't start because this folder isn't trusted")) {
    throw new Error('Claude Code 探测目录未获信任');
  }
  if (low.includes('auth login') || low.includes('not logged in') || low.includes('sign in') || low.includes('select login method')) {
    throw new Error('Claude Code 未登录');
  }
  const rlMatch = text.match(/usage page is rate limited(?:\s+until\s+([^.\n]+))?/i);
  if (rlMatch) {
    const untilRaw = (rlMatch[1] || '').trim();
    const err = new Error(untilRaw ? `Claude /usage 被限流（预计 ${untilRaw} 恢复）` : 'Claude /usage 被限流');
    const resetAtMs = untilRaw ? parseClaudeResetTime(untilRaw, now) : 0;
    if (resetAtMs > now) err.retryAt = Math.min(resetAtMs, now + ROLE_QUOTA_MAX_AGE_MS);
    throw err;
  }
  if (low.includes('/usage') && (low.includes('not available') || low.includes('not supported'))) {
    throw new Error('当前账号不支持 /usage');
  }
  const lines = text.split(/\r?\n/);
  const sess = extractClaudeBlock(lines, 'Current session');
  const week = extractClaudeBlock(lines, 'Current week (all models)') || extractClaudeBlock(lines, 'Current week');
  if (!sess || !week) return null;

  const toWin = (label, blk) => {
    const resetAtMs = parseClaudeResetTime(blk.resetRaw, now);
    return {
      label,
      left: clampPct(PERCENT_SCALE - blk.used),
      resetIn: resetAtMs > now ? Math.round((resetAtMs - now) / 1000) : 0,
      resetAt: resetAtMs > 0 ? new Date(resetAtMs).toISOString() : '',
    };
  };
  return [toWin('5h', sess), toWin('周', week)];
}

async function fetchClaudeQuota(roleCfg, bridgeData, now = Date.now()) {
  const provName = roleCfg?.options?.provider || '';
  if (provName && Array.isArray(roleCfg?.providers)) {
    const p = roleCfg.providers.find(x => x.name === provName);
    if (p && (p.hasKey || p.hasBaseUrl)) return { supported: false };
  }
  const cmd = roleCfg?.options?.cmd || 'claude';
  const probeDir = path.join(bridgeData || path.join(HOME, '.cc-connect-maomao', 'data'), 'claude-usage-probe');
  const res = await execOut('python3', ['-c', CLAUDE_PTY_PY, cmd, probeDir], { timeout: ROLE_QUOTA_PROBE_TIMEOUT_MS });
  if (!res.ok && !res.stdout.trim()) throw new Error('claude /usage 执行失败');
  const windows = parseClaudeUsageText(res.stdout, now);
  if (!windows) throw new Error('claude /usage 未读到完整额度');
  return { supported: true, windows };
}

// ---- 3. Cursor（Cursor）：沿用 bridge/internal/accountquota/cursor.go ----
export function parseCursorUsage(data, model = '', now = Date.now()) {
  const p = data?.planUsage;
  if (!p) return null;
  let cleanModel = String(model || '').trim().split('[')[0];
  if (cleanModel === 'auto') cleanModel = 'default';

  let used = null, label = '套餐';
  if (p.autoPercentUsed != null || p.apiPercentUsed != null) {
    if (!cleanModel || !Array.isArray(data.autoBucketModels)) return null;
    if (data.autoBucketModels.includes(cleanModel)) {
      used = p.autoPercentUsed;
      label = 'Auto';
    } else {
      used = p.apiPercentUsed;
      label = 'API';
    }
  } else if (p.totalPercentUsed != null) {
    used = p.totalPercentUsed;
  } else if (Number(p.limit) > 0 && p.remaining != null) {
    used = PERCENT_SCALE * (1 - Number(p.remaining) / Number(p.limit));
  }
  if (used == null || !Number.isFinite(Number(used)) || Number(used) < 0) return null;

  const endMs = Number(data.billingCycleEnd) || 0;
  const resetIn = endMs > now ? Math.round((endMs - now) / 1000) : 0;
  return [{
    label,
    left: clampPct(PERCENT_SCALE - Number(used)),
    resetIn,
    resetAt: endMs > 0 ? new Date(endMs).toISOString() : '',
  }];
}

async function readMacHttpsProxy() {
  const envProxy = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || '';
  if (envProxy) return envProxy;
  const sc = await execOut('/usr/sbin/scutil', ['--proxy'], { timeout: ROLE_QUOTA_RPC_TIMEOUT_MS });
  if (!sc.ok) return '';
  const map = {};
  for (const line of sc.stdout.split(/\r?\n/)) {
    const m = line.trim().match(/^(\S+)\s*:\s*(.+)$/);
    if (m) map[m[1]] = m[2].trim();
  }
  if (map.HTTPSEnable !== '1' || !map.HTTPSProxy || !map.HTTPSPort) return '';
  return `http://${map.HTTPSProxy}:${map.HTTPSPort}`;
}

async function readCursorToken() {
  const kc = await execOut('/usr/bin/security', ['find-generic-password', '-s', 'cursor-access-token', '-a', 'cursor-user', '-w'], { timeout: ROLE_QUOTA_RPC_TIMEOUT_MS });
  if (kc.ok && kc.stdout.trim()) {
    let raw = kc.stdout.trim();
    if (raw.startsWith('go-keyring-base64:')) {
      raw = Buffer.from(raw.slice('go-keyring-base64:'.length), 'base64').toString('utf8');
    }
    if (raw.trim()) return raw.trim();
  }
  try {
    const auth = JSON.parse(fs.readFileSync(path.join(HOME, '.cursor', 'auth.json'), 'utf8'));
    if (auth.apiKey) return null;
    if (auth.accessToken && String(auth.accessToken).trim()) return String(auth.accessToken).trim();
  } catch {}
  return '';
}

async function fetchCursorQuota(roleCfg, model, now = Date.now()) {
  if (roleCfg?.options?.auth_method !== 'cursor_login') return { supported: false };
  const token = await readCursorToken();
  if (token === null) return { supported: false };
  if (!token) throw new Error('找不到 Cursor 登录凭证');
  const proxy = await readMacHttpsProxy();
  const cfg = [
    `url = "https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage"`,
    `request = "POST"`,
    `data = "{}"`,
    `max-time = ${Math.round(ROLE_QUOTA_HTTP_TIMEOUT_MS / 1000)}`,
    `header = "Authorization: Bearer ${token.replace(/"/g, '')}"`,
    `header = "Content-Type: application/json"`,
    `header = "Connect-Protocol-Version: 1"`,
    `header = "User-Agent: bothouse-quota"`,
    proxy ? `proxy = "${proxy.replace(/"/g, '')}"` : '',
  ].filter(Boolean).join('\n');
  const res = await execWithInput('curl', ['-sS', '-f', '-K', '-'], cfg, ROLE_QUOTA_HTTP_TIMEOUT_MS + 2000);
  if (!res.ok) throw new Error('Cursor 额度接口请求失败');
  let data;
  try { data = JSON.parse(res.stdout); } catch { throw new Error('Cursor 额度返回解析失败'); }
  const windows = parseCursorUsage(data, model || roleCfg?.options?.model || '', now);
  if (!windows?.length) throw new Error('Cursor 额度返回里没有匹配模型窗口');
  return { supported: true, windows };
}

// ---- 4. Codex（G哥）：沿用 bridge/agent/codex/usage.go（仅当存在 ChatGPT OAuth auth.json 时查） ----
export function parseCodexUsage(payload, now = Date.now()) {
  const rl = payload?.rate_limit;
  if (!rl) return null;
  const windows = [];
  for (const [w, fallbackLabel] of [[rl.primary_window, '5h'], [rl.secondary_window, '周']]) {
    if (!w || w.used_percent == null) continue;
    const secs = Number(w.limit_window_seconds) || 0;
    const label = secs >= 6 * 86400 ? '周' : secs >= 3600 ? `${Math.round(secs / 3600)}h` : fallbackLabel;
    const resetAtMs = Number(w.reset_at) > 0 ? Number(w.reset_at) * 1000 : (Number(w.reset_after_seconds) > 0 ? now + Number(w.reset_after_seconds) * 1000 : 0);
    windows.push({
      label,
      left: clampPct(PERCENT_SCALE - Number(w.used_percent)),
      resetIn: resetAtMs > now ? Math.round((resetAtMs - now) / 1000) : Math.max(0, Number(w.reset_after_seconds) || 0),
      resetAt: resetAtMs > 0 ? new Date(resetAtMs).toISOString() : '',
    });
  }
  return windows.length ? windows : null;
}

async function fetchCodexQuota(roleCfg, now = Date.now()) {
  const codexHome = roleCfg?.options?.codex_home || process.env.CODEX_HOME || path.join(HOME, '.codex');
  let auth;
  try { auth = JSON.parse(fs.readFileSync(path.join(codexHome, 'auth.json'), 'utf8')); } catch { return { supported: false }; }
  const accessToken = String(auth?.tokens?.access_token || '').trim();
  const accountId = String(auth?.tokens?.account_id || '').trim();
  if (!accessToken || !accountId) return { supported: false };

  const proxy = await readMacHttpsProxy();
  const cfg = [
    `url = "https://chatgpt.com/backend-api/wham/usage"`,
    `max-time = ${Math.round(ROLE_QUOTA_HTTP_TIMEOUT_MS / 1000)}`,
    `header = "Authorization: Bearer ${accessToken.replace(/"/g, '')}"`,
    `header = "ChatGPT-Account-Id: ${accountId.replace(/"/g, '')}"`,
    `header = "User-Agent: codex-cli"`,
    proxy ? `proxy = "${proxy.replace(/"/g, '')}"` : '',
  ].filter(Boolean).join('\n');
  const res = await execWithInput('curl', ['-sS', '-f', '-K', '-'], cfg, ROLE_QUOTA_HTTP_TIMEOUT_MS + 2000);
  if (!res.ok) throw new Error('Codex 额度接口请求失败');
  let data;
  try { data = JSON.parse(res.stdout); } catch { throw new Error('Codex 额度返回解析失败'); }
  const windows = parseCodexUsage(data, now);
  if (!windows?.length) throw new Error('Codex 额度返回里没有可用窗口');
  return { supported: true, windows };
}

// ---- 缓存与状态机（暂时查不到沿用上次值，持续一直有问题再报错） ----
const MEM = new Map();
const INFLIGHT = new Map();

function loadEntry(name, store) {
  if (MEM.has(name)) return MEM.get(name);
  let saved = null;
  try { const raw = store.get(`roleQuota:${name}`); if (raw) saved = JSON.parse(raw); } catch {}
  const ent = {
    windows: Array.isArray(saved?.windows) ? saved.windows : [],
    okAt: Number(saved?.okAt) || 0,
    attemptAt: Number(saved?.attemptAt) || 0,
    retryAt: Number(saved?.retryAt) || 0,
    failStreak: Number(saved?.failStreak) || 0,
    lastError: String(saved?.lastError || ''),
    supported: saved?.supported !== false,
  };
  MEM.set(name, ent);
  return ent;
}

function saveEntry(name, ent, store) {
  MEM.set(name, ent);
  try {
    store.set(`roleQuota:${name}`, JSON.stringify({
      windows: ent.windows, okAt: ent.okAt, attemptAt: ent.attemptAt, retryAt: ent.retryAt || 0,
      failStreak: ent.failStreak, lastError: ent.lastError, supported: ent.supported,
    }));
  } catch {}
}

export function resetRoleQuotaCacheForTest() {
  MEM.clear();
  INFLIGHT.clear();
}

function projectWindows(windows, now) {
  return (windows || []).map(w => {
    const resetAtMs = w.resetAt ? Date.parse(w.resetAt) : 0;
    const resetIn = Number.isFinite(resetAtMs) && resetAtMs > 0
      ? Math.max(0, Math.round((resetAtMs - now) / 1000))
      : Math.max(0, Number(w.resetIn) || 0);
    return { label: w.label, left: w.left, resetIn, resetAt: w.resetAt || '' };
  });
}

export function summarizeRoleQuotaState(ent, inflight, now = Date.now()) {
  if (ent.supported === false) {
    return { windows: [], quotaStatus: 'unsupported', quotaCachedAt: '', quotaStale: false, quotaError: '', quotaFailStreak: 0 };
  }
  const hasCache = ent.okAt > 0 && ent.windows.length > 0;
  const expired = hasCache && (now - ent.okAt >= ROLE_QUOTA_MAX_AGE_MS);
  const persistentErr = ent.failStreak >= ROLE_QUOTA_FAIL_AFTER || (ent.failStreak > 0 && expired);

  if (ent.failStreak === 0 && hasCache) {
    return {
      windows: projectWindows(ent.windows, now),
      quotaStatus: 'ok',
      quotaCachedAt: new Date(ent.okAt).toISOString(),
      quotaStale: false,
      quotaError: '',
      quotaFailStreak: 0,
    };
  }
  if (hasCache && !persistentErr) {
    return {
      windows: projectWindows(ent.windows, now),
      quotaStatus: 'cached',
      quotaCachedAt: new Date(ent.okAt).toISOString(),
      quotaStale: true,
      quotaError: '',
      quotaFailStreak: ent.failStreak,
    };
  }
  if (persistentErr) {
    return {
      windows: [],
      quotaStatus: 'error',
      quotaCachedAt: ent.okAt ? new Date(ent.okAt).toISOString() : '',
      quotaStale: false,
      quotaError: ent.lastError || '持续查不到剩余额度',
      quotaFailStreak: ent.failStreak,
    };
  }
  return {
    windows: [],
    quotaStatus: ent.failStreak > 0 ? 'retrying' : (inflight ? 'pending' : 'pending'),
    quotaCachedAt: '',
    quotaStale: false,
    quotaError: '',
    quotaFailStreak: ent.failStreak,
  };
}

async function defaultProbeRole(role, roleCfg, { bridgeData, now }) {
  const type = role.agent_type || roleCfg?.agentType || '';
  const model = role.conversation_model || role.model || '';
  if (type === 'antigravity') return fetchAntigravityQuota(roleCfg, model, now);
  if (type === 'claudecode') return fetchClaudeQuota(roleCfg, bridgeData, now);
  if (type === 'acp') return fetchCursorQuota(roleCfg, model, now);
  if (type === 'codex') return fetchCodexQuota(roleCfg, now);
  return { supported: false };
}

const defaultStore = { get: getMeta, set: setMeta };

export function readCachedRoleQuota(role, { now = Date.now(), store = defaultStore } = {}) {
  const ent = loadEntry(role.name, store);
  return summarizeRoleQuotaState(ent, INFLIGHT.has(role.name), now);
}

export async function resolveRoleQuotas(roleList, {
  bridgeConfig = '',
  bridgeData = '',
  now = Date.now(),
  probeRole = defaultProbeRole,
  store = defaultStore,
  waitAll = false,
  firstWaitMs = ROLE_QUOTA_FIRST_WAIT_MS,
} = {}) {
  let cfgRoles = {};
  if (bridgeConfig) {
    try { cfgRoles = parseBridgeRolesConfig(fs.readFileSync(bridgeConfig, 'utf8')); } catch {}
  }
  const hasExplicitNow = typeof arguments[1]?.now === 'number';
  const getNow = hasExplicitNow ? () => now : () => Date.now();

  const coldWaits = [];
  const allWaits = [];

  for (const r of roleList) {
    const bridgeWindows = (r.quota?.windows || []).map(w => ({
      label: w.label || w.name,
      left: w.remaining_percent ?? (PERCENT_SCALE - w.used_percent),
      resetIn: w.reset_after_seconds || 0,
      resetAt: w.reset_after_seconds ? new Date(now + w.reset_after_seconds * 1000).toISOString() : '',
    }));
    const ent = loadEntry(r.name, store);
    if (bridgeWindows.length) {
      ent.supported = true;
      ent.windows = bridgeWindows;
      ent.okAt = now;
      ent.attemptAt = now;
      ent.failStreak = 0;
      ent.lastError = '';
      saveEntry(r.name, ent, store);
      continue;
    }

    const roleCfg = cfgRoles[r.name] || null;
    const type = r.agent_type || roleCfg?.agentType || '';
    const maybeSupported = type === 'antigravity' || type === 'claudecode' || type === 'codex'
      || (type === 'acp' && (!roleCfg || roleCfg?.options?.auth_method === 'cursor_login'));
    if (!maybeSupported) {
      ent.supported = false;
      saveEntry(r.name, ent, store);
      continue;
    }

    const retryDue = (ent.attemptAt === 0 || (now - ent.attemptAt >= ROLE_QUOTA_RETRY_MS)) && (!ent.retryAt || now >= ent.retryAt);
    const stale = ent.okAt === 0 || (now - ent.okAt >= ROLE_QUOTA_STALE_MS);
    const isCold = ent.okAt === 0 && ent.attemptAt === 0;

    if (!INFLIGHT.has(r.name) && retryDue && stale) {
      const p = Promise.resolve().then(() => probeRole(r, roleCfg, { bridgeData, now }))
        .then((res) => {
          const cur = loadEntry(r.name, store);
          const doneAt = getNow();
          cur.attemptAt = doneAt;
          cur.retryAt = 0;
          if (res && res.supported === false) {
            cur.supported = false;
            cur.failStreak = 0;
            cur.lastError = '';
          } else if (res?.windows?.length) {
            cur.supported = true;
            cur.windows = res.windows;
            cur.okAt = doneAt;
            cur.failStreak = 0;
            cur.lastError = '';
          } else {
            cur.supported = true;
            cur.failStreak += 1;
            cur.lastError = '未返回可用额度窗口';
          }
          saveEntry(r.name, cur, store);
        })
        .catch((err) => {
          const cur = loadEntry(r.name, store);
          const errAt = getNow();
          cur.attemptAt = errAt;
          cur.retryAt = Number(err?.retryAt) > errAt ? Number(err.retryAt) : 0;
          cur.supported = true;
          cur.failStreak += 1;
          cur.lastError = String(err?.message || err || '查询失败').slice(0, 120);
          saveEntry(r.name, cur, store);
        })
        .finally(() => { INFLIGHT.delete(r.name); });
      INFLIGHT.set(r.name, p);
      if (isCold) coldWaits.push(p);
      allWaits.push(p);
    } else if (INFLIGHT.has(r.name)) {
      allWaits.push(INFLIGHT.get(r.name));
    }
  }

  if (waitAll && allWaits.length) {
    await Promise.allSettled(allWaits);
  } else if (coldWaits.length && firstWaitMs > 0) {
    await Promise.race([
      Promise.allSettled(coldWaits),
      new Promise((resolve) => setTimeout(resolve, firstWaitMs)),
    ]);
  }

  const out = {};
  for (const r of roleList) {
    out[r.name] = summarizeRoleQuotaState(loadEntry(r.name, store), INFLIGHT.has(r.name), now);
  }
  return out;
}
