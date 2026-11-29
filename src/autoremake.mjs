// 自动复刻流水线在 z家 里的入口：对标页一条作品一键建复刻任务 → 后台跑 pipeline/autoremake（拆解→规划→Muse 生产→质检重抽→剪辑→备好发布素材）
// → 停在「确认发布」等人点 → 点了登记进发布队列 → 发出去后第 1/3/7 天数据回到任务上（环 7 回流）。
// 用户 11-29「我最终的核心目标是做成一个自动拆解自动复刻自动优化自动剪辑自动发布的全流程」；设计 agents-demo/notes/auto-remake-pipeline-1129/design.md v2。
// 每条任务就是一个 pipeline 项目目录：project.json + artifacts/（各环产物）+ assets/，状态以 artifacts/state.json 为准，这里只记任务和进程。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { db, getEpisode } from './db.mjs';
import { config } from './feishu.mjs';
import { review, LESSONS_PATH } from './review.mjs';
import { activeGroups, resolveGroup } from './groups.mjs';
import { getTargets } from './targets.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// 来源：流水线的环顺序和名字，同 pipeline/autoremake/core.py STAGES
export const STAGES = [['source', '选源'], ['breakdown', '拆解'], ['plan', '规划'], ['produce', '生产'], ['qa', '质检'], ['edit', '剪辑'], ['publish', '发布'], ['feedback', '回流']];
// 来源：流水线 CLI 退出码（pipeline/README.md）：0 跑完、1 某环失败、2 预检 blocked、3 某环等人
const EXIT = { 0: ['done', '跑完了'], 1: ['failed', '有一环失败了'], 2: ['failed', '开跑前预检没过'] };
// 来源：复盘看第 1/3/7 天（review.mjs due）
const FEEDBACK_DAYS = [1, 3, 7];
// 来源：沿用 benchmark.mjs / traffic-alerts.mjs 的 DAY_MS，一整天的毫秒数
const DAY_MS = 864e5;
// 来源：流水线发布这一环只出这两家的文案（pipeline/autoremake/publish.py SECTION）
const PUB_PLATFORMS = ['douyin', 'xhs'];

const opt = () => config.autoremake || {};
// 来源：流水线依赖 mediapipe/opencv/rea-video 的虚拟环境，同 pipeline/autoremake/core.py VENV_PY
const python = () => opt().python || '/Users/xinyangzhai/agents-demo/notes/remake-oss-research-1129/.venv/bin/python';
// 人物设定、质检门槛、Muse 参数照这个模板项目（第一期黑猫定稿），新任务只换原片
const template = () => path.resolve(ROOT, opt().template || 'pipeline/projects/blackcat-1129.json');
const tasksDir = () => path.resolve(opt().root || path.join(path.dirname(path.resolve(process.env.MAITIAN_DB || path.join(ROOT, 'data/hub.db'))), 'autoremake'));

db.exec(`CREATE TABLE IF NOT EXISTS autoremake_tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, url TEXT UNIQUE, title TEXT, platform TEXT, post_id TEXT, project TEXT,
  state TEXT, detail TEXT, created_at TEXT, updated_at TEXT);
CREATE TABLE IF NOT EXISTS autoremake_feedback (task_id INTEGER, age INTEGER, platform TEXT, views INTEGER, likes INTEGER, comments INTEGER, favorites INTEGER, shares INTEGER,
  episode_id TEXT, collected_at TEXT, PRIMARY KEY (task_id, age, platform));`);
db.prepare(`UPDATE autoremake_tasks SET state='failed', detail='z家 重启打断了，点「继续跑」接着跑' WHERE state='running'`).run();

const nowIso = () => new Date().toISOString();
const readJ = (f, d = null) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const writeJ = (f, v) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f + '.tmp', JSON.stringify(v, null, 1)); fs.renameSync(f + '.tmp', f); };
const setRow = (id, f) => { const k = Object.keys(f); db.prepare(`UPDATE autoremake_tasks SET ${k.map(x => x + '=?').join(', ')}, updated_at=? WHERE id=?`).run(...k.map(x => f[x]), nowIso(), id); };
const getRow = (id) => db.prepare('SELECT * FROM autoremake_tasks WHERE id=?').get(Number(id));
const projOf = (row) => readJ(row.project) || {};
const artOf = (row) => path.join(projOf(row).workdir || path.dirname(row.project || ''), 'artifacts');

const jobs = new Map();
export const autoremakeRunning = () => jobs.size > 0;
const children = new Map();
// z家 停的时候把在跑的流水线一起停掉：不然重启后任务被标成「打断了」，点「继续跑」会和旧进程同时往 Muse 交镜头、写同一份 state.json
export function stopAll(signal = 'SIGTERM') { for (const c of children.values()) { try { c.kill(signal); } catch {} } }
process.on('exit', () => stopAll());   // hub.mjs 的 shutdown 最后走 process.exit

// 建任务：写一份 project.json（原片换成这条作品，其余照模板），马上开跑
export function createTask({ url, title = '', platform = null, postId = null, why = '', stats = null, owner = '' }, deps = {}) {
  url = String(url || '').trim();
  if (!/^https?:\/\//.test(url)) throw new Error('要一条作品链接');
  const old = db.prepare('SELECT * FROM autoremake_tasks WHERE url=?').get(url);
  if (old) return { ...old, existed: true };
  const tpl = readJ(template());
  if (!tpl) throw new Error('读不到复刻模板项目：' + template());
  const r = db.prepare('INSERT INTO autoremake_tasks (url, title, platform, post_id, state, detail, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(url, title, platform, postId, 'running', '建好了，准备下原片', nowIso(), nowIso());
  const id = Number(r.lastInsertRowid), name = `remake-${id}`, dir = path.join(tasksDir(), name);
  const keep = Object.fromEntries(Object.entries(tpl).filter(([k]) => !['name', 'workdir', 'source', 'breakdown', 'tone_override', '_tone_source'].includes(k)));
  const project = { ...keep, name, workdir: dir,
    source: { url, title, platform, post_id: postId, owner, stats, picked_by: 'zjia', why: why || 'z家 对标页点了「自动复刻」' },
    breakdown: {}, publish: tpl.publish || {}, _template: template() };
  writeJ(path.join(dir, 'project.json'), project);
  setRow(id, { project: path.join(dir, 'project.json') });
  start(id, [], deps);
  return getRow(id);
}

// 登记一个已经在命令行跑过的项目（例如第一期黑猫），不重跑
export function adoptTask(projectFile) {
  const file = path.resolve(projectFile), pj = readJ(file);
  if (!pj?.workdir) throw new Error('不是流水线项目：' + file);
  const brief = readJ(path.join(pj.workdir, 'artifacts', 'research_brief.json'), {}) || {};
  const url = pj.source?.url || brief.url || 'file://' + file;
  const st = readJ(path.join(pj.workdir, 'artifacts', 'state.json'), {}).stages || {};
  const wait = STAGES.find(([k]) => st[k]?.status === 'awaiting_human');
  db.prepare('INSERT OR IGNORE INTO autoremake_tasks (url, title, platform, project, state, detail, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(url, brief.title || pj.source?.why || pj.name, pj.source?.platform || null, file, wait ? 'waiting' : 'done', wait ? `等你：${wait[1]}——${st[wait[0]].note}` : '命令行跑过', nowIso(), nowIso());
  return db.prepare('SELECT * FROM autoremake_tasks WHERE url=?').get(url);
}

// 后台跑流水线（从断点续跑）；extra 例如 ['--redo','qa']
export function start(id, extra = [], { spawnFn = spawn } = {}) {
  const row = getRow(id);
  if (!row) throw new Error('没有这条复刻任务');
  if (jobs.has(row.id)) return row;
  const proj = projOf(row), log = path.join(proj.workdir, 'run.log');
  fs.mkdirSync(proj.workdir, { recursive: true });
  const out = fs.openSync(log, 'a');
  setRow(row.id, { state: 'running', detail: '流水线在跑' });
  const child = spawnFn(python(), ['-m', 'autoremake', 'run', row.project, ...extra], { cwd: path.join(ROOT, 'pipeline'), stdio: ['ignore', out, out], env: { ...process.env, PYTHONUNBUFFERED: '1' } });
  fs.closeSync(out);
  children.set(row.id, child);
  const done = new Promise((ok) => {
    child.on('error', (e) => { setRow(row.id, { state: 'failed', detail: '起不来：' + e.message }); ok(); });
    child.on('exit', (code) => {
      const st = readJ(path.join(artOf(row), 'state.json'), {}).stages || {};
      const waiting = code === 0 && STAGES.some(([k]) => st[k]?.status === 'awaiting_human');   // 停下等人确认时流水线正常退出 0，等不等人看 state
      const [state, what] = waiting ? ['waiting', '等你'] : EXIT[code] || ['failed', `退出码 ${code}`];
      const at = STAGES.find(([k]) => ['awaiting_human', 'failed'].includes(st[k]?.status));
      setRow(row.id, { state, detail: at ? `${what}：${at[1]}——${st[at[0]].note || st[at[0]].status}` : what });
      ok();
    });
  }).finally(() => { jobs.delete(row.id); children.delete(row.id); });
  jobs.set(row.id, done);
  return { ...row, job: done };
}

// 选发到哪个分组：只写进这条任务的 project.json（publish.group），不开跑；点「确认发布」续跑时发布这一环按这个分组出发布工程（文案沿用）
export function setGroup(id, group) {
  const row = getRow(id);
  if (!row) throw new Error('没有这条复刻任务');
  if (jobs.has(row.id)) throw new Error('流水线正在跑，等它停下再选');
  const art = artOf(row), plan = readJ(path.join(art, 'publish_plan.json')), confirm = readJ(path.join(art, 'publish_confirm.json'));
  if (readJ(path.join(art, 'publish_log.json'))?.episode_id || (plan?.final_sha && confirm?.final_sha === plan.final_sha && confirm?.group)) throw new Error('已经确认发布了，不能再换分组');
  const g = resolveGroup(config, group), pj = projOf(row);
  writeJ(row.project, { ...pj, publish: { ...(pj.publish || {}), group: g.id } });
  return g;
}

// 确认发布：只认当前这版成片、这版文案和选好的分组（换了要重新确认），然后续跑——环 6 登记进 z家 发布队列
export function confirmPublish(id, by = 'z家', deps = {}) {
  const row = getRow(id);
  if (!row) throw new Error('没有这条复刻任务');
  const plan = readJ(path.join(artOf(row), 'publish_plan.json'));
  if (!plan?.final_sha) throw new Error('发布素材还没备好，等流水线跑到「发布」');
  const group = projOf(row).publish?.group;
  if (!group) throw new Error('先选发到哪个分组再确认');
  resolveGroup(config, group);   // 分组被删或停用了就报错，不往别的号发
  writeJ(path.join(artOf(row), 'publish_confirm.json'), { by, at: nowIso(), final_sha: plan.final_sha, made_at: plan.made_at, group });
  return start(row.id, [], deps);
}

// 每个分组这条片会发到哪几个号：照 groups.mjs applyGroupToPlatforms 的规则，号在账号表里关了的平台不发
function groupTargets() {
  const names = new Map(getTargets(config).map(t => [t.id, t.nickname && !t.name.includes(t.nickname) ? `${t.name}（${t.nickname}）` : t.name]));
  return activeGroups(config).map(g => ({ id: g.id, name: g.name, targets: PUB_PLATFORMS.filter(b => g.accounts[b]).map(b => g.accounts[b] === 'default' ? b : `${b}@${g.accounts[b]}`).filter(t => names.has(t)).map(t => names.get(t)) }));
}

// 回流：发出去的任务按第 1/3/7 天写数据（库表 + feedback_report.json），复盘经验照常由 review.mjs 写进经验清单
export function syncFeedback({ now = Date.now() } = {}, deps = {}) {
  const n = [];
  const put = db.prepare('INSERT OR REPLACE INTO autoremake_feedback VALUES (?,?,?,?,?,?,?,?,?,?)');
  for (const row of db.prepare('SELECT * FROM autoremake_tasks').all()) {
    const art = artOf(row), log = readJ(path.join(art, 'publish_log.json'));
    const ep = log?.episode_id && getEpisode(log.episode_id);
    if (!ep) continue;
    const t0 = Date.parse(ep.schedule || ep.created_at);
    const rep = readJ(path.join(art, 'feedback_report.json'), {}) || {};
    rep.schema = 'autoremake.feedback_report.v1'; rep.episode_id = ep.id; rep.days = rep.days || {};
    for (const age of FEEDBACK_DAYS) {
      if (now < t0 + age * DAY_MS) break;
      const rows = review(ep, age).cur.rows;
      if (!rows.length) continue;
      for (const { p, m } of rows) put.run(row.id, age, p, m.views, m.likes, m.comments, m.favorites, m.shares, ep.id, nowIso());
      const sum = (k) => rows.reduce((s, r) => s + (r.m[k] || 0), 0);
      rep.days[String(age)] = { total: { views: sum('views'), likes: sum('likes'), comments: sum('comments'), favorites: sum('favorites'), shares: sum('shares') },
        platforms: Object.fromEntries(rows.map(r => [r.p, r.m])), collected_at: nowIso() };
      n.push(`${row.id}:${age}`);
    }
    const block = (fs.existsSync(LESSONS_PATH) ? fs.readFileSync(LESSONS_PATH, 'utf8') : '').split(/(?=<!-- ep:)/).find(x => x.startsWith(`<!-- ep:${ep.id} -->`));
    rep.lessons = block ? block.split('\n').filter(l => l.startsWith('- ')).map(l => l.slice(2)) : [];
    writeJ(path.join(art, 'feedback_report.json'), rep);
    // 第 7 天数据刚回来：续跑一次让回流这一环收尾，任务不再一直挂「等你」
    if (n.includes(`${row.id}:7`) && !jobs.has(row.id)) start(row.id, [], deps);
  }
  return n;
}

// ---------- 页面 ----------
const FILES = { qa_sheet: ['artifacts/qa_sheet.jpg', 'image/jpeg'], compare: ['artifacts/compare_sheet.jpg', 'image/jpeg'],
  final: ['assets/render/final.mp4', 'video/mp4'], hq: ['assets/render/final_1080.mp4', 'video/mp4'], cover: [null, 'image/png'] };   // hq 同 pipeline/autoremake/hq.py HQ_WIDTH   // 封面在发布工程目录里，路径照 publish_plan.cover
export function taskFile(id, f) {
  const row = getRow(id), spec = FILES[f];
  if (!row || !spec) return null;
  const file = fileOf(row, f);
  return file && fs.existsSync(file) ? { file, type: spec[1] } : null;
}
const fileOf = (row, f) => f === 'cover' ? readJ(path.join(artOf(row), 'publish_plan.json'))?.cover : path.join(projOf(row).workdir || '', FILES[f][0]);
function view(row) {
  const art = artOf(row), st = readJ(path.join(art, 'state.json'), {}).stages || {};
  const qa = readJ(path.join(art, 'qa_report.json')), plan = readJ(path.join(art, 'production_plan.json'));
  const pub = readJ(path.join(art, 'publish_plan.json')), log = readJ(path.join(art, 'publish_log.json')), fb = readJ(path.join(art, 'feedback_report.json'));
  const confirm = readJ(path.join(art, 'publish_confirm.json')), hq = readJ(path.join(art, 'hq_report.json'));
  const shots = qa ? Object.entries(qa.shots).map(([sid, r]) => {
    const s = r.scores?.[r.adopted] || {}, sh = plan?.shots?.[sid] || {};
    return { id: sid, start: sh.start, end: sh.end, route: sh.route, verdict: r.verdict, adopted: r.adopted, rerolls: (r.rerolls || []).length,
      face: s.face_cos, comp: s.composition, expr: s.expr_diff ? Math.max(...Object.values(s.expr_diff)) : null, reasons: s.reasons || [] };
  }) : [];
  // 有这个文件就给修改时间当版本号：页面地址带上它，文件没变浏览器就用缓存，变了换地址重取
  const has = (f) => { const x = fileOf(row, f); return !!x && fs.existsSync(x) && Math.floor(fs.statSync(x).mtimeMs); };
  return { ...row, running: jobs.has(row.id),
    stages: STAGES.map(([k, name]) => ({ key: k, name, status: st[k]?.status || 'pending', note: st[k]?.note || '', updated: st[k]?.updated || null })),
    shots, qaSummary: qa?.summary || null, tone: plan?.tone || null,
    publish: pub?.final_sha ? { copy: pub.copy, platforms: pub.platforms, group: pub.group || null, status: pub.status, episode: log?.episode_id || null,
      confirmed: confirm?.final_sha === pub.final_sha && confirm?.group && confirm.group === projOf(row).publish?.group ? confirm : null } : null,
    group: projOf(row).publish?.group || null,
    hq: hq?.final_sha && pub?.final_sha === hq.final_sha ? { size: hq.size, cloud: hq.cloud ? hq.cloud[hq.hq] : null } : null,
    feedback: fb?.days && Object.keys(fb.days).length ? { days: fb.days, lessons: fb.lessons || [] } : null,
    files: Object.fromEntries(Object.keys(FILES).map(f => [f, has(f)])) };
}
export function tasksView() {
  return { tasks: db.prepare('SELECT * FROM autoremake_tasks ORDER BY id DESC').all().map(view), stages: STAGES, groups: groupTargets() };
}
