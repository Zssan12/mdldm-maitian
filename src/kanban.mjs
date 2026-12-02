// z家「看板」（/kanban）：直接读桥的任务板（board.jsonl / board-done.jsonl），写操作一律走桥自带的 board / ws-handoff 命令
// （文件有锁和原子替换，不在这里直接改 jsonl）。四栏：待办＝backlog、在做、暂停、完成＝今天做完的。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const HOME = os.homedir();
const STUCK_MS = 10 * 60_000;          // 来源：用户同意的方案「超过 10 分钟没动标红」
const DONE_TAIL_BYTES = 1024 * 1024;   // 来源：实测 board-done.jsonl 2.2MB/1763 条，今天做完的都在末尾 1MB 内
const DONE_SHOW = 30;                  // 来源：实测一天收口约 20～30 件，完成栏只列今天的
const CMD_TIMEOUT_MS = 90_000;         // 来源：沿用 ws-up/ws-handoff 外面套的 timeout（lead-runtime-tools 技能写 120 秒）
const PRIORITIES = ['高', '中', '低'];
const EVENTS_TAIL_BYTES = 512 * 1024;  // 来源：实测 board-events.jsonl 近 5 天每天 280～640 条、最多 115KB，末尾 512KB 盖得住今天
const EVENTS_SHOW = 60;                // 来源：实测一天 280～640 条事件，时间线只列最近 60 条（框内滚动）
const EVENT_KINDS = { created: '新建', assigned: '派出', returned: '交回', done: '放行', rejected: '打回', paused: '暂停' };   // 来源：board-events.jsonl 里实测出现的 kind

export function kanbanConfig(config = {}, boardFile) {
  const k = (config.gateway || {}).kanban || {};
  const lead = k.leadDir || path.join(HOME, '.cc-connect-maomao', 'data', 'collaboration', 'runtime', 'lead');
  return {
    boardDir: process.env.MAITIAN_KANBAN_BOARD_DIR || k.boardDir || path.dirname(boardFile),
    boardBin: process.env.MAITIAN_KANBAN_BOARD_BIN || k.boardBin || path.join(lead, 'board'),
    handoffBin: process.env.MAITIAN_KANBAN_HANDOFF_BIN || k.handoffBin || path.join(lead, 'ws-handoff'),
    teamFile: k.teamFile || path.join(HOME, '.cc-connect-maomao', 'data', 'gate-team.json'),
    chat: k.chat || 'discord:1573941731982844045',   // 来源：用户的主聊天频道（交接 #1790 原话出处），新建待办归到这里
    notesDir: process.env.MAITIAN_KANBAN_NOTES_DIR || k.notesDir || path.join(HOME, 'agents-demo', 'notes'),   // 来源：沿用 ws-handoff 交接文件放角色目录 notes/
  };
}

function readLines(file, tailBytes = 0) {
  let text = '';
  try {
    if (tailBytes) {
      const fd = fs.openSync(file, 'r');
      try {
        const size = fs.fstatSync(fd).size, start = Math.max(0, size - tailBytes);
        const buf = Buffer.alloc(size - start);
        fs.readSync(fd, buf, 0, buf.length, start);
        text = buf.toString('utf8');
        if (start > 0) text = text.slice(text.indexOf('\n') + 1);
      } finally { fs.closeSync(fd); }
    } else text = fs.readFileSync(file, 'utf8');
  } catch { return null; }
  const out = [];
  for (const l of text.split('\n')) {
    if (!l.startsWith('{')) continue;
    try { out.push(JSON.parse(l)); } catch {}
  }
  return out;
}

/** 团队成员（指给谁的下拉）：团队文件里的主角色和队友，返回 [{project, name}]。 */
export function members(teamFile) {
  let t = {};
  try { t = JSON.parse(fs.readFileSync(teamFile, 'utf8')); } catch {}
  const out = Object.entries(t.subs || {}).map(([project, m]) => ({ project, name: m.name || project }));
  return out;
}

/** 「工作区26大豆包」「大豆包」「gjiang」→ 项目名；认不出返回 ''。 */
export function projectOf(who, list) {
  const s = String(who || '').replace(/^工作区\d+/, '').trim();
  if (!s) return '';
  const hit = list.find(m => m.project === s || m.name === s);
  return hit ? hit.project : '';
}

const ownerName = (who) => String(who || '').replace(/^工作区\d+/, '').trim();
const priorityOf = (what) => (String(what || '').match(/^【优先级:(高|中|低)】/) || [])[1] || '';
const stripPri = (what) => String(what || '').replace(/^【优先级:(高|中|低)】/, '');
const todayKey = (now) => { const d = new Date(now); return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
// board 的 at/done_at 是「MM-DD HH:MM」本地时间，没有年份：按今年算，算出来在将来就是去年
function parseAt(s, now) {
  const m = String(s || '').match(/^(\d{2})-(\d{2}) (\d{2}):(\d{2})/);
  if (!m) return 0;
  const y = new Date(now).getFullYear();
  let t = new Date(y, +m[1] - 1, +m[2], +m[3], +m[4]).getTime();
  if (t > now + 86400_000) t = new Date(y - 1, +m[1] - 1, +m[2], +m[3], +m[4]).getTime();
  return t;
}
const dayStart = (now) => { const d = new Date(now); d.setHours(0, 0, 0, 0); return d.getTime(); };
const isoMs = (s) => { const t = Date.parse(s || ''); return Number.isFinite(t) ? t : 0; };

function card(it, now) {
  const started = isoMs(it.bound) || parseAt(it.at, now);
  const lastMove = it.progress_at ? it.progress_at * 1000 : started;
  return {
    id: it.id,
    what: stripPri(it.what),
    short: it.short || stripPri(it.what).slice(0, 20),
    priority: priorityOf(it.what),
    who: ownerName(it.who),
    status: String(it.status || ''),
    startedAt: started || null,
    lastMoveAt: lastMove || null,
    pauseWhy: it.pause_why || it.backlog_why || '',
    waitKind: it.wait_kind || '',
    waitUntil: it.wait_until || '',
    href: it.post || '',
    canStart: !!(it.where && fs.existsSync(it.where)),
  };
}

export function loadKanban(cfg, now = Date.now()) {
  const cur = readLines(path.join(cfg.boardDir, 'board.jsonl'));
  if (cur == null) return { error: `读不到任务板 ${path.join(cfg.boardDir, 'board.jsonl')}` };
  const live = cur.filter(it => !it.probe);
  const todo = [], doing = [], paused = [];
  for (const it of live) {
    const c = card(it, now);
    if (it.backlog) todo.push(c);
    else if (it.paused) paused.push(c);
    else { c.stuck = !!c.lastMoveAt && now - c.lastMoveAt > STUCK_MS; doing.push(c); }
  }
  const tk = todayKey(now);
  const doneAll = (readLines(path.join(cfg.boardDir, 'board-done.jsonl'), DONE_TAIL_BYTES) || [])
    .filter(it => !it.probe && String(it.done_at || '').startsWith(tk));
  const done = doneAll.reverse().slice(0, DONE_SHOW).map(it => ({ ...card(it, now), doneAt: parseAt(it.done_at, now) || null, autoPruned: it.auto_pruned || '' }));
  const evs = (readLines(path.join(cfg.boardDir, 'board-events.jsonl'), EVENTS_TAIL_BYTES) || [])
    .filter(e => EVENT_KINDS[e.kind] && isoMs(e.ts) >= dayStart(now))
    .reverse().slice(0, EVENTS_SHOW)
    .map(e => ({ at: isoMs(e.ts), id: Number(e.id) || e.id, kind: e.kind, label: EVENT_KINDS[e.kind], who: String(e.to || ''), title: String(e.title || ''), note: String(e.note || '').slice(0, 120) }));
  const pr = (c) => { const i = PRIORITIES.indexOf(c.priority); return i < 0 ? 9 : i; };
  todo.sort((a, b) => pr(a) - pr(b) || b.id - a.id);
  doing.sort((a, b) => (b.stuck - a.stuck) || ((b.startedAt || 0) - (a.startedAt || 0)));
  paused.sort((a, b) => b.id - a.id);
  return {
    at: new Date(now).toISOString(),
    stuckMinutes: STUCK_MS / 60_000,
    members: members(cfg.teamFile),
    columns: { todo, doing, paused, done },
    waiting: paused.filter(c => c.waitKind === 'user'),
    events: evs,
    summary: kanbanSummary({ todo, doing, done: doneAll }),
  };
}

export function kanbanSummary({ todo, doing, done }) {
  return { todo: todo.length, doing: doing.length, done: done.length, stuck: doing.filter(c => c.stuck).length };
}

async function run(bin, args, env) {
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, { env: { ...process.env, ...env }, timeout: CMD_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 });
    return { ok: true, out: `${stdout}${stderr}`.trim() };
  } catch (e) {
    return { ok: false, out: `${e.stdout || ''}${e.stderr || ''}`.trim() || e.message };
  }
}

const lastLine = (s) => String(s || '').trim().split('\n').filter(Boolean).slice(-2).join(' ').slice(0, 300);

/** 待办里新建一条：写一份简短交接（拖进在做时 ws-handoff --resume 要它），board add 上板后挪进待办。 */
export async function createTodo(cfg, { what, who, priority } = {}) {
  what = String(what || '').trim();
  if (!what) return { ok: false, error: '要写做什么' };
  if (what.length > 2000) return { ok: false, error: '太长了，2000 字以内' };
  const list = members(cfg.teamFile);
  const project = projectOf(who, list);
  if (!project) return { ok: false, error: '指给谁没选对' };
  const name = list.find(m => m.project === project).name;
  const pri = PRIORITIES.includes(priority) ? priority : '中';
  const fullWhat = `【优先级:${pri}】${what}`;
  const short = what.replace(/\s+/g, ' ').slice(0, 20);
  fs.mkdirSync(cfg.notesDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const notes = path.join(cfg.notesDir, `kanban-todo-${stamp}.md`);
  fs.writeFileSync(notes, `# ${what}\n\n## 用户原话\n\n用户在 z家看板新建待办（${new Date().toLocaleString('zh-CN', { hour12: false })}，优先级${pri}，指给${name}）：\n${what}\n`, 'utf8');
  const env = { BOARD_DIR: cfg.boardDir, CC_SESSION_KEY: cfg.chat, CC_PROJECT: project };
  const add = await run(cfg.boardBin, ['add', fullWhat, notes, '待办（z家看板新建）', name, '--short', short], env);
  const id = add.ok && (add.out.match(/^#(\d+)\s*$/m) || [])[1];
  if (!id) { try { fs.unlinkSync(notes); } catch {} return { ok: false, error: `上板失败：${lastLine(add.out)}` }; }
  const bl = await run(cfg.boardBin, ['backlog', id, '--why', 'z家看板新建'], env);
  if (!bl.ok) return { ok: false, error: `#${id} 已上板，但没挪进待办：${lastLine(bl.out)}` };
  return { ok: true, id: +id, message: `已建 #${id}` };
}

/** 拖动：to = todo | doing | paused | done。 */
export async function moveCard(cfg, { id, to } = {}) {
  id = Number(id);
  const cur = readLines(path.join(cfg.boardDir, 'board.jsonl')) || [];
  const it = cur.find(x => x.id === id);
  if (!it) return { ok: false, error: `任务板上没有 #${id}（可能刚收口）` };
  const list = members(cfg.teamFile);
  const env = { BOARD_DIR: cfg.boardDir, CC_SESSION_KEY: it.chat || cfg.chat, CC_PROJECT: it.dispatcher || projectOf(it.who, list) || '' };
  let r;
  if (to === 'todo') r = await run(cfg.boardBin, ['backlog', String(id), '--why', '用户在 z家看板拖回待办'], env);
  else if (to === 'paused') r = await run(cfg.boardBin, ['pause', String(id), '用户在 z家看板暂停'], env);
  else if (to === 'done') r = await run(cfg.boardBin, ['done', String(id), '0'], env);
  else if (to === 'doing') {
    if (!it.backlog && !it.paused) return { ok: true, message: `#${id} 已经在做` };
    if (!it.where || !fs.existsSync(it.where)) return { ok: false, error: `#${id} 没有交接文件，派不出去；到聊天频道让主角色交活` };
    const proj = projectOf(it.who, list);
    const args = ['--resume', String(id), '用户在 z家看板把它拖进在做，开工'];
    if (proj && proj !== it.dispatcher) args.push('--project', proj);
    r = await run(cfg.handoffBin, args, env);
  } else return { ok: false, error: '不认识的栏' };
  return r.ok ? { ok: true, message: lastLine(r.out) || '好了' } : { ok: false, error: lastLine(r.out) || '命令失败' };
}
