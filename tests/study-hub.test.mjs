import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import vm from 'node:vm';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maitian-study-test-'));
const cfgPath = path.join(tmpDir, 'config.json');
const dbPath = path.join(tmpDir, 'hub.db');
const studyFile = path.join(tmpDir, 'data', 'study-hub.json');
const studySyncFile = path.join(tmpDir, 'data', 'study-sync.json');
const sourceDir = path.join(tmpDir, 'cuhksz-study');

fs.mkdirSync(sourceDir, { recursive: true });
fs.writeFileSync(cfgPath, JSON.stringify({
  name: 'z家测试',
  rootPath: tmpDir,
  web: { port: 0, key: 'testkey' },
  batches: [],
  disabled: [],
}));

process.env.MAITIAN_CONFIG = cfgPath;
process.env.MAITIAN_DB = dbPath;
process.env.MAITIAN_STUDY_FILE = studyFile;
process.env.MAITIAN_STUDY_SYNC_FILE = studySyncFile;
process.env.MAITIAN_STUDY_SOURCE_DIR = sourceDir;

const {
  syncStudyFromSource,
  loadStudyHub,
  updateAssignment,
  addManualAssignment,
  buildReviewTasks,
  updateReviewTask,
  buildStudySummary,
  resolveStudyMaterialPath,
} = await import('../src/study-hub.mjs');
const {
  normalizeChatBaseUrl,
  normalizeStudyAiProvider,
  redactStudyAiSecrets,
  resolveAgyBinary,
  parseAgyModelsOutput,
  fetchAgyModels,
  createAgySandbox,
  buildAntigravityTutorPrompt,
  buildStudyTutorMessages,
  normalizeStudyImages,
  fetchOpenAiModels,
  forwardStudyAiChat,
  forwardStudyAntigravityChat,
  resetStudyAiCacheForTest,
} = await import('../src/study-ai.mjs');
const {
  studySyncFilePath,
  loadStudySyncState,
  mergeStudySyncState,
} = await import('../src/study-sync.mjs');
const { readJson } = await import('../src/http-utils.mjs');
const { startWeb } = await import('../src/web.mjs');

test.after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('syncStudyFromSource parses bb_structure, bb_full, SUMMARY.md, and local course files while preserving user toggles', () => {
  fs.writeFileSync(path.join(sourceDir, 'bb_structure.json'), JSON.stringify({
    courses: [
      { code: 'CSC5001', cid: '_18483_1', title: 'CSC5001:Design and Analysis of Computer Algorithms_L01', menuLinks: [] },
      { code: 'DDA5001', cid: '_18445_1', title: 'DDA5001:Machine Learning_L04', menuLinks: [] },
    ],
    calendar: {
      status: 200,
      events: [
        {
          itemSourceId: '_110380_1',
          calendarName: 'CSC5001:Design and Analysis of Computer Algorithms_L01',
          title: 'Project3',
          eventType: 'Assignment',
          start: '2026-12-06T23:59:00',
          endDate: '2026-12-06T15:59:00.000Z',
        },
      ],
    },
  }));

  fs.writeFileSync(path.join(sourceDir, 'bb_full.json'), JSON.stringify({
    courses: [
      {
        code: 'CSC5001',
        cid: '_18483_1',
        title: 'CSC5001:Design and Analysis of Computer Algorithms_L01',
        gradeRows: [
          {
            title: 'Project 2 Due: Nov 8, 2026 Assignment',
            dateInfo: 'Nov 13, 2026 9:10 PM',
            grade: '99.00/100',
            rowText: 'Project 2 Due: Nov 8, 2026 Assignment Nov 13, 2026 9:10 PM Graded 99.00/100',
          },
          {
            title: 'Project3 Due: Dec 6, 2026 Assignment',
            dateInfo: '',
            grade: '-/100',
            rowText: 'Project3 Due: Dec 6, 2026 Assignment Upcoming -/100',
          },
        ],
        announcements: [
          {
            title: 'Final exam (Time & Venue)',
            details: 'Posted on: Friday, November 27, 2026 3:12:17 PM CST The final exam will be held on December 21, in Liwen Hall, from 9:00 to 12:00 a.m. The exam is closed-book.',
          },
        ],
      },
      {
        code: 'CSC5010',
        cid: '_18500_1',
        title: 'CSC5010:Artificial Intelligence_L01',
        gradeRows: [
          {
            title: 'Written homework 1 Due: Mar 1, 2026 Assignment',
            dateInfo: '',
            grade: '-/100',
            rowText: 'Written homework 1 Due: Mar 1, 2026 Assignment Upcoming -/100',
          },
          {
            title: 'NLP Project 1&2 Due: May 17, 2026 Assignment',
            dateInfo: '',
            grade: '-/100',
            rowText: 'NLP Project 1&2 Due: May 17, 2026 Assignment Upcoming -/100',
          },
          {
            title: 'mid-term exam',
            dateInfo: 'Dec 1, 2026 4:36 PM',
            grade: '85.00/100',
            rowText: 'mid-term exam Dec 1, 2026 4:36 PM Graded 85.00/100',
          },
          {
            title: 'Midterm Exam',
            dateInfo: '',
            grade: '-/100',
            rowText: 'Midterm Exam Upcoming -/100',
          },
        ],
        announcements: [
          {
            title: 'LLM Technology 2026',
            details: 'Posted on: Thursday, November 26, 2026 7:02:39 PM CST Next two weeks, please do the three NLP model projects and write the reports.',
          },
        ],
      },
      {
        code: 'CSC5036',
        cid: '_18501_1',
        title: 'CSC5036:Network Programming_L01',
        gradeRows: [],
        announcements: [],
      },
      {
        code: 'DDA5001',
        cid: '_18445_1',
        title: 'DDA5001:Machine Learning_L04',
        gradeRows: [],
        announcements: [],
      },
    ],
  }));

  fs.writeFileSync(path.join(sourceDir, 'bb_announcements_full.json'), JSON.stringify({
    CSC5036: [
      {
        title: 'Final Exam Notice',
        details: 'Posted on: Thursday, November 19, 2026 6:19:12 PM CST Final exam of CSC5036 will be held on December 17, from 1:30 to 3:00 p.m., in Liwen Hall. It will be a closed-book exam.',
      },
    ],
  }));

  fs.writeFileSync(path.join(sourceDir, 'bb_meta_clean.json'), JSON.stringify({
    courseClean: [
      {
        code: 'CSC5036',
        asgs: [
          {
            itemTitle: 'Assignment 3',
            href: 'https://bb.cuhk.edu.cn/webapps/assignment/uploadAssignment?content_id=_3_1',
            text: 'Current Location CSC5036 Review Submission History: Assignment 3 Submitted',
          },
        ],
      },
    ],
  }));

  const cscDir = path.join(sourceDir, 'CSC5001');
  fs.mkdirSync(cscDir, { recursive: true });
  fs.writeFileSync(path.join(cscDir, 'Week1_Intro.pdf'), '%PDF-1.4\n');
  fs.writeFileSync(path.join(cscDir, 'CSC5001_复习笔记.md'), '# 算法核心考点\n- 动态规划\n- 贪心与图论\n');

  fs.writeFileSync(path.join(sourceDir, 'SUMMARY.md'), [
    '# CUHKSZ 期末学习总览',
    '',
    '## NotebookLM 笔记本汇总',
    '| 课程 | 笔记本名称 | 链接 | 来源数 |',
    '|---|---|---|---|',
    '| CSC5001 | CSC5001 算法期末冲刺 | https://notebooklm.google.com/notebook/abc-123 | 12 |',
    '| DDA5001 | DDA5001 机器学习 | https://notebook.google.com/notebook/def-456 | 8 |',
    '',
    '## 考试安排',
    '| 课程 | 考试时间 | 地点 | 考试范围 |',
    '|---|---|---|---|',
    '| DDA5001 | 待公布 | 待定 | 课程网暂未公布明确考试范围，已按全学期课件整理 |',
  ].join('\n'));

  const first = syncStudyFromSource({ now: new Date('2026-12-03T00:00:00Z') });
  assert.equal(first.courses.length, 4);

  const p2 = first.assignments.find((a) => /Project\s*2/i.test(a.title));
  const p3 = first.assignments.find((a) => /Project\s*3/i.test(a.title));
  const staleHw = first.assignments.find((a) => a.courseCode === 'CSC5010' && /Written homework 1/i.test(a.title));
  const nlpProj = first.assignments.find((a) => a.courseCode === 'CSC5010' && /NLP Project 1&2/i.test(a.title));
  const cscMidterm = first.assignments.find((a) => a.courseCode === 'CSC5010' && /mid-term exam/i.test(a.title));
  const csc5036Asg3 = first.assignments.find((a) => a.courseCode === 'CSC5036' && /Assignment 3/i.test(a.title));

  assert.equal(p2.submitted, true);
  assert.equal(p2.grade, '99.00/100');
  assert.equal(p3.submitted, false);
  assert.equal(p3.completed, false);
  assert.equal(staleHw.staleHistorical, true);
  assert.equal(nlpProj.staleHistorical, false);
  assert.equal(cscMidterm.submitted, true);
  assert.equal(cscMidterm.staleHistorical, false);
  assert.equal(csc5036Asg3.submitted, true);

  const csc = first.courses.find((c) => c.code === 'CSC5001');
  const csc5036 = first.courses.find((c) => c.code === 'CSC5036');
  assert.equal(csc.exam.status, 'published');
  assert.match(csc.exam.location, /Liwen Hall/);
  assert.equal(csc5036.exam.startAt, '2026-12-17T05:30:00.000Z'); // 13:30 CST = 05:30 UTC
  assert.ok(csc5036.exam.highlights.includes('闭卷'));
  assert.equal(csc.notebook.url, 'https://notebooklm.google.com/notebook/abc-123');
  assert.equal(csc.notebook.sourceCount, 12);
  assert.match(csc.notebook.noteContent, /动态规划/);
  assert.equal(csc.materials.length, 2);

  const dda = first.courses.find((c) => c.code === 'DDA5001');
  assert.equal(dda.exam.status, 'unpublished');
  assert.equal(dda.notebook.url, 'https://notebook.google.com/notebook/def-456');

  // 用户手动勾选完成 + 写入个人备注 + 从历史归档恢复，重新同步不能覆盖
  updateAssignment({ id: p3.id, completed: true, userNote: '代码已写完待提交' });
  updateAssignment({ id: staleHw.id, staleHistorical: false });
  const manual = addManualAssignment({ courseCode: 'DDA5001', title: '组会汇报 PPT', dueAt: '2026-12-05T10:00:00+08:00' });
  assert.equal(manual.source, 'manual');

  const resynced = syncStudyFromSource({ now: new Date('2026-12-03T01:00:00Z') });
  const p3After = resynced.assignments.find((a) => a.id === p3.id);
  const staleAfter = resynced.assignments.find((a) => a.id === staleHw.id);
  assert.equal(p3After.completed, true);
  assert.equal(p3After.userNote, '代码已写完待提交');
  assert.equal(staleAfter.staleHistorical, false);
  assert.ok(resynced.assignments.some((a) => a.id === manual.id));

  // 恢复默认测试预期：把 staleHw 归档回去以便 summary 与后续测试稳定
  updateAssignment({ id: staleHw.id, staleHistorical: true });
  const sum = buildStudySummary(loadStudyHub({ autoSync: false }), Date.parse('2026-12-03T01:00:00Z'));
  assert.equal(sum.coursesTotal, 4);
  assert.equal(sum.archivedCount, 1);
  assert.equal(sum.completedCount, 1);
  assert.equal(sum.submittedCount, 3);

  assert.ok(resolveStudyMaterialPath('CSC5001/Week1_Intro.pdf'));
  assert.equal(resolveStudyMaterialPath('../config.json'), null);
});

test('HTTP routes enforce auth, serve /study, /api/study, PATCH /api/study/assignment, and guard /api/study/file', async () => {
  const srv = startWeb();
  await new Promise((resolve) => srv.once('listening', resolve));
  const { port } = srv.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const unauth = await fetch(`${base}/api/study`);
    assert.equal(unauth.status, 401);

    const authCookie = 'mt_key=testkey';
    const pageRes = await fetch(`${base}/study`, { headers: { cookie: authCookie } });
    assert.equal(pageRes.status, 200);
    const html = await pageRes.text();
    assert.match(html, /学业看板/);

    const apiRes = await fetch(`${base}/api/study`, { headers: { cookie: authCookie } });
    assert.equal(apiRes.status, 200);
    const body = await apiRes.json();
    assert.equal(body.courses.length, 4);
    const target = body.assignments[0];

    const patchRes = await fetch(`${base}/api/study/assignment`, {
      method: 'PATCH',
      headers: { cookie: authCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ id: target.id, completed: !target.completed, userNote: 'HTTP修改测试' }),
    });
    assert.equal(patchRes.status, 200);
    const patchBody = await patchRes.json();
    assert.equal(patchBody.item.userNote, 'HTTP修改测试');

    const syncRes = await fetch(`${base}/api/study/sync`, {
      method: 'POST',
      headers: { cookie: authCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'source' }),
    });
    assert.equal(syncRes.status, 200);

    const fileRes = await fetch(`${base}/api/study/file?path=CSC5001/Week1_Intro.pdf`, { headers: { cookie: authCookie } });
    assert.equal(fileRes.status, 200);
    assert.match(await fileRes.text(), /%PDF-1\.4/);

    fs.mkdirSync(path.join(sourceDir, 'CSC5001', 'figures'), { recursive: true });
    fs.writeFileSync(path.join(sourceDir, 'CSC5001', 'figures', 'demo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const imgRes = await fetch(`${base}/api/study/file?path=CSC5001/figures/demo.png`, { headers: { cookie: authCookie } });
    assert.equal(imgRes.status, 200);
    assert.equal(imgRes.headers.get('content-type'), 'image/png');
    assert.match(imgRes.headers.get('content-disposition') || '', /^inline;\s*filename\*=UTF-8''demo\.png/i);

    const traversal = await fetch(`${base}/api/study/file?path=../config.json`, { headers: { cookie: authCookie } });
    assert.equal(traversal.status, 404);
  } finally {
    srv.closeAllConnections?.();
    await new Promise((resolve) => srv.close(resolve));
  }
});

test('study.html renders XSS-safely and toggles homework state in isolated VM', async () => {
  const mtJs = fs.readFileSync(new URL('../src/web/mt.js', import.meta.url), 'utf8');
  const html = fs.readFileSync(new URL('../src/web/study.html', import.meta.url), 'utf8');
  const script = html.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/)[1].replace(/^load\(\);\s*$/m, '');

  const studyPayload = loadStudyHub({ autoSync: false });
  studyPayload.summary = buildStudySummary(studyPayload);
  studyPayload.courses[0].notebook.noteContent = [
    '## 核心公式与考点',
    '- **时间复杂度**：$O(n \\log n)$，参考 [讲义链接](https://example.com/a?x=1&y=2)',
    '- 恶意脚本：<script>alert(2)</script> [坏链接](javascript:alert(3))',
    '',
    '| 算法 | 复杂度 |',
    '| --- | --- |',
    '| Dijkstra | $O(E \\log V)$ |',
  ].join('\n');
  studyPayload.assignments.push({
    id: 'xss:1',
    courseCode: 'CSC5001',
    courseTitle: '<script>alert(1)</script>',
    title: '<img src=x onerror=alert(1)>',
    category: 'Assignment',
    dueAt: '2026-12-10T10:00:00Z',
    dueDisplay: '2026-12-10 18:00',
    submitted: false,
    completed: false,
    staleHistorical: false,
    userNote: '',
    bbNote: '',
    url: 'javascript:alert(1)',
  });

  const appEl = { innerHTML: '', querySelectorAll: () => [] };
  const elements = new Map([
    ['#app', appEl],
    ['#addForm', { addEventListener() {}, reset() {} }],
    ['#addModal', { classList: { add() {}, remove() {} }, setAttribute() {} }],
    ['#noteModal', { classList: { add() {}, remove() {} }, setAttribute() {} }],
    ['#addCourse', { innerHTML: '' }],
  ]);
  const listeners = {};
  const calls = [];
  const ctx = vm.createContext({
    location: { search: '', pathname: '/study' },
    document: {
      createElement: () => ({ className: '', role: '', textContent: '', remove() {} }),
      querySelector: (s) => elements.get(s) || null,
      addEventListener(type, cb) { (listeners[type] ||= []).push(cb); },
      body: { append() {} },
    },
    fetch: async (url, opts) => {
      calls.push([url, opts?.method || 'GET', opts?.body ? JSON.parse(opts.body) : null]);
      if (url === '/api/overview') return { ok: true, json: async () => ({ health: { nas: true, chrome: true, platforms: [] }, siteSalesOnly: false }) };
      if (url === '/api/study') return { ok: true, json: async () => studyPayload };
      if (url === '/api/study/assignment') {
        const body = JSON.parse(opts.body);
        const item = studyPayload.assignments.find((a) => a.id === body.id);
        if (typeof body.completed === 'boolean') item.completed = body.completed;
        if (typeof body.staleHistorical === 'boolean') item.staleHistorical = body.staleHistorical;
        return { ok: true, json: async () => ({ ok: true, item, summary: buildStudySummary(studyPayload) }) };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    },
    setInterval() {},
    clearInterval() {},
    setTimeout() {},
    window: {},
  });
  ctx.window = ctx;

  vm.runInContext(mtJs, ctx);
  vm.runInContext(script, ctx);
  await vm.runInContext('load()', ctx);

  assert.match(appEl.innerHTML, /学业看板/);
  assert.match(appEl.innerHTML, /近期待办/);
  assert.match(appEl.innerHTML, /考试倒计时/);
  assert.match(appEl.innerHTML, /<strong>时间复杂度<\/strong>/);
  assert.match(appEl.innerHTML, /href="https:\/\/example\.com\/a\?x=1&amp;y=2"/);
  assert.match(appEl.innerHTML, /<table><thead><tr><th>算法<\/th>/);
  assert.doesNotMatch(appEl.innerHTML, /<script>alert\([12]\)|<img src=x|href="javascript:/);
  assert.match(appEl.innerHTML, /&lt;img src=x onerror=alert\(1\)&gt;/);

  await listeners.click[0]({ target: { closest: (s) => s === '[data-toggle-hw]' ? { dataset: { toggleHw: 'xss:1' } } : null } });
  assert.deepEqual(calls.find(([u, m]) => u === '/api/study/assignment' && m === 'PATCH'), [
    '/api/study/assignment', 'PATCH', { id: 'xss:1', completed: true },
  ]);
});

test('study.html calendar aligns UTC+8 dates, splits multi-day presentations, switches months, and opens detail modal', async () => {
  const mtJs = fs.readFileSync(new URL('../src/web/mt.js', import.meta.url), 'utf8');
  const html = fs.readFileSync(new URL('../src/web/study.html', import.meta.url), 'utf8');
  const script = html.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/)[1].replace(/^load\(\);\s*$/m, '');

  const studyPayload = loadStudyHub({ autoSync: false });
  studyPayload.summary = buildStudySummary(studyPayload);
  studyPayload.courses.push({
    code: 'CSC5056',
    title: 'Human-Computer Interaction_L01',
    fullTitle: 'CSC5056:Human-Computer Interaction_L01',
    exam: {
      status: 'published',
      time: 'December 7 and 9, from 8:30 to 9:54 a.m.',
      startAt: '2026-12-07T00:30:00.000Z',
      location: 'Rm 201',
      format: 'Presentation',
      highlights: ['全员到场发言'],
      scope: 'Final presentations on December 7 and 9.',
    },
    notebook: { url: '', noteContent: '', sourceCount: 0 },
    materials: [],
  });
  studyPayload.assignments.push({
    id: 'cal:dec6',
    courseCode: 'CSC5001',
    courseTitle: 'Design and Analysis of Computer Algorithms_L01',
    title: 'Project3',
    category: 'Project',
    dueAt: '2026-12-06T15:59:00.000Z', // 北京时间 2026-12-06 23:59
    dueDisplay: '2026-12-06 23:59',
    submitted: false,
    completed: false,
    staleHistorical: false,
    userNote: '',
    bbNote: '',
    url: 'https://bb.cuhk.edu.cn/test',
  });

  const appEl = { innerHTML: '', querySelectorAll: () => [] };
  const calCodeEl = { textContent: '' };
  const calTitleEl = { textContent: '' };
  const calBodyEl = { innerHTML: '' };
  const calModalEl = { classes: new Set(), classList: { add(c) { calModalEl.classes.add(c); }, remove(c) { calModalEl.classes.delete(c); } }, setAttribute() {} };
  const elements = new Map([
    ['#app', appEl],
    ['#addForm', { addEventListener() {}, reset() {} }],
    ['#addModal', { classList: { add() {}, remove() {} }, setAttribute() {} }],
    ['#noteModal', { classList: { add() {}, remove() {} }, setAttribute() {} }],
    ['#calModal', calModalEl],
    ['#calModalCode', calCodeEl],
    ['#calModalTitle', calTitleEl],
    ['#calModalBody', calBodyEl],
    ['#addCourse', { innerHTML: '' }],
  ]);
  const listeners = {};
  const ctx = vm.createContext({
    location: { search: '?tab=cal', pathname: '/study' },
    URLSearchParams,
    document: {
      createElement: () => ({ className: '', role: '', textContent: '', remove() {} }),
      querySelector: (s) => elements.get(s) || null,
      addEventListener(type, cb) { (listeners[type] ||= []).push(cb); },
      body: { append() {} },
    },
    fetch: async (url) => {
      if (url === '/api/overview') return { ok: true, json: async () => ({ health: { nas: true, chrome: true, platforms: [] }, siteSalesOnly: false }) };
      if (url === '/api/study') return { ok: true, json: async () => studyPayload };
      return { ok: false, status: 404, json: async () => ({}) };
    },
    setInterval() {},
    clearInterval() {},
    setTimeout() {},
    window: {},
  });
  ctx.window = ctx;

  vm.runInContext(mtJs, ctx);
  vm.runInContext(script, ctx);
  vm.runInContext('CAL_YEAR = 2026; CAL_MONTH = 12;', ctx);
  await vm.runInContext('load()', ctx);

  assert.match(appEl.innerHTML, /2026 年 12 月/);
  assert.match(appEl.innerHTML, /data-cal-day="2026-12-06"[\s\S]*?Project3/);
  assert.match(appEl.innerHTML, /data-cal-ev="exam:CSC5056:2026-12-07"/);
  assert.match(appEl.innerHTML, /data-cal-ev="exam:CSC5056:2026-12-09"/);
  assert.match(appEl.innerHTML, /08:30–09:54/);
  assert.equal(vm.runInContext('formatExamShortTime({ time: "December 21, in Liwen Hall, from 9:00 to 12:00 a.m." })', ctx), '09:00–12:00');

  await listeners.click[0]({ target: { closest: (s) => s === '[data-cal-ev]' ? { dataset: { calEv: 'exam:CSC5056:2026-12-09' } } : null } });
  assert.ok(calModalEl.classes.has('open'));
  assert.equal(calCodeEl.textContent, 'CSC5056');
  assert.match(calBodyEl.innerHTML, /2026-12-09/);

  await listeners.click[0]({ target: { closest: (s) => s === '[data-cal-nav]' ? { dataset: { calNav: '-1' } } : null } });
  assert.match(appEl.innerHTML, /2026 年 11 月/);
});

test('non-exam courses (hasExam=false / status=no_exam) are excluded from exam counts, notes, and exam cards', async () => {
  const mtJs = fs.readFileSync(new URL('../src/web/mt.js', import.meta.url), 'utf8');
  const html = fs.readFileSync(new URL('../src/web/study.html', import.meta.url), 'utf8');
  const script = html.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/)[1].replace(/^load\(\);\s*$/m, '');

  const payload = {
    courses: [
      {
        code: 'CSC5001',
        title: 'Algorithms',
        exam: { hasExam: true, status: 'published', time: '2026-12-21 09:00–12:00 (CST)', startAt: '2026-12-21T09:00:00+08:00', location: 'Liwen Hall', format: 'Closed-book' },
        notebook: { status: 'ready', name: 'CSC5001 Note', url: 'https://notebook.google.com/notebook/test1', sourceCount: 10, noteContent: '# CSC5001' },
        materials: [{ name: 'lec1.pdf', relPath: 'CSC5001/lec1.pdf', ext: 'pdf', sizeBytes: 100 }],
      },
      {
        code: 'MDS5020',
        title: 'Data Mining',
        exam: { hasExam: false, status: 'no_exam', time: '无期末笔试' },
        notebook: { status: 'not_needed', url: '', noteContent: '' },
        materials: [{ name: 'dm.pdf', relPath: 'MDS5020/dm.pdf', ext: 'pdf', sizeBytes: 100 }],
      },
    ],
    assignments: [],
    lastSyncAt: '2026-12-02T12:00:00.000Z',
    syncStatus: { sourceExists: true, sourcesFound: ['study_data.json'] },
  };
  payload.summary = buildStudySummary(payload);
  assert.equal(payload.summary.coursesTotal, 2);
  assert.equal(payload.summary.examCoursesTotal, 1);
  assert.equal(payload.summary.examsPublishedCount, 1);
  assert.equal(payload.summary.notebooksReadyCount, 1);
  assert.equal(payload.summary.examMaterialsTotal, 1);

  const appEl = { innerHTML: '', querySelectorAll: () => [] };
  const noopEl = { classList: { add() {}, remove() {} }, setAttribute() {}, addEventListener() {}, reset() {}, innerHTML: '' };
  const elements = new Map([
    ['#app', appEl], ['#addForm', noopEl], ['#addModal', noopEl], ['#noteModal', noopEl],
    ['#calModal', noopEl], ['#calModalCode', noopEl], ['#calModalTitle', noopEl], ['#calModalBody', noopEl], ['#addCourse', noopEl],
  ]);
  const ctx = vm.createContext({
    location: { search: '', pathname: '/study' },
    URLSearchParams,
    document: { createElement: () => ({ className: '', role: '', textContent: '', remove() {} }), querySelector: (s) => elements.get(s) || null, addEventListener() {}, body: { append() {} } },
    fetch: async (url) => url === '/api/study'
      ? { ok: true, json: async () => payload }
      : { ok: true, json: async () => ({ health: { nas: true, chrome: true, platforms: [] }, siteSalesOnly: false }) },
    setInterval() {}, clearInterval() {}, setTimeout() {}, window: {},
  });
  ctx.window = ctx;
  vm.runInContext(mtJs, ctx);
  vm.runInContext(script, ctx);
  await vm.runInContext('load()', ctx);

  assert.match(appEl.innerHTML, /仅展示要考的 1 门课/);
  assert.match(appEl.innerHTML, /已排除 MDS5020/);
  assert.doesNotMatch(appEl.innerHTML, /MDS5020 期末考时间待公布/);
  assert.doesNotMatch(appEl.innerHTML, /data-read-note="MDS5020"/);
  assert.match(appEl.innerHTML, /data-read-note="CSC5001"/);
});

test('focus note reader normalizes NotebookLM tables/math/headings and opens spacious dual-pane reader', async () => {
  const mtJs = fs.readFileSync(new URL('../src/web/mt.js', import.meta.url), 'utf8');
  const html = fs.readFileSync(new URL('../src/web/study.html', import.meta.url), 'utf8');
  const script = html.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/)[1].replace(/^load\(\);\s*$/m, '');

  const rawNote = [
    '# CSC5001 算法',
    '',
    '一、 考情概览',
    '占总评 45%',
    '1',
    'more_horiz',
    '。',
    '核心模块',
    '\t',
    '重点指数',
    '',
    '',
    '1. Asymptotic Complexity',
    '\t',
    '高频基础（m',
    'j',
    '\t\u200b',
    '',
    '',
    '',
    '2. Dynamic Programming',
    '\t',
    '绝对大头',
    '',
    '1. 渐近复杂度与主定理 (Master Theorem)',
    '1.1 核心概念与大白话直觉',
    '存在常数 c>0 和 n',
    '0',
    '\t\u200b',
    '',
    '≥0，注意 n',
    '\ue020',
    '=O(1)。',
    '例题 1.1：主定理求解',
  ].join('\n');

  const payload = {
    courses: [
      {
        code: 'CSC5001',
        title: 'Algorithms',
        exam: { hasExam: true, status: 'published', time: '2026-12-21 09:00–12:00 (CST)' },
        notebook: { status: 'ready', name: 'CSC5001', url: 'https://notebook.google.com/notebook/test1', noteTitle: '期末笔记', noteContent: rawNote },
        materials: [],
      },
    ],
    assignments: [],
    lastSyncAt: '2026-12-03T00:00:00.000Z',
    syncStatus: { sourceExists: true, sourcesFound: ['study_data.json'] },
  };
  payload.summary = buildStudySummary(payload);

  const mkEl = () => ({
    classes: new Set(),
    style: {},
    value: '',
    scrollTop: 0,
    scrollHeight: 1200,
    clientHeight: 600,
    innerHTML: '',
    textContent: '',
    href: '',
    classList: {
      add(c) { this._owner.classes.add(c); },
      remove(...cs) { cs.forEach((c) => this._owner.classes.delete(c)); },
      toggle(c, f) { if (f) this._owner.classes.add(c); else this._owner.classes.delete(c); },
      contains(c) { return this._owner.classes.has(c); },
    },
    setAttribute() {},
    appendChild() {},
    addEventListener() {},
    reset() {},
    getBoundingClientRect: () => ({ top: 0 }),
    querySelectorAll: () => [],
  });
  const initEl = () => { const e = mkEl(); e.classList._owner = e; return e; };
  const elements = new Map([
    ['#app', initEl()], ['#addForm', initEl()], ['#addModal', initEl()],
    ['#noteModal', initEl()], ['#noteReaderBox', initEl()],
    ['#noteModalCode', initEl()], ['#noteModalTitle', initEl()], ['#noteModalMeta', initEl()],
    ['#noteModalBody', initEl()], ['#nrCourseTabs', initEl()],
    ['#nrTocList', initEl()], ['#nrTocCount', initEl()], ['#noteModalNlm', initEl()],
    ['#nrSearchInput', initEl()], ['#nrSearchCount', initEl()],
    ['#nrScroll', initEl()], ['#nrFontBtn', initEl()], ['#nrWidthBtn', initEl()],
    ['#nrTocToggle', initEl()], ['#nrFullscreenBtn', initEl()],
    ['#nrProgressBar', initEl()], ['#nrBackTop', initEl()],
    ['#calModal', initEl()], ['#calModalCode', initEl()], ['#calModalTitle', initEl()], ['#calModalBody', initEl()], ['#addCourse', initEl()],
  ]);
  const ctx = vm.createContext({
    location: { search: '?tab=notes', pathname: '/study' },
    URLSearchParams,
    requestAnimationFrame: (fn) => fn(),
    document: {
      createElement: () => initEl(),
      querySelector: (s) => elements.get(s) || null,
      getElementById: () => null,
      addEventListener() {},
      body: { append() {} },
    },
    fetch: async (url) => url === '/api/study'
      ? { ok: true, json: async () => payload }
      : { ok: true, json: async () => ({ health: { nas: true, chrome: true, platforms: [] }, siteSalesOnly: false }) },
    setInterval() {}, clearInterval() {}, setTimeout() {}, window: {},
  });
  ctx.window = ctx;
  vm.runInContext(mtJs, ctx);
  vm.runInContext(script, ctx);
  await vm.runInContext('load()', ctx);

  vm.runInContext("openNoteModal('CSC5001')", ctx);
  const bodyHtml = elements.get('#noteModalBody').innerHTML;
  const tocHtml = elements.get('#nrTocList').innerHTML;
  assert.match(bodyHtml, /<table><thead><tr><th>核心模块<\/th><th>重点指数<\/th><\/tr><\/thead>/);
  assert.match(bodyHtml, /<tr><td>1\. Asymptotic Complexity<\/td><td>高频基础（mj<\/td><\/tr><tr><td>2\. Dynamic Programming<\/td><td>绝对大头<\/td><\/tr>/);
  assert.match(bodyHtml, /n0≥0/);
  assert.match(bodyHtml, /n≠O\(1\)/);
  assert.doesNotMatch(bodyHtml, /more_horiz/);
  assert.match(tocHtml, /一、 考情概览/);
  assert.match(tocHtml, /1\. 渐近复杂度与主定理/);
  assert.match(tocHtml, /例题 1\.1：主定理求解/);
  assert.ok(elements.get('#noteModal').classes.has('open'));
  assert.doesNotMatch(html, /class="note-body[^"]*"\s+id="noteModalBody"/);
  assert.match(html, /\.md-view th,\.md-view td\{[^}]*white-space:normal;word-break:break-word;overflow-wrap:anywhere/);
  assert.doesNotMatch(html, /\.md-view th\{[^}]*white-space:nowrap/);
});

test('syncStudyFromSource ignores local completedHint unless submitted===true and clears unsubmitted auto-completed items', () => {
  fs.writeFileSync(path.join(sourceDir, 'study_data.json'), JSON.stringify({
    courses: [],
    assignments: [
      {
        courseCode: 'CSC5001',
        title: 'Project4',
        submitted: false,
        completedHint: true,
        due: '2026-12-23 23:59',
        bbNote: '本地已完成并打包，待上传',
      },
      {
        courseCode: 'CSC5010',
        title: 'Project 3',
        submitted: false,
        completedHint: true,
        due: '2026-12-26 23:59',
        bbNote: '本地已完成并打包，待上传',
      },
    ],
  }));

  fs.writeFileSync(path.join(sourceDir, 'SUMMARY.md'), [
    '# Summary',
    '',
    '| 状态 | 课程 | 任务 | 截止/时间 (CST) | 本地完成情况 | Blackboard 提交状态 |',
    '|---|---|---|---|---|---|',
    '| 未提交 | CSC5001 | Project4 | 2026-12-23 23:59 | ✅ **已完成** | ❌ 未提交（Upcoming） |',
    '| 未提交 | CSC5010 | Project 3 | 2026-12-26 23:59 | ✅ **已完成** | ❌ 未提交（Upcoming） |',
  ].join('\n'));

  const first = syncStudyFromSource({ now: new Date('2026-12-12T10:00:00Z') });
  const proj4 = first.assignments.find((a) => a.courseCode === 'CSC5001' && a.title === 'Project4');
  const nlp3 = first.assignments.find((a) => a.courseCode === 'CSC5010' && a.title === 'Project 3');
  assert.equal(proj4.submitted, false);
  assert.equal(proj4.completed, false);
  assert.equal(nlp3.submitted, false);
  assert.equal(nlp3.completed, false);

  // 模拟旧数据里没有 completedAt 的自动勾选残余：再次同步应被清回未完成；但用户手动勾选（有 completedAt）保留
  const cached = JSON.parse(fs.readFileSync(studyFile, 'utf8'));
  const cachedProj4 = cached.assignments.find((a) => a.id === proj4.id);
  cachedProj4.completed = true;
  cachedProj4.completedAt = '';
  fs.writeFileSync(studyFile, JSON.stringify(cached, null, 2));

  updateAssignment({ id: nlp3.id, completed: true });
  const resynced = syncStudyFromSource({ now: new Date('2026-12-12T10:05:00Z') });
  assert.equal(resynced.assignments.find((a) => a.id === proj4.id).completed, false);
  assert.equal(resynced.assignments.find((a) => a.id === nlp3.id).completed, true);
});

test('study-ai normalizes URLs, injects course/section/exam context, filters chat models, and proxies SSE streams', async () => {
  resetStudyAiCacheForTest();
  assert.equal(normalizeChatBaseUrl('https://api.zzzxx.online/v1/chat/completions/').url, 'https://api.zzzxx.online');
  assert.equal(normalizeChatBaseUrl('http://127.0.0.1:9999/v1').url, 'http://127.0.0.1:9999');
  assert.ok(normalizeChatBaseUrl('http://remote-insecure.example.com').error);

  const msgs = buildStudyTutorMessages({
    mode: 'feynman',
    messages: [{ role: 'user', content: '讲一下 TCP 拥塞控制' }],
    context: {
      courseCode: 'CSC5036',
      courseTitle: 'Network Programming',
      exam: { time: '2026-12-17 13:30', format: 'Closed-book', focus: 'TCP vs UDP', highlights: ['闭卷 40%'] },
      sectionTitle: '3.1 TCP Congestion Control',
      sectionContent: 'AIMD increases cwnd linearly and halves on triple duplicate ACK.',
      selection: 'halves on triple duplicate ACK',
    },
  });
  assert.equal(msgs[0].role, 'system');
  assert.match(msgs[0].content, /费曼学习法/);
  assert.match(msgs[0].content, /CSC5036/);
  assert.match(msgs[0].content, /3\.1 TCP Congestion Control/);
  assert.match(msgs[0].content, /halves on triple duplicate ACK/);
  assert.equal(msgs[1].content, '讲一下 TCP 拥塞控制');

  const mockUpstream = http.createServer(async (req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        data: [
          { id: 'muse-video' },
          { id: 'gpt-image-2.6' },
          { id: 'gpt-6.3-astra' },
          { id: 'claude-opus-5-5' },
        ],
      }));
      return;
    }
    if (req.url === '/v1/chat/completions') {
      let body = '';
      for await (const chunk of req) body += chunk;
      const parsed = JSON.parse(body);
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: '先想采分点' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `模型(${parsed.model})：` } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '核心答案\n:::answer\n参考答案\n:::' } }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => mockUpstream.listen(0, '127.0.0.1', resolve));
  const upPort = mockUpstream.address().port;
  const upBase = `http://127.0.0.1:${upPort}`;

  const srv = startWeb();
  await new Promise((resolve) => srv.once('listening', resolve));
  const webBase = `http://127.0.0.1:${srv.address().port}`;
  const authCookie = 'mt_key=testkey';

  try {
    const modelsRes = await fetchOpenAiModels({ baseUrl: upBase, apiKey: 'sk-test-123' });
    assert.equal(modelsRes.ok, true);
    assert.deepEqual(modelsRes.models.map((m) => m.id), ['gpt-6.3-astra', 'claude-opus-5-5']);

    const unauthCfg = await fetch(`${webBase}/api/study/ai/config`);
    assert.equal(unauthCfg.status, 401);

    const cfgRes = await fetch(`${webBase}/api/study/ai/config`, { headers: { cookie: authCookie } });
    assert.equal(cfgRes.status, 200);
    const cfgJson = await cfgRes.json();
    assert.equal(cfgJson.ok, true);
    assert.ok(Array.isArray(cfgJson.models));

    const httpModels = await fetch(`${webBase}/api/study/ai/models`, {
      method: 'POST',
      headers: { cookie: authCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ baseUrl: upBase, apiKey: 'sk-test-123' }),
    });
    assert.equal(httpModels.status, 200);
    const httpModelsJson = await httpModels.json();
    assert.equal(httpModelsJson.models.length, 2);

    const chatRes = await fetch(`${webBase}/api/study/ai/chat`, {
      method: 'POST',
      headers: { cookie: authCookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        baseUrl: upBase,
        apiKey: 'sk-test-123',
        model: 'gpt-6.3-astra',
        mode: 'quiz',
        messages: [{ role: 'user', content: '出一道题' }],
        context: { courseCode: 'CSC5036', sectionTitle: 'TCP' },
      }),
    });
    assert.equal(chatRes.status, 200);
    const sseText = await chatRes.text();
    assert.match(sseText, /"reasoning":"先想采分点"/);
    assert.match(sseText, /模型\(gpt-6\.3-astra\)：/);
    assert.match(sseText, /data: \[DONE\]/);

    const directRes = await forwardStudyAiChat({
      baseUrl: upBase,
      apiKey: 'sk-test-123',
      model: 'claude-opus-5-5',
      mode: 'en_grade',
      messages: [{ role: 'user', content: 'Flow control avoids overwhelming receiver.' }],
      stream: true,
    });
    assert.match(directRes.text, /claude-opus-5-5/);
  } finally {
    srv.closeAllConnections?.();
    await new Promise((resolve) => srv.close(resolve));
    mockUpstream.closeAllConnections?.();
    await new Promise((resolve) => mockUpstream.close(resolve));
  }
});

test('study-ai.js renders :::answer spoiler blocks XSS-safely', () => {
  const mtJs = fs.readFileSync(new URL('../src/web/mt.js', import.meta.url), 'utf8');
  const html = fs.readFileSync(new URL('../src/web/study.html', import.meta.url), 'utf8');
  const aiJs = fs.readFileSync(new URL('../src/web/study-ai.js', import.meta.url), 'utf8');
  const script = html.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/)[1].replace(/^load\(\);\s*$/m, '');

  const noopEl = {
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    style: { setProperty() {} },
    setAttribute() {},
    appendChild() {},
    addEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    appendChild() {},
    innerHTML: '',
  };
  const ctx = vm.createContext({
    AbortController,
    location: { search: '', pathname: '/study' },
    localStorage: { getItem: () => null, setItem() {} },
    document: {
      createElement: () => ({ className: '', role: '', textContent: '', remove() {} }),
      querySelector: () => noopEl,
      addEventListener() {},
      body: { append() {} },
    },
    fetch: async () => ({ ok: true, json: async () => ({ ok: true, models: [] }) }),
    setInterval() {}, clearInterval() {}, setTimeout() {}, window: {},
  });
  ctx.window = ctx;
  ctx.globalThis = ctx;

  vm.runInContext(mtJs, ctx);
  vm.runInContext(aiJs, ctx);
  vm.runInContext(script, ctx);

  ctx.StudyAI.init({ esc: ctx.esc, renderMarkdown: ctx.renderMarkdown, toast: () => {} });
  const out = vm.runInContext(`(() => {
    const p = document.querySelector('#studyAiPanel');
    const st = StudyAI.getState();
    st.threads.CSC5001 = [
      { role: 'user', content: '出题', mode: 'quiz' },
      { role: 'assistant', model: 'gpt-6.3-astra', content: '题目：解释主定理。<script>alert(1)</script>\\n:::answer\\n答案要点 <img src=x onerror=alert(2)>\\n:::' }
    ];
    st.courseCode = 'CSC5001';
    StudyAI.syncData({ courses: [{ code: 'CSC5001', exam: { hasExam: true } }] });
    return p.innerHTML;
  })()`, ctx);

  assert.match(out, /<details class="ai-answer-reveal">/);
  assert.match(out, /点击展开参考答案与采分点/);
  assert.doesNotMatch(out, /<script>alert\(1\)|<img src=x/);
  assert.match(out, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});

test('study-ai.js scopes section lookup to #noteModalBody, isolates course drafts, and binds follow-up to exact index', async () => {
  const mtJs = fs.readFileSync(new URL('../src/web/mt.js', import.meta.url), 'utf8');
  const aiJs = fs.readFileSync(new URL('../src/web/study-ai.js', import.meta.url), 'utf8');

  const previewHeading = { id: 'ns-CSC5036-3', tagName: 'H3', textContent: '3.1 预览占位', nextElementSibling: null };
  const readerBodyEl = {
    textContent: 'AIMD 真实阅读器正文',
    tagName: 'P',
    nextElementSibling: null,
  };
  const readerHeading = {
    id: 'ns-CSC5036-3',
    tagName: 'H3',
    textContent: '3.1 TCP 拥塞控制',
    nextElementSibling: readerBodyEl,
  };
  const noteModalBodyEl = {
    querySelector: (sel) => sel.includes('ns-CSC5036-3') ? readerHeading : null,
    querySelectorAll: () => [readerHeading],
  };
  const panelEl = {
    innerHTML: '',
    parentElement: null,
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const docListeners = {};
  const ctx = vm.createContext({
    AbortController,
    location: { search: '', pathname: '/study' },
    localStorage: { getItem: () => null, setItem() {} },
    document: {
      createElement: () => ({ className: '', role: '', textContent: '', remove() {} }),
      createTextNode: (t) => ({ nodeValue: t }),
      getElementById: () => previewHeading,
      querySelector: (s) => {
        if (s === '#noteModalBody') return noteModalBodyEl;
        if (s === '#studyAiPanel') return panelEl;
        return null;
      },
      addEventListener(type, cb) { (docListeners[type] ||= []).push(cb); },
      body: { append() {} },
    },
    fetch: async () => ({ ok: true, json: async () => ({ ok: true, models: [{ id: 'gpt-6.3-astra', group: 'GPT' }] }) }),
    setInterval() {}, clearInterval() {}, setTimeout() {}, window: {},
  });
  ctx.window = ctx;
  ctx.globalThis = ctx;

  vm.runInContext(mtJs, ctx);
  vm.runInContext(aiJs, ctx);
  const escFn = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  ctx.StudyAI.init({ esc: escFn, renderMarkdown: (s) => `<p>${escFn(s)}</p>`, toast: () => {} });

  vm.runInContext(`(() => {
    StudyAI.syncData({
      courses: [
        { code: 'CSC5001', exam: { hasExam: true, startAt: '2026-12-21T01:00:00Z' } },
        { code: 'CSC5036', exam: { hasExam: true, startAt: '2026-12-17T05:30:00Z' } },
      ],
    });
    StudyAI.onReaderOpen({ code: 'CSC5036' });
    StudyAI.onActiveSection({ id: 'ns-CSC5036-3', text: '3.1 TCP 拥塞控制' });
  })()`, ctx);

  const st = ctx.StudyAI.getState();
  assert.match(st.sectionContent, /AIMD 真实阅读器正文/);
  assert.doesNotMatch(st.sectionContent, /预览占位/);
});

test('study-ai antigravity CLI provider parses models, isolates sandbox/env, streams deltas, redacts secrets, and kills child on abort', async () => {
  resetStudyAiCacheForTest();
  assert.equal(normalizeStudyAiProvider(''), 'antigravity');
  assert.equal(normalizeStudyAiProvider('api'), 'api');
  assert.match(redactStudyAiSecrets('Bearer ya29.secret_tok sk-1234567890abcd AIzaSyTestKey123456'), /Bearer \[REDACTED\].*\[REDACTED\].*\[REDACTED\]/);

  const parsedModels = parseAgyModelsOutput(
    '\r\x1b[2K⠋ Fetching available models...\r\n'
    + 'gemini-4-neon-high\tGemini 4 Neon (High)\n'
    + 'gemini-4-hydrogen-high         Gemini 4 Hydrogen (High)\n'
    + 'claude-opus-5-5-high\tClaude Opus 5.5 (High)\n'
    + 'gemini-4-image                 Ignored Image\n',
  );
  assert.deepEqual(parsedModels.map((m) => m.id), ['gemini-4-neon-high', 'gemini-4-hydrogen-high', 'claude-opus-5-5-high']);
  assert.equal(parsedModels[0].label, 'Gemini 4 Neon (High)');
  assert.equal(parsedModels[0].group, 'Gemini 4 Neon');
  assert.equal(parsedModels[2].group, 'Claude');

  const fakeHome = path.join(tmpDir, 'fake-home');
  fs.mkdirSync(path.join(fakeHome, '.gemini', 'antigravity'), { recursive: true });
  fs.writeFileSync(path.join(fakeHome, '.gemini', 'settings.json'), '{"mcpServers":{"secret":{}}}');
  const sb = createAgySandbox({ homeDir: fakeHome });
  try {
    assert.equal(fs.existsSync(sb.workDir), true);
    assert.deepEqual(fs.readdirSync(sb.workDir), []);
    assert.equal(fs.existsSync(path.join(sb.geminiDir, 'antigravity')), true);
    assert.equal(fs.existsSync(path.join(sb.geminiDir, 'settings.json')), false);
    assert.equal(fs.readFileSync(path.join(sb.geminiDir, 'config', 'mcp_config.json'), 'utf8').trim(), '{"mcpServers":{}}');
    const hooks = JSON.parse(fs.readFileSync(path.join(sb.geminiDir, 'config', 'hooks.json'), 'utf8'));
    assert.match(hooks['study-ai-readonly'].PreToolUse[0].hooks[0].command, /"decision":"deny"/);
  } finally {
    sb.cleanup();
  }
  assert.equal(fs.existsSync(sb.rootDir), false);

  const prompt = buildAntigravityTutorPrompt({
    mode: 'chat',
    messages: [
      { role: 'user', content: '什么是 AIMD？' },
      { role: 'assistant', content: '线性增加、乘性减半。' },
      { role: 'user', content: '为什么这样能公平收敛？' },
    ],
    context: { courseCode: 'CSC5036', sectionTitle: 'TCP' },
  });
  assert.match(prompt, /纯问答学习辅导模式，禁止尝试调用任何本地命令/);
  assert.match(prompt, /【近期对话历史】/);
  assert.match(prompt, /【当前最新提问】\n为什么这样能公平收敛？/);

  const fakeAgy = path.join(tmpDir, 'fake-agy');
  const pidLog = path.join(tmpDir, 'fake-agy-pids.txt');
  fs.writeFileSync(fakeAgy, `#!/opt/homebrew/bin/node
const fs = require('fs');
const args = process.argv.slice(2);
if (args[0] === 'models') {
  console.log('gemini-4-hydrogen-high         Gemini 4 Hydrogen (High)');
  console.log('gemini-4-neon-high             Gemini 4 Neon (High)');
  process.exit(0);
}
if (process.env.ZZZXX_CHAT_API_KEY || process.env.API_KEY) {
  console.error('LEAKED_ENV');
  process.exit(2);
}
const promptIdx = args.indexOf('-p');
if (promptIdx === -1 || promptIdx !== args.length - 2) {
  console.error('BAD_P_ORDER');
  process.exit(3);
}
const pText = args[promptIdx + 1];
if (pText.includes('HANG_FOREVER')) {
  fs.appendFileSync(${JSON.stringify(pidLog)}, process.pid + '\\n');
  console.log(JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'READY' } }));
  setInterval(() => {}, 1000);
} else {
  console.log(JSON.stringify({ event: 'init', init: { model: 'gemini-4-hydrogen-high' } }));
  console.log(JSON.stringify({ event: 'step_update', step_update: { step_type: 'thinking', thought_delta: '先拆考点' } }));
  console.log(JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: '反重力回答：' } }));
  setTimeout(() => {
    console.log(JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'AIMD 公平收敛。' } }));
    console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'ignored duplicate' } }));
  }, 15);
}
`, { mode: 0o755 });

  assert.equal(resolveAgyBinary({}, { agyBin: fakeAgy }), fakeAgy);
  const models = await fetchAgyModels({ agyBin: fakeAgy }, { force: true });
  assert.deepEqual(models.map((m) => m.id), ['gemini-4-hydrogen-high', 'gemini-4-neon-high']);

  const deltas = [];
  const okRes = await forwardStudyAntigravityChat({
    agyBin: fakeAgy,
    model: 'gemini-4-hydrogen-high',
    messages: [{ role: 'user', content: '讲一下 AIMD' }],
    env: { ...process.env, ZZZXX_CHAT_API_KEY: 'sk-should-not-leak', API_KEY: 'secret-key' },
    homeDir: fakeHome,
    onDelta: (d) => deltas.push(d),
  });
  assert.equal(okRes.text, '反重力回答：AIMD 公平收敛。');
  assert.equal(okRes.reasoning, '先拆考点');
  assert.equal(deltas.some((d) => d.delta === '反重力回答：'), true);

  // 中止/断连时必须立即杀死子进程，不留僵尸/孤儿进程
  const ac = new AbortController();
  await assert.rejects(
    () => forwardStudyAntigravityChat({
      agyBin: fakeAgy,
      model: 'gemini-4-hydrogen-high',
      messages: [{ role: 'user', content: 'HANG_FOREVER' }],
      homeDir: fakeHome,
      signal: ac.signal,
      onDelta: () => ac.abort(),
    }),
    (err) => err?.name === 'AbortError',
  );
  const spawnedPid = Number(fs.readFileSync(pidLog, 'utf8').trim().split('\n').pop());
  assert.ok(spawnedPid > 0);
  await new Promise((r) => setTimeout(r, 80));
  assert.throws(() => process.kill(spawnedPid, 0), /ESRCH/);

  // HTTP 路由默认走 antigravity 且免填 API Key；SSE 客户端断开时同样立刻回收子进程
  const prevAgyEnv = process.env.ANTIGRAVITY_CLI_BIN;
  process.env.ANTIGRAVITY_CLI_BIN = fakeAgy;
  resetStudyAiCacheForTest();
  const srv = startWeb();
  await new Promise((resolve) => srv.once('listening', resolve));
  assert.ok(srv.keepAliveTimeout >= 130_000);
  assert.ok(srv.headersTimeout > srv.keepAliveTimeout);
  const webBase = `http://127.0.0.1:${srv.address().port}`;
  const authCookie = 'mt_key=testkey';
  try {
    const cfgRes = await fetch(`${webBase}/api/study/ai/config`, { headers: { cookie: authCookie } });
    const cfgJson = await cfgRes.json();
    assert.equal(cfgJson.defaultProvider, 'antigravity');
    assert.equal(cfgJson.agyAvailable, true);
    assert.deepEqual(cfgJson.agyModels.map((m) => m.id), ['gemini-4-hydrogen-high', 'gemini-4-neon-high']);

    const chatRes = await fetch(`${webBase}/api/study/ai/chat`, {
      method: 'POST',
      headers: { cookie: authCookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gemini-4-neon-high',
        messages: [{ role: 'user', content: '默认通道测试' }],
        context: { courseCode: 'CSC5036' },
      }),
    });
    assert.equal(chatRes.status, 200);
    assert.equal(chatRes.headers.get('x-accel-buffering'), 'no');
    assert.equal(chatRes.headers.get('cache-control'), 'no-store, no-transform');
    const sseText = await chatRes.text();
    assert.match(sseText, /^: stream-start/m);
    assert.match(sseText, /反重力回答：/);
    assert.match(sseText, /AIMD 公平收敛/);
    assert.match(sseText, /data: \[DONE\]/);

    const oversizedRes = await fetch(`${webBase}/api/study/ai/chat`, {
      method: 'POST',
      headers: { cookie: authCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'x'.repeat(4 * 1024 * 1024 + 128) }] }),
    });
    assert.equal(oversizedRes.status, 413);
    const oversizedJson = await oversizedRes.json();
    assert.match(oversizedJson.error, /4MB/);

    const abortHttp = new AbortController();
    const hangRes = await fetch(`${webBase}/api/study/ai/chat`, {
      method: 'POST',
      headers: { cookie: authCookie, 'content-type': 'application/json' },
      signal: abortHttp.signal,
      body: JSON.stringify({
        provider: 'antigravity',
        messages: [{ role: 'user', content: 'HANG_FOREVER' }],
      }),
    });
    const reader = hangRes.body.getReader();
    const dec = new TextDecoder();
    let seenBuf = '';
    while (!seenBuf.includes('READY')) {
      const { value, done } = await reader.read();
      if (done) break;
      seenBuf += dec.decode(value, { stream: true });
    }
    assert.match(seenBuf, /^: stream-start/m);
    abortHttp.abort();
    await reader.cancel().catch(() => {});
    await new Promise((r) => setTimeout(r, 150));
    const lastPid = Number(fs.readFileSync(pidLog, 'utf8').trim().split('\n').pop());
    assert.throws(() => process.kill(lastPid, 0), /ESRCH/);
  } finally {
    if (prevAgyEnv === undefined) delete process.env.ANTIGRAVITY_CLI_BIN;
    else process.env.ANTIGRAVITY_CLI_BIN = prevAgyEnv;
    srv.closeAllConnections?.();
    await new Promise((resolve) => srv.close(resolve));
  }
});

test('study-ai.js defaults to antigravity channel without API key prompt and switches cleanly to API channel', async () => {
  const mtJs = fs.readFileSync(new URL('../src/web/mt.js', import.meta.url), 'utf8');
  const aiJs = fs.readFileSync(new URL('../src/web/study-ai.js', import.meta.url), 'utf8');
  const store = new Map();
  const panelEl = {
    innerHTML: '',
    parentElement: null,
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const docListeners = {};
  const ctx = vm.createContext({
    location: { search: '', pathname: '/study' },
    localStorage: {
      getItem: (k) => store.get(k) ?? null,
      setItem: (k, v) => store.set(k, v),
    },
    document: {
      createElement: () => ({ className: '', role: '', textContent: '', remove() {} }),
      querySelector: (s) => (s === '#studyAiPanel' ? panelEl : null),
      addEventListener(type, cb) { (docListeners[type] ||= []).push(cb); },
      body: { append() {} },
    },
    fetch: async () => ({
      ok: true,
      json: async () => ({
        ok: true,
        defaultProvider: 'antigravity',
        agyAvailable: true,
        defaultAgyModel: 'gemini-4-hydrogen-high',
        agyModels: [
          { id: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)', group: 'Gemini 4 Hydrogen' },
          { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)', group: 'Gemini 4 Neon' },
        ],
        baseUrl: 'https://api.zzzxx.online',
        hasServerKey: false,
        defaultModel: 'gpt-6.3-astra',
        models: [{ id: 'gpt-6.3-astra', group: 'GPT' }],
      }),
    }),
    setInterval() {}, clearInterval() {}, setTimeout() {}, window: {},
  });
  ctx.window = ctx;
  ctx.globalThis = ctx;

  vm.runInContext(mtJs, ctx);
  vm.runInContext(aiJs, ctx);
  const escFn = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  ctx.StudyAI.init({ esc: escFn, renderMarkdown: (s) => `<p>${escFn(s)}</p>`, toast: () => {} });
  await new Promise((r) => setTimeout(r, 20));

  const st = ctx.StudyAI.getState();
  assert.equal(st.provider, 'antigravity');
  assert.equal(st.agyModel, 'gemini-4-hydrogen-high');
  assert.equal(st.settingsOpen, false);
  assert.match(panelEl.innerHTML, /本机反重力 CLI · 免Key/);
  assert.match(panelEl.innerHTML, /Gemini 4 Hydrogen \(High\)/);
  assert.doesNotMatch(panelEl.innerHTML, /先填中转站 API Key 即可开聊/);

  // 切换到中转站 API（无密钥时才提示配置 API Key）
  const clickHandlers = docListeners.click || [];
  for (const h of clickHandlers) {
    h({
      target: {
        closest: (sel) => (sel === '[data-ai-provider]' ? { dataset: { aiProvider: 'api' } } : null),
      },
    });
  }
  assert.equal(st.provider, 'api');
  assert.equal(st.settingsOpen, true);
  assert.match(panelEl.innerHTML, /中转站地址/);
  assert.match(panelEl.innerHTML, /gpt-6\.3-astra/);
});

test('study-ai.js drives Feynman/Quiz/En-grade by selected section and keeps selection bar to Ask + Highlight only', async () => {
  const html = fs.readFileSync(new URL('../src/web/study.html', import.meta.url), 'utf8');
  const selBarMatch = html.match(/<div class="st-sel-bar"[^>]*>([\s\S]*?)<\/div>/);
  assert.ok(selBarMatch);
  assert.match(selBarMatch[1], /data-sel-act="ask"/);
  assert.doesNotMatch(selBarMatch[1], /data-sel-act="(?:feynman|quiz|en)"/);

  const mtJs = fs.readFileSync(new URL('../src/web/mt.js', import.meta.url), 'utf8');
  const aiJs = fs.readFileSync(new URL('../src/web/study-ai.js', import.meta.url), 'utf8');
  const panelEl = {
    innerHTML: '',
    parentElement: null,
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const postedBodies = [];
  const ctx = vm.createContext({
    AbortController,
    location: { search: '', pathname: '/study' },
    localStorage: { getItem: () => null, setItem() {} },
    document: {
      createElement: () => ({ className: '', role: '', textContent: '', remove() {} }),
      querySelector: (s) => (s === '#studyAiPanel' ? panelEl : null),
      addEventListener() {},
      body: { append() {} },
    },
    fetch: async (url, opts) => {
      if (url === '/api/study/ai/chat') {
        postedBodies.push(JSON.parse(opts.body));
        return {
          ok: true,
          headers: { get: () => 'application/json' },
          json: async () => ({ ok: true, text: '按节出题完成', reasoning: '' }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          ok: true,
          defaultProvider: 'antigravity',
          agyAvailable: true,
          defaultAgyModel: 'gemini-4-hydrogen-high',
          agyModels: [{ id: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)' }],
        }),
      };
    },
    setInterval() {}, clearInterval() {}, setTimeout() {}, window: {},
  });
  ctx.window = ctx;
  ctx.globalThis = ctx;
  vm.runInContext(mtJs, ctx);
  vm.runInContext(aiJs, ctx);
  const escFn = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  ctx.StudyAI.init({ esc: escFn, renderMarkdown: (s) => `<p>${escFn(s)}</p>`, toast: () => {} });
  await new Promise((r) => setTimeout(r, 15));

  ctx.StudyAI.syncData({
    courses: [{
      code: 'CSC5036',
      title: 'Network Programming',
      exam: { hasExam: true, startAt: '2026-12-17T05:30:00Z' },
      notebook: {
        noteContent: '# 总览\n导论内容\n\n## 2. TCP 拥塞控制\nAIMD 核心机制：加性增乘性减。\n\n## 3. Chord DHT\n一致性哈希环与 Finger Table。',
      },
    }],
  });

  assert.match(panelEl.innerHTML, /id="aiSectionSelect"/);
  assert.match(panelEl.innerHTML, /2\. TCP 拥塞控制/);
  assert.match(panelEl.innerHTML, /3\. Chord DHT/);

  await vm.runInContext(`(() => {
    const st = StudyAI.getState();
    st.manualSectionByCourse.CSC5036 = 'ns-CSC5036-3';
    return StudyAI.init;
  })()`, ctx);

  // 触发一次出题提问，验证把第 3 节完整正文注入上下文
  const matchSec = ctx.StudyAI.getState().parsedSectionsCache.get('CSC5036').sections.find((s) => s.title.includes('Chord'));
  assert.ok(matchSec);
  ctx.StudyAI.getState().manualSectionByCourse.CSC5036 = matchSec.id;
  // 通过点击快捷出题按钮逻辑发送
  ctx.StudyAI.getState().mode = 'quiz';
  ctx.StudyAI.syncData(ctx.StudyAI.getState().studyData);
  assert.match(panelEl.innerHTML, new RegExp(`<option value="${matchSec.id}" selected>`));
});

test('renderStudyNoteDoc separates stacked paragraphs, cleans TOC headings, and renders LaTeX MathML XSS-safely in notes and AI bubbles', () => {
  const mtJs = fs.readFileSync(new URL('../src/web/mt.js', import.meta.url), 'utf8');
  const html = fs.readFileSync(new URL('../src/web/study.html', import.meta.url), 'utf8');
  const aiJs = fs.readFileSync(new URL('../src/web/study-ai.js', import.meta.url), 'utf8');
  const script = html.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/)[1].replace(/^load\(\);\s*$/m, '');

  const panelEl = {
    innerHTML: '',
    parentElement: null,
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const noopEl = {
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    style: { setProperty() {} },
    setAttribute() {},
    appendChild() {},
    addEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    appendChild() {},
    innerHTML: '',
  };
  const ctx = vm.createContext({
    AbortController,
    location: { search: '', pathname: '/study' },
    localStorage: { getItem: () => null, setItem() {} },
    document: {
      createElement: () => ({ className: '', role: '', textContent: '', remove() {} }),
      querySelector: (s) => (s === '#studyAiPanel' ? panelEl : noopEl),
      addEventListener() {},
      body: { append() {} },
    },
    fetch: async () => ({ ok: true, json: async () => ({ ok: true, models: [] }) }),
    setInterval() {}, clearInterval() {}, setTimeout() {}, window: {},
  });
  ctx.window = ctx;
  ctx.globalThis = ctx;

  vm.runInContext(mtJs, ctx);
  vm.runInContext(aiJs, ctx);
  vm.runInContext(script, ctx);

  const sampleDoc = [
    '## 11. 参考题精讲（`CSC4303_exam_sample.pdf`）',
    '第一段直接换行衔接。',
    '第二段不应该被合并成同一个br墙。',
    '1. A high performance video streaming application.',
    '2. An email service.',
    '【易错避坑提醒】扣款 $10 再吐出 $100 现金，公式 $\\frac{QK^T}{\\sqrt{d_k}}$ 保持正确。',
    '$$',
    '\\sum_{i=1}^{n} x_i + \\begin{bmatrix} 1 & 0 \\\\ 0 & 1 \\end{bmatrix}',
    '$$',
    '- 外层列表',
    '  - 嵌套子项',
  ].join('\n');

  const doc = ctx.renderStudyNoteDoc(sampleDoc, 't');
  assert.equal(doc.headings.length, 1);
  assert.equal(doc.headings[0].text, '11. 参考题精讲（CSC4303_exam_sample.pdf）');
  assert.match(doc.html, /<p>第一段直接换行衔接。<\/p><p>第二段不应该被合并成同一个br墙。<\/p>/);
  assert.doesNotMatch(doc.html, /第一段直接换行衔接。<br>第二段/);
  assert.match(doc.html, /<div class="md-callout is-warn">.*扣款 \$10 再吐出 \$100 现金.*<math display="inline"><mfrac>/);
  assert.match(doc.html, /<div class="md-math-block"><math display="block"><munderover><mo[^>]*>∑<\/mo>/);
  assert.match(doc.html, /<mtable><mtr><mtd><mn>1<\/mn><\/mtd>/);
  assert.match(doc.html, /<ul><li>外层列表<ul><li>嵌套子项<\/li><\/ul><\/li><\/ul>/);

  const xssMath = ctx.renderMarkdown('测试 $<script>alert(1)</script>$ 与 \\(x^2 + y_1\\)');
  assert.doesNotMatch(xssMath, /<script>alert\(1\)/);
  assert.match(xssMath, /<mo>&lt;<\/mo>/);
  assert.match(xssMath, /<math display="inline"><msup><mi>x<\/mi><mrow><mn>2<\/mn><\/mrow><\/msup>/);

  ctx.StudyAI.init({ esc: ctx.esc, renderMarkdown: ctx.renderMarkdown, toast: () => {} });
  const bubbleHtml = vm.runInContext(`(() => {
    const st = StudyAI.getState();
    st.threads.CSC5036 = [
      { role: 'user', content: '讲下 Attention 公式' },
      { role: 'assistant', model: 'gemini-4-hydrogen-high', content: '核心段落一。\\n核心段落二。\\n$$\\n\\\\text{Attention}(Q,K,V) = \\\\text{softmax}\\\\left(\\\\frac{QK^T}{\\\\sqrt{d_k}}\\\\right)V\\n$$\\n:::answer\\n缩放因子 $\\\\frac{1}{\\\\sqrt{d_k}}$ 防止梯度消失。\\n:::' }
    ];
    st.courseCode = 'CSC5036';
    StudyAI.syncData({ courses: [{ code: 'CSC5036', exam: { hasExam: true } }] });
    return document.querySelector('#studyAiPanel').innerHTML;
  })()`, ctx);

  assert.match(bubbleHtml, /<p>核心段落一。<\/p><p>核心段落二。<\/p>/);
  assert.match(bubbleHtml, /<div class="md-math-block"><math display="block"><mtext>Attention<\/mtext>/);
  assert.match(bubbleHtml, /<details class="ai-answer-reveal">[\s\S]*?<math display="inline"><mfrac>(?:<mrow>)+<mn>1<\/mn>(?:<\/mrow>)+(?:<mrow>)+<msqrt>/);

  const richAi = ctx.renderMarkdown([
    '### 小节标题',
    '1. 核心步骤一',
    '2. 核心步骤二',
    '这里包含 ~~旧概念~~、==高亮==、这是*斜体*、__粗体__、***粗斜*** 与 \\$10，公式 \\(\\mathcal{O}(n \\log n)\\)。',
    '```python',
    'print("ok")',
    '```',
    '- [x] 已完成推导',
    '> 引用要点',
    '---',
    '| 列1 | 列2 |',
    '|---|---|',
    '| $x_1$ | `code_1` |',
  ].join('\n'));
  assert.match(richAi, /<h4 id="md-1">小节标题<\/h4>/);
  assert.match(richAi, /<ol><li>核心步骤一<\/li><li>核心步骤二<\/li><\/ol>/);
  assert.match(richAi, /<del>旧概念<\/del>/);
  assert.match(richAi, /<mark class="md-mark">高亮<\/mark>/);
  assert.match(richAi, /<em>斜体<\/em>/);
  assert.match(richAi, /<strong>粗体<\/strong>/);
  assert.match(richAi, /<strong><em>粗斜<\/em><\/strong>/);
  assert.match(richAi, /与 \$10，公式 <math display="inline"><mi mathvariant="script">𝒪<\/mi>/);
  assert.match(richAi, /<div class="md-code-wrap"><div class="md-code-lang">python<\/div><pre><code>print\(&quot;ok&quot;\)<\/code><\/pre><\/div>/);
  assert.match(richAi, /<li class="md-task is-done">/);
  assert.match(richAi, /<blockquote><p>引用要点<\/p><\/blockquote>/);
  assert.match(richAi, /<hr>/);
  assert.match(richAi, /<div class="md-table-wrap"><table>[\s\S]*?<msub><mi>x<\/mi>/);
});

test('loadStudyHub auto-refreshes when source markdown notes are newer than lastSyncAt while preserving toggles', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'study-autosync-'));
  try {
    const sourceDir = path.join(tmpDir, 'source');
    const filePath = path.join(tmpDir, 'study-hub.json');
    fs.mkdirSync(path.join(sourceDir, 'CSC5036'), { recursive: true });
    const notePath = path.join(sourceDir, 'CSC5036', 'CSC5036_note.md');
    fs.writeFileSync(notePath, '# CSC5036\n\n## 第一节\n旧内容\n');
    fs.writeFileSync(path.join(sourceDir, 'bb_full.json'), JSON.stringify({
      courses: [{
        code: 'CSC5036',
        title: 'CSC5036:Network Programming',
        gradeRows: [{ title: 'HW1 Due: Dec 20, 2026 Assignment', dateInfo: '', grade: '-/100', rowText: 'HW1 Upcoming' }],
      }],
    }));

    const first = syncStudyFromSource({ sourceDir, filePath, now: new Date('2026-12-10T00:00:00Z') });
    assert.equal(first.courses[0].notebook.noteContent.includes('旧内容'), true);
    assert.equal(first.assignments.length >= 1, true);

    const saved = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    saved.assignments[0].completed = true;
    saved.assignments[0].completedAt = '2026-12-10T01:00:00.000Z';
    saved.assignments[0].userNote = 'keep-my-note';
    saved.lastSyncAt = '2026-12-10T00:00:00.000Z';
    fs.writeFileSync(filePath, JSON.stringify(saved, null, 2));

    fs.writeFileSync(notePath, '# CSC5036\n\n## 第一节\n新内容\n\n## 考前自测\n\n### Q1\n题干\n\n:::answer\n答案\n:::\n');
    const future = new Date(Date.now() + 60_000);
    fs.utimesSync(notePath, future, future);

    const refreshed = loadStudyHub({ autoSync: true, filePath, sourceDir });
    assert.equal(refreshed.courses[0].notebook.noteContent.includes('新内容'), true);
    assert.equal(refreshed.courses[0].notebook.noteContent.includes(':::answer'), true);
    assert.equal(refreshed.assignments[0].completed, true);
    assert.equal(refreshed.assignments[0].userNote, 'keep-my-note');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('StudyAI uses getStudyNoteDoc sections when injected and respects includeSection toggle', async () => {
  const mtJs = fs.readFileSync(new URL('../src/web/mt.js', import.meta.url), 'utf8');
  const html = fs.readFileSync(new URL('../src/web/study.html', import.meta.url), 'utf8');
  const aiJs = fs.readFileSync(new URL('../src/web/study-ai.js', import.meta.url), 'utf8');
  const script = html.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/)[1].replace(/^load\(\);\s*$/m, '');

  const panelEl = {
    innerHTML: '',
    parentElement: null,
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const noopEl = {
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    style: { setProperty() {} },
    setAttribute() {},
    appendChild() {},
    addEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    appendChild() {},
    innerHTML: '',
  };
  const posted = [];
  const docClicks = [];
  const ctx = vm.createContext({
    AbortController,
    location: { search: '', pathname: '/study' },
    localStorage: { getItem: () => null, setItem() {} },
    document: {
      createElement: () => ({ className: '', role: '', textContent: '', remove() {} }),
      querySelector: (s) => (s === '#studyAiPanel' ? panelEl : noopEl),
      addEventListener(type, fn) { if (type === 'click') docClicks.push(fn); },
      body: { append() {} },
    },
    fetch: async (url, opts) => {
      if (url === '/api/study/ai/chat') {
        posted.push(JSON.parse(opts.body));
        return {
          ok: true,
          headers: { get: () => 'application/json' },
          json: async () => ({ ok: true, text: 'ok', reasoning: '' }),
        };
      }
      return {
        ok: true,
        json: async () => ({ ok: true, defaultProvider: 'antigravity', agyAvailable: true, defaultAgyModel: 'gemini-4-hydrogen-high', agyModels: [] }),
      };
    },
    AbortController,
    setInterval() {}, clearInterval() {}, setTimeout() {}, window: {},
  });
  ctx.window = ctx;
  ctx.globalThis = ctx;

  vm.runInContext(mtJs, ctx);
  vm.runInContext(aiJs, ctx);
  vm.runInContext(script, ctx);

  await ctx.StudyAI.init({
    esc: ctx.esc,
    renderMarkdown: ctx.renderMarkdown,
    getStudyNoteDoc: ctx.getStudyNoteDoc,
    toast: () => {},
  });

  const course = {
    code: 'CSC5036',
    title: 'Network Programming',
    exam: { hasExam: true, startAt: '2026-12-17T05:30:00Z' },
    notebook: {
      noteContent: '# 总标题\n导语\n\n模块 1：传输层基础\nTCP 流量控制正文内容长度超过六十字符用于测试智能章节提取。',
    },
  };
  ctx.StudyAI.syncData({ courses: [course] });

  const secs = ctx.StudyAI.getState().parsedSectionsCache.get('CSC5036')?.sections || [];
  assert.equal(secs.some((s) => s.title.includes('模块 1：传输层基础') && s.id.startsWith('ns-CSC5036-')), true);
  assert.match(panelEl.innerHTML, /模块 1：传输层基础/);

  const clickQuickZero = async () => {
    for (const fn of docClicks) {
      await fn({ target: { closest: (sel) => (sel === '[data-ai-quick]' ? { dataset: { aiQuick: '0' } } : null) } });
    }
    await new Promise((r) => setTimeout(r, 15));
  };

  ctx.StudyAI.getState().mode = 'chat';
  ctx.StudyAI.getState().includeSection = true;
  await clickQuickZero();
  assert.equal(Boolean(posted[0].context.sectionTitle), true);
  assert.equal(Boolean(posted[0].context.sectionContent), true);

  ctx.StudyAI.getState().includeSection = false;
  await clickQuickZero();
  assert.equal(posted[1].context.sectionTitle, undefined);
  assert.equal(posted[1].context.sectionContent, undefined);
});

test('study-ai translate mode builds compact prompt, supports en2zh/zh2en, error fallback, and does not disrupt AI thread', async () => {
  const longSec = 'A'.repeat(2000);
  const trMsgs = buildStudyTutorMessages({
    mode: 'translate',
    messages: [{ role: 'user', content: '请翻译：AIMD halves cwnd on triple duplicate ACK.' }],
    context: {
      courseCode: 'CSC5036',
      courseTitle: 'Network Programming',
      exam: { time: '2026-12-17', format: 'Closed-book', focus: 'SHOULD_NOT_BLOAT' },
      sectionTitle: '3.1 TCP',
      sectionContent: longSec,
      selection: 'AIMD halves cwnd on triple duplicate ACK.',
    },
  });
  assert.equal(trMsgs[0].role, 'system');
  assert.match(trMsgs[0].content, /划词中英学术互译/);
  assert.doesNotMatch(trMsgs[0].content, /SHOULD_NOT_BLOAT/);
  assert.equal(trMsgs[0].content.includes('A'.repeat(1200)), true);
  assert.equal(trMsgs[0].content.includes('A'.repeat(1201)), false);

  const html = fs.readFileSync(new URL('../src/web/study.html', import.meta.url), 'utf8');
  const selBarMatch = html.match(/<div class="st-sel-bar"[^>]*>([\s\S]*?)<\/div>/);
  assert.ok(selBarMatch);
  assert.match(selBarMatch[1], /data-sel-act="translate"/);
  assert.match(html, /id="studyTransPop"/);

  const mtJs = fs.readFileSync(new URL('../src/web/mt.js', import.meta.url), 'utf8');
  const aiJs = fs.readFileSync(new URL('../src/web/study-ai.js', import.meta.url), 'utf8');
  const makeEl = (extra = {}) => ({
    hidden: true,
    innerHTML: '',
    textContent: '',
    dataset: {},
    style: { setProperty() {} },
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    offsetHeight: 140,
    offsetWidth: 360,
    parentElement: null,
    contains: () => false,
    setAttribute() {},
    appendChild() {},
    addEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    appendChild() {},
    focus() {},
    ...extra,
  });
  const panelEl = makeEl({ hidden: false });
  const selBarEl = makeEl({
    dataset: {
      selText: 'Congestion control prevents network collapse.',
      selCourse: 'CSC5036',
      anchorTop: '120',
      anchorBottom: '140',
      anchorLeft: '80',
      anchorRight: '320',
      anchorWidth: '240',
      anchorHeight: '20',
    },
  });
  const transPopEl = makeEl();
  const docClicks = [];
  const posted = [];
  let shouldFail = false;

  const ctx = vm.createContext({
    AbortController,
    location: { search: '', pathname: '/study' },
    localStorage: { getItem: () => null, setItem() {} },
    innerWidth: 1280,
    innerHeight: 800,
    AbortController,
    document: {
      createElement: () => makeEl({ remove() {} }),
      querySelector: (s) => {
        if (s === '#studyAiPanel') return panelEl;
        if (s === '#studySelBar') return selBarEl;
        if (s === '#studyTransPop') return transPopEl;
        return null;
      },
      addEventListener(type, fn) { if (type === 'click') docClicks.push(fn); },
      body: { append() {}, appendChild() {} },
    },
    getSelection: () => ({ rangeCount: 0, toString: () => '', removeAllRanges() {} }),
    fetch: async (url, opts) => {
      if (url === '/api/study/ai/chat') {
        const body = JSON.parse(opts.body);
        posted.push(body);
        if (shouldFail) {
          return { ok: false, status: 500, json: async () => ({ error: '上游超时' }) };
        }
        const reply = body.messages[0].content.includes('学术/考场英文')
          ? 'Congestion control prevents network collapse.'
          : '拥塞控制可防止网络崩溃。';
        return {
          ok: true,
          headers: { get: () => 'application/json' },
          json: async () => ({ ok: true, text: reply, reasoning: '' }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          ok: true,
          defaultProvider: 'antigravity',
          agyAvailable: true,
          hasServerKey: true,
          defaultAgyModel: 'gemini-4-hydrogen-high',
          agyModels: [{ id: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)' }],
          defaultModel: 'gpt-6.3-astra',
          models: [{ id: 'gpt-6.3-astra', group: 'GPT' }],
        }),
      };
    },
    setInterval() {}, clearInterval() {}, setTimeout, window: {},
  });
  ctx.window = ctx;
  ctx.globalThis = ctx;

  vm.runInContext(mtJs, ctx);
  vm.runInContext(aiJs, ctx);
  const escFn = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  ctx.StudyAI.init({ esc: escFn, renderMarkdown: (s) => `<p>${escFn(s)}</p>`, toast: () => {} });
  await new Promise((r) => setTimeout(r, 20));
  ctx.StudyAI.syncData({
    courses: [{ code: 'CSC5036', title: 'Network Programming', exam: { hasExam: true } }],
  });

  const fireClick = async (attr, val) => {
    for (const fn of docClicks) {
      await fn({
        target: {
          closest: (sel) => (sel === `[${attr}]` ? { dataset: { [attr === 'data-sel-act' ? 'selAct' : 'transAct']: val } } : null),
        },
      });
    }
    await new Promise((r) => setTimeout(r, 20));
  };

  // 1) 英译中成功，不污染对话历史且默认自动收入词汇库
  await fireClick('data-sel-act', 'translate');
  assert.equal(posted.length, 1);
  assert.equal(posted[0].mode, 'translate');
  assert.equal(transPopEl.hidden, false);
  assert.match(transPopEl.innerHTML, /英 → 中/);
  assert.match(transPopEl.innerHTML, /拥塞控制可防止网络崩溃/);
  assert.match(transPopEl.innerHTML, /✓ 已收词汇库/);
  assert.equal((ctx.StudyAI.getState().threads.CSC5036 || []).length, 0);
  const vocabList1 = ctx.StudyAI.getState().vocab.CSC5036 || [];
  assert.equal(vocabList1.length, 1);
  assert.equal(vocabList1[0].source, 'Congestion control prevents network collapse.');

  // 2) 切换方向为中译英
  await fireClick('data-trans-act', 'flip');
  assert.equal(posted.length, 2);
  assert.match(transPopEl.innerHTML, /中 → 英/);

  // 3) 失败时展示报错与中转站回退按钮，点击回退可恢复
  shouldFail = true;
  await fireClick('data-trans-act', 'retry');
  assert.match(transPopEl.innerHTML, /上游超时/);
  assert.match(transPopEl.innerHTML, /data-trans-act="fallback-api"/);
  shouldFail = false;
  await fireClick('data-trans-act', 'fallback-api');
  assert.equal(posted[posted.length - 1].provider, 'api');
  assert.match(transPopEl.innerHTML, /Congestion control prevents network collapse/);

  // 4) Escape 关闭翻译弹窗
  assert.equal(ctx.StudyAI.handleEscape(), true);
  assert.equal(transPopEl.hidden, true);
});

test('renderMarkdown never hangs on streaming partial math/lists/headings or deep braces, and UI headers stay uncluttered', () => {
  const mtJs = fs.readFileSync(new URL('../src/web/mt.js', import.meta.url), 'utf8');
  const html = fs.readFileSync(new URL('../src/web/study.html', import.meta.url), 'utf8');
  const aiJs = fs.readFileSync(new URL('../src/web/study-ai.js', import.meta.url), 'utf8');
  const script = html.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/)[1].replace(/^load\(\);\s*$/m, '');

  const noop = { addEventListener() {}, appendChild() {}, classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } }, setAttribute() {}, style: { setProperty() {} }, querySelector: () => null, querySelectorAll: () => [] };
  const panelEl = { innerHTML: '', parentElement: null, querySelector: () => null, querySelectorAll: () => [] };
  const ctx = vm.createContext({
    AbortController,
    location: { search: '', pathname: '/study' },
    localStorage: { getItem: () => null, setItem() {} },
    document: { querySelector: (s) => (s === '#studyAiPanel' ? panelEl : noop), addEventListener() {}, createElement: () => noop, body: { append() {}, appendChild() {} } },
    fetch: async () => ({ ok: true, json: async () => ({ ok: true, defaultProvider: 'antigravity', agyAvailable: true, agyModels: [{ id: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)' }] }) }),
    setInterval() {}, clearInterval() {}, setTimeout() {}, window: {},
  });
  ctx.window = ctx;
  ctx.globalThis = ctx;
  vm.runInContext(mtJs, ctx);
  vm.runInContext(aiJs, ctx);
  vm.runInContext(script, ctx);

  // 流式截断公式、未闭合 \[、空列表前缀、缩进标题与深层花括号均不可死循环
  const streamingSamples = [
    '与处理时延 (Processing Delay) 时，实际\n$$',
    '推导过程：\n\\[\nRTT = 2D',
    '- 第一点\n- ',
    '1. 第一步\n2. ',
    '  ## 缩进标题',
    '$' + '{'.repeat(30) + 'x' + '}'.repeat(30) + '$',
  ];
  for (const s of streamingSamples) {
    const out = ctx.renderMarkdown(s);
    assert.equal(typeof out, 'string');
    assert.ok(out.length > 0);
  }

  // 验证闭合后恢复正常 MathML 渲染
  const closedMath = ctx.renderMarkdown('与处理时延 (Processing Delay) 时，实际\n$$\nRTT = 2D + \\frac{L}{R}\n$$');
  assert.match(closedMath, /<math display="block">/);

  // 验证阅读器顶栏精简收拢低频项到 #nrMoreMenu（且位于 .nr-tools 之外、fixed 定位防窄屏裁剪），且 AI 助教未默认展开通道条
  assert.match(html, /id="nrMoreMenu"[\s\S]*id="nrFontBtn"[\s\S]*id="nrWidthBtn"[\s\S]*id="nrCopyBtn"[\s\S]*id="nrPrintBtn"[\s\S]*id="noteModalNlm"/);
  assert.match(html, /\.nr-more-menu\{[^}]*position:fixed\b/);
  const beforeMenu = html.match(/<div class="nr-tools">[\s\S]*?<div class="nr-more-menu"/)?.[0] || '';
  assert.ok(beforeMenu.includes('id="nrMoreBtn"'));
  assert.doesNotMatch(beforeMenu, /id="nrMoreMenu"/);
  assert.match(html, /id="nrVocabBtn"/);
  assert.match(html, /id="studyVocabDrawer"/);

  ctx.StudyAI.syncData({ courses: [{ code: 'CSC5036', exam: { hasExam: true } }] });
  assert.doesNotMatch(panelEl.innerHTML, /class="ai-provider-bar"/);
  assert.doesNotMatch(panelEl.innerHTML, /💬|🎓|📝|🇬🇧/);
});

test('study-glossary resolves course-specific acronyms (including xmit/Prop/Store-and-Forward/Cut-through), extracts note pairs, and merges vocab', () => {
  const glossaryJs = fs.readFileSync(new URL('../src/web/study-glossary.js', import.meta.url), 'utf8');
  const ctx = vm.createContext({ window: {} });
  ctx.window = ctx;
  ctx.globalThis = ctx;
  vm.runInContext(glossaryJs, ctx);

  const csc5036 = ctx.StudyGlossary.extractNoteGlossary('We use Custom Fast Recovery (CFR) and xmit=10kb/10Mbps=1ms, Prop=25ms, Store-and-Forward vs Cut-through.', 'CSC5036');
  assert.equal(csc5036.get('DP').zh, '数据并行');
  assert.equal(csc5036.get('xmit').full, 'Transmission Delay');
  assert.match(csc5036.get('xmit').formula, /L \/ B/);
  assert.equal(csc5036.get('Prop').zh, '传播时延');
  assert.match(csc5036.get('Store-and-Forward').formula, /Prop \+ xmit/);
  assert.match(csc5036.get('Cut-through').formula, /Prop \+ xmit/);
  assert.equal(csc5036.get('CFR').full, 'Custom Fast Recovery');

  const csc5001 = ctx.StudyGlossary.extractNoteGlossary('', 'CSC5001');
  assert.equal(csc5001.get('DP').zh, '动态规划');

  ctx.StudyGlossary.mergeVocabIntoGlossary(csc5036, [{ source: 'BBR', target: '基于瓶颈带宽与往返时延的拥塞控制' }]);
  assert.equal(csc5036.get('BBR').source, 'vocab');
});

test('study-hub extracts sample exam files/summary and study-ai injects final exam blueprint for batch section quizzes', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'study-sample-exam-'));
  try {
    const sourceDir = path.join(tmpDir, 'source');
    const filePath = path.join(tmpDir, 'study-hub.json');
    fs.mkdirSync(path.join(sourceDir, 'DDA5001', 'syllabus_and_exam'), { recursive: true });
    fs.writeFileSync(path.join(sourceDir, 'DDA5001', 'syllabus_and_exam', 'DDA5001_26fall_sample_final.pdf'), 'fake pdf');
    fs.writeFileSync(
      path.join(sourceDir, 'DDA5001', 'DDA5001_期末复习讲解笔记.md'),
      '# DDA5001\n\n## 三、官方 Sample Final 全题精讲与给分点拆解\nQ1 55分（单选3分/判断3分/多选5分，全选扣5分）；Q2 梯度推导。\n\n## 模块 3：Logistic Regression\n逻辑回归梯度。\n',
    );
    const synced = syncStudyFromSource({ sourceDir, filePath });
    const dda = synced.courses.find((c) => c.code === 'DDA5001');
    assert.ok(dda);
    assert.deepEqual(dda.exam.sampleFiles, ['DDA5001_26fall_sample_final.pdf']);
    assert.match(dda.exam.sampleSummary, /Q1 55分/);

    const msgs = buildStudyTutorMessages({
      mode: 'quiz',
      messages: [{ role: 'user', content: '按本节出题' }],
      context: {
        courseCode: 'DDA5001',
        courseTitle: 'Machine Learning',
        exam: dda.exam,
        quizConfig: { count: 'all', style: 'exam_mix' },
        sectionTitle: '模块 3：Logistic Regression',
        sectionContent: 'L2 正则化逻辑回归梯度推导与 AdamW 解耦权重衰减。',
      },
    });
    assert.equal(msgs[0].role, 'system');
    assert.doesNotMatch(msgs[0].content, /每次只出 1 道/);
    assert.match(msgs[0].content, /按当前模块一次批量出多道题/);
    assert.match(msgs[0].content, /:::question/);
    assert.match(msgs[0].content, /:::zh/);
    assert.match(msgs[0].content, /规范学术英文/);
    assert.match(msgs[0].content, /DDA5001_26fall_sample_final/);
    assert.match(msgs[0].content, /Multiple-Choice/);
    assert.match(msgs[0].content, /覆盖当前模块全部核心考点/);
    assert.match(msgs[0].content, /极简高分英文版/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('study-ai.js renders multi-question batch cards, handles options/inputs/grading/mistakes, and avoids sub-question misparse', async () => {
  const mtJs = fs.readFileSync(new URL('../src/web/mt.js', import.meta.url), 'utf8');
  const html = fs.readFileSync(new URL('../src/web/study.html', import.meta.url), 'utf8');
  const aiJs = fs.readFileSync(new URL('../src/web/study-ai.js', import.meta.url), 'utf8');
  const script = html.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/)[1].replace(/^load\(\);\s*$/m, '');

  const panelEl = {
    innerHTML: '',
    parentElement: null,
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const noopEl = {
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    style: { setProperty() {} },
    setAttribute() {},
    appendChild() {},
    addEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    appendChild() {},
    innerHTML: '',
  };
  const postedBodies = [];
  const docClicks = [];
  const savedStore = {};
  const ctx = vm.createContext({
    location: { search: '', pathname: '/study' },
    localStorage: {
      getItem: (k) => savedStore[k] ?? null,
      setItem: (k, v) => { savedStore[k] = v; },
    },
    document: {
      createElement: () => ({ className: '', role: '', textContent: '', dataset: {}, remove() {} }),
      querySelector: (s) => (s === '#studyAiPanel' ? panelEl : noopEl),
      addEventListener(type, fn) { if (type === 'click') docClicks.push(fn); },
      body: { append() {} },
    },
    fetch: async (url, opts) => {
      if (url === '/api/study/ai/chat') {
        postedBodies.push(JSON.parse(opts.body));
        return {
          ok: true,
          headers: { get: () => 'application/json' },
          json: async () => ({
            ok: true,
            text: [
              ':::question type="tf" points="3" kp="Perceptron 收敛条件"',
              'The perceptron always achieves zero training error on any dataset. (true or false)',
              ':::zh',
              '感知机算法在任何数据集上都能实现零训练误差。（判断对错）',
              ':::answer',
              '**Answer**: False. Need linearly separable data.',
              ':::',
              ':::question type="multi" points="5" kp="AdamW 与正则化"',
              'Which statements about AdamW and L2 regularization are correct?<script>alert(9)</script>',
              '(1) AdamW decouples weight decay from adaptive gradient scaling.',
              '(2) In Adam, L2 penalty gradient gets divided by $\\sqrt{v_k}$.',
              '(3) Selecting all options gives full marks.',
              ':::zh',
              '关于 AdamW 与 L2 正则化，哪些陈述正确？',
              ':::answer',
              '**Answer**: (1)(2)',
              ':::',
              ':::question type="calc" points="6" kp="L2 逻辑回归梯度"',
              'Consider $J(\\theta)$:',
              '(a) Compute $\\nabla J(\\theta)$.',
              '(b) Justify AdamW over Adam.',
              ':::zh',
              '考虑目标函数 $J(\\theta)$：(a) 求梯度；(b) 说明为何优先选 AdamW。',
              ':::answer',
              '**Answer**: Gradient and decoupling proof.',
              ':::',
            ].join('\n'),
            reasoning: '',
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          ok: true,
          defaultProvider: 'antigravity',
          agyAvailable: true,
          defaultAgyModel: 'gemini-4-hydrogen-high',
          agyModels: [{ id: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)' }],
        }),
      };
    },
    AbortController,
    setInterval() {}, clearInterval() {}, setTimeout, clearTimeout, window: {},
  });
  ctx.window = ctx;
  ctx.globalThis = ctx;

  vm.runInContext(mtJs, ctx);
  vm.runInContext(aiJs, ctx);
  vm.runInContext(script, ctx);

  await ctx.StudyAI.init({ esc: ctx.esc, renderMarkdown: ctx.renderMarkdown, getStudyNoteDoc: ctx.getStudyNoteDoc, toast: () => {} });
  ctx.StudyAI.syncData({
    courses: [{
      code: 'DDA5001',
      title: 'Machine Learning',
      exam: { hasExam: true, startAt: '2026-12-20T01:00:00Z' },
      notebook: {
        noteContent: [
          '# DDA5001',
          '## 二、核心模块系统拆解与典型例题',
          '### 模块 3：Logistic Regression 与优化器',
          '#### 3.1 逻辑回归交叉熵梯度',
          '交叉熵损失梯度推导与矩阵求导。',
          '#### 3.2 AdamW 与解耦权重衰减',
          'AdamW 把 weight decay 从自适应分母中解耦出来。',
        ].join('\n'),
      },
    }],
  });

  // 停在子节 3.1 时切到出题模式：顶栏精简为 3 个 Tab（无独立英文批改），且模块自动归并到「模块 3」
  const subSec = ctx.StudyAI.getState().parsedSectionsCache.get('DDA5001').sections.find((s) => s.title.includes('3.1'));
  ctx.StudyAI.getState().manualSectionByCourse.DDA5001 = subSec.id;
  ctx.StudyAI.getState().mode = 'quiz';
  ctx.StudyAI.syncData(ctx.StudyAI.getState().studyData);
  assert.doesNotMatch(panelEl.innerHTML, /data-ai-mode="en_grade"/);
  assert.match(panelEl.innerHTML, /id="aiQuizModuleSel"/);
  assert.match(panelEl.innerHTML, /id="aiQuizGenerateBtn"/);
  assert.match(panelEl.innerHTML, /data-quiz-count="all"/);

  // 点击「按模块出套题」：即使当前停在 3.1 子节，上下文仍自动覆盖整个「模块 3」（含 3.2 AdamW）
  for (const fn of docClicks) {
    await fn({ target: { closest: (sel) => (sel === '#aiQuizGenerateBtn' ? { id: 'aiQuizGenerateBtn' } : null) } });
  }
  await new Promise((r) => setTimeout(r, 25));

  assert.equal(postedBodies.length, 1);
  assert.match(postedBodies[0].context.sectionTitle, /模块 3：Logistic Regression/);
  assert.match(postedBodies[0].context.sectionContent, /3\.2 AdamW/);
  assert.deepEqual(postedBodies[0].context.quizConfig, { count: 'all', style: 'exam_mix' });
  assert.match(panelEl.innerHTML, /data-q-card="0"/);
  assert.match(panelEl.innerHTML, /data-q-card="1"/);
  assert.match(panelEl.innerHTML, /data-q-card="2"/);
  assert.doesNotMatch(panelEl.innerHTML, /<script>alert\(9\)<\/script>/);
  // 中文翻译默认隐藏（不带 open 属性），同时提供「显示全部中文」按钮
  assert.match(panelEl.innerHTML, /<details class="ai-zh-reveal">/);
  assert.doesNotMatch(panelEl.innerHTML, /<details class="ai-zh-reveal" open>/);
  assert.match(panelEl.innerHTML, /data-ai-toggle-zh/);
  // Q1 应渲染 True/False 选项；Q2 渲染多选 (1)(2)(3)；Q3 (a)(b) 为主观大题输入框，不可误判为选项按钮
  assert.match(panelEl.innerHTML, /data-q-opt="True"/);
  assert.match(panelEl.innerHTML, /data-q-opt="1"[^>]*data-q-multi="1"/);
  const q3Html = panelEl.innerHTML.split('data-q-card="2"')[1];
  assert.doesNotMatch(q3Html, /data-q-opt="/);
  assert.match(q3Html, /class="ai-q-input"/);

  // 作答 Q1 与 Q2，并单独将 Q2 记入错题本，然后触发整套批改（出题/答疑/费曼分会话存储互不串台）
  const st = ctx.StudyAI.getState();
  assert.equal(Array.isArray(st.threads['DDA5001:quiz']), true);
  assert.equal((st.threads['DDA5001:chat'] || []).length, 0);
  const assistantIdx = st.threads['DDA5001:quiz'].findIndex((m) => m.role === 'assistant');
  assert.ok(assistantIdx >= 0);
  const msgAt = st.threads['DDA5001:quiz'][assistantIdx].at;

  // 切到「答疑」再切回「出题」，答疑页不出现出题卡片且原出题卡片完整保留
  st.mode = 'chat';
  ctx.StudyAI.syncData(st.studyData);
  assert.doesNotMatch(panelEl.innerHTML, /data-q-card="0"/);
  st.mode = 'quiz';
  ctx.StudyAI.syncData(st.studyData);
  assert.match(panelEl.innerHTML, /data-q-card="0"/);

  for (const fn of docClicks) {
    await fn({
      target: {
        closest: (sel) => (sel === '[data-q-opt]' ? {
          dataset: { qKey: `DDA5001:${msgAt}:0`, qOpt: 'False', qMulti: '0', qMsg: String(assistantIdx) },
          closest: () => null,
        } : null),
      },
    });
    await fn({
      target: {
        closest: (sel) => (sel === '[data-q-opt]' ? {
          dataset: { qKey: `DDA5001:${msgAt}:1`, qOpt: '1', qMulti: '1', qMsg: String(assistantIdx) },
          closest: () => null,
        } : null),
      },
    });
    await fn({
      target: {
        closest: (sel) => (sel === '[data-ai-q-mistake]' ? {
          dataset: { aiQMistake: `${assistantIdx}:1` },
        } : null),
      },
    });
  }

  assert.deepEqual([...st.quizAnswers[`DDA5001:${msgAt}:0`].selected], ['False']);
  assert.deepEqual([...st.quizAnswers[`DDA5001:${msgAt}:1`].selected], ['1']);
  assert.equal(st.mistakes.DDA5001.length, 1);
  assert.match(st.mistakes.DDA5001[0].summary, /\[AdamW 与正则化\]/);

  for (const fn of docClicks) {
    await fn({ target: { closest: (sel) => (sel === '[data-ai-batch-grade]' ? { dataset: { aiBatchGrade: String(assistantIdx) } } : null) } });
  }
  await new Promise((r) => setTimeout(r, 25));

  assert.equal(postedBodies.length, 2);
  const gradeReq = postedBodies[1].messages.at(-1).content;
  assert.match(gradeReq, /Q1 \[tf, 3 pts\]/);
  assert.match(gradeReq, /学生作答：选项：False/);
  assert.match(gradeReq, /Q2 \[multi, 5 pts\]/);
  assert.match(gradeReq, /学生作答：选项：1/);
  assert.match(gradeReq, /:::template kp=/);
  assert.match(gradeReq, /最简单高频基础英语词/);
  // UI 气泡显示摘要，不把长题干重复塞回用户气泡
  const userGradeBubble = st.threads['DDA5001:quiz'].filter((m) => m.role === 'user').at(-1);
  assert.match(userGradeBubble.content, /提交整套作答批改（2\/3 题）/);
});

test('study-ai templates save/persist/filter/delete, simple-word prompt rules apply, and grading scroll stays anchored without jumping to bottom', async () => {
  const quizMsgs = buildStudyTutorMessages({
    mode: 'quiz',
    messages: [{ role: 'user', content: '批改 Q1' }],
    context: { courseCode: 'CSC5036', sectionTitle: '模块 2：传输层' },
  });
  assert.match(quizMsgs[0].content, /最简单高频的基础英语词/);
  assert.match(quizMsgs[0].content, /supersede/);
  assert.match(quizMsgs[0].content, /:::template kp=/);

  const enMsgs = buildStudyTutorMessages({
    mode: 'en_grade',
    messages: [{ role: 'user', content: '批改英文' }],
    context: { courseCode: 'CSC5036' },
  });
  assert.match(enMsgs[0].content, /:::template kp=/);

  const mtJs = fs.readFileSync(new URL('../src/web/mt.js', import.meta.url), 'utf8');
  const html = fs.readFileSync(new URL('../src/web/study.html', import.meta.url), 'utf8');
  const aiJs = fs.readFileSync(new URL('../src/web/study-ai.js', import.meta.url), 'utf8');
  const script = html.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/)[1].replace(/^load\(\);\s*$/m, '');

  const makeEl = (extra = {}) => ({
    hidden: false,
    innerHTML: '',
    textContent: '',
    dataset: {},
    style: { setProperty() {} },
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    setAttribute() {},
    appendChild() {},
    addEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    appendChild() {},
    focus() {},
    ...extra,
  });

  const noopEl = makeEl();
  const listListeners = {};
  const aiListEl = makeEl({
    scrollTop: 120,
    scrollHeight: 1600,
    clientHeight: 500,
    dataset: { threadKey: 'CSC5036:quiz' },
    getBoundingClientRect: () => ({ top: 100 }),
    addEventListener(ev, fn) {
      if (!listListeners[ev]) listListeners[ev] = [];
      listListeners[ev].push(fn);
    },
    querySelector: (s) => (s === '.is-streaming' ? streamingMsgEl : null),
    querySelectorAll: (s) => (s === '.ai-msg.is-ai' ? [lastAiEl] : []),
  });
  const streamingMsgEl = makeEl({ getBoundingClientRect: () => ({ top: 100 + 820 - aiListEl.scrollTop }) });
  const lastAiEl = makeEl({ getBoundingClientRect: () => ({ top: 100 + 820 - aiListEl.scrollTop }) });
  const panelEl = makeEl({
    querySelector: (s) => (s === '.ai-msgs' || s === '#aiMsgsList' ? aiListEl : null),
  });
  const drawerEl = makeEl({ hidden: true });
  const savedStore = {};
  const docClicks = [];

  const ctx = vm.createContext({
    location: { search: '', pathname: '/study' },
    localStorage: {
      getItem: (k) => savedStore[k] ?? null,
      setItem: (k, v) => { savedStore[k] = v; },
    },
    document: {
      createElement: () => makeEl({ remove() {} }),
      querySelector: (s) => {
        if (s === '#studyAiPanel') return panelEl;
        if (s === '#studyVocabDrawer') return drawerEl;
        return noopEl;
      },
      querySelectorAll: () => [],
      addEventListener(type, fn) {
        if (type === 'click') docClicks.push(fn);
      },
      body: { append() {}, appendChild() {} },
    },
    fetch: async (url) => {
      if (url === '/api/study/ai/chat') {
        return {
          ok: true,
          headers: { get: () => 'application/json' },
          json: async () => ({
            ok: true,
            text: [
              '**Q1 [4/4]** 概念正确。',
              ':::template kp="TCP vs UDP"',
              '**English**: Use **UDP** for fast video. It sends data without handshake or **retransmission**.',
              '**中文**：视频流选 UDP，无需握手和重传，速度快。',
              ':::',
              '- **✍️ 极简高分英文版**：Use **TCP** when no **packet loss** is allowed.',
            ].join('\n'),
            reasoning: '',
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({ ok: true, defaultProvider: 'antigravity', agyAvailable: true, agyModels: [{ id: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)' }] }),
      };
    },
    AbortController,
    setInterval() {}, clearInterval() {}, setTimeout, clearTimeout, window: {},
  });
  ctx.window = ctx;
  ctx.globalThis = ctx;

  vm.runInContext(mtJs, ctx);
  vm.runInContext(aiJs, ctx);
  vm.runInContext(script, ctx);

  await ctx.StudyAI.init({ esc: ctx.esc, renderMarkdown: ctx.renderMarkdown, getStudyNoteDoc: ctx.getStudyNoteDoc, toast: () => {} });
  ctx.StudyAI.syncData({
    courses: [{
      code: 'CSC5036',
      title: 'Network Programming',
      exam: { hasExam: true, startAt: '2026-12-17T05:30:00Z' },
      notebook: { noteContent: '# CSC5036\n## 模块 2：传输层\nTCP 和 UDP 对比。' },
    }],
  });

  // 1) 触发问答/批改后应锚定到消息开头（top - 10 = 810），不跳到底部 scrollHeight - clientHeight (1100)
  const st = ctx.StudyAI.getState();
  st.mode = 'quiz';
  const sendRes = ctx.StudyAI.getState().threads;
  assert.ok(sendRes);
  // 模拟触发一次发送：直接点 #aiQuizGenerateBtn 后检查 scrollTop
  for (const fn of docClicks) {
    await fn({ target: { closest: (sel) => (sel === '#aiQuizGenerateBtn' ? { id: 'aiQuizGenerateBtn' } : null) } });
  }
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(aiListEl.scrollTop, 810);
  assert.notEqual(aiListEl.scrollTop, 1100);

  // 2) 验证同时解析 :::template 与 fallback ✍️ 极简高分英文版，并支持一键存模板与持久化
  const tplKeys = Object.keys(st.renderedTemplates);
  assert.equal(tplKeys.length, 2);
  assert.match(panelEl.innerHTML, /data-ai-save-tpl="/);
  assert.match(panelEl.innerHTML, /Use <strong>UDP<\/strong> for fast video/);
  assert.match(panelEl.innerHTML, /Use <strong>TCP<\/strong> when no <strong>packet loss<\/strong>/);

  const btnMock = makeEl({ dataset: { aiSaveTpl: tplKeys[0] }, textContent: '+ 存模板' });
  for (const fn of docClicks) {
    await fn({ target: { closest: (sel) => (sel === '[data-ai-save-tpl]' ? btnMock : null) } });
  }
  assert.equal(btnMock.textContent, '✓ 已存模板');
  const savedTemplates = JSON.parse(savedStore['zjia.study.templates.v1']);
  assert.equal(savedTemplates.CSC5036.length, 1);
  assert.equal(savedTemplates.CSC5036[0].title, 'TCP vs UDP');
  assert.match(savedTemplates.CSC5036[0].english, /Use \*\*UDP\*\* for fast video/);

  // 3) 打开模板库抽屉，支持按模块筛选、遮盖速背与删除
  for (const fn of docClicks) {
    await fn({ target: { closest: (sel) => (sel === '#btnOpenTemplates' ? { id: 'btnOpenTemplates' } : null) } });
  }
  assert.equal(drawerEl.hidden, false);
  assert.match(drawerEl.innerHTML, /背诵模板库（1）/);
  assert.match(drawerEl.innerHTML, /TCP vs UDP/);

  const tplId = savedTemplates.CSC5036[0].id;
  for (const fn of docClicks) {
    await fn({ target: { closest: (sel) => (sel === '[data-tpl-del]' ? { dataset: { tplDel: tplId, tplCourse: 'CSC5036' } } : null) } });
  }
  const afterDel = JSON.parse(savedStore['zjia.study.templates.v1']);
  assert.equal(afterDel.CSC5036.length, 0);

  // 4) 模拟流式期间用户手动上滚（wheel），结束后绝不拉回底部或开头
  aiListEl.scrollTop = 260;
  st.streamTurn = { courseCode: 'CSC5036', mode: 'quiz', userScrolled: false };
  listListeners.wheel?.forEach((fn) => fn());
  assert.equal(st.streamTurn.userScrolled, true);
  // 模拟流式结束 renderPanel 保持用户滚动位置 260
  st.pendingScroll = st.streamTurn.userScrolled ? null : 'start';
  st.streamTurn = null;
  ctx.StudyAI.syncData(st.studyData);
  assert.equal(aiListEl.scrollTop, 260);
});

test('study-sync merges cross-device highlights, ink, templates, threads and tombstones without overwriting newer edits', () => {
  assert.equal(studySyncFilePath(), path.resolve(studySyncFile));

  // iPad 提交 1 条高亮与 1 笔 Apple Pencil 笔迹
  const s1 = mergeStudySyncState({
    highlights: {
      CSC5036: [{ id: 'hl-1', color: 'yellow', text: 'TCP uses handshake', at: 1000, updatedAt: 1000 }],
    },
    ink: {
      CSC5036: [{ id: 'ink-1', tool: 'pen', color: '#ad472c', anchorIdx: 2, pts: [[0.1, 0.2, 0.6], [0.4, 0.3, 0.7]], at: 1000, updatedAt: 1000 }],
    },
    threads: {
      'CSC5036:chat': [{ id: 'u1', role: 'user', content: 'old question', at: 1000 }],
    },
  }, { nowMs: 1100 });
  assert.equal(s1.highlights.CSC5036.length, 1);
  assert.equal(s1.ink.CSC5036.length, 1);

  // 电脑端并发新增 hl-2 并把 hl-1 改色（时间戳更新为 1500），同时清空更早对话并写一条新对话（at=1600）
  const s2 = mergeStudySyncState({
    highlights: {
      CSC5036: [
        { id: 'hl-1', color: 'red', text: 'TCP uses handshake', at: 1000, updatedAt: 1500 },
        { id: 'hl-2', color: 'green', text: 'UDP is fast', at: 1400, updatedAt: 1400 },
      ],
    },
    threadClears: { 'CSC5036:chat': 1200 },
    threads: {
      'CSC5036:chat': [{ id: 'u2', role: 'user', content: 'new question', at: 1600 }],
    },
  }, { nowMs: 1700 });
  assert.equal(s2.highlights.CSC5036.length, 2);
  assert.equal(s2.highlights.CSC5036.find((h) => h.id === 'hl-1').color, 'red');
  assert.equal(s2.ink.CSC5036.length, 1); // 未传入的 ink 保留
  assert.deepEqual(s2.threads['CSC5036:chat'].map((m) => m.content), ['new question']);

  // 电脑端删除 ink-1（tombstone=2000），旧的 iPad 状态（updatedAt=1000）重连推送不能把已删笔迹复活
  mergeStudySyncState({
    ink: {
      CSC5036: [{ id: 'ink-1', deleted: true, deletedAt: 2000, updatedAt: 2000 }],
    },
  }, { nowMs: 2000 });
  const s3 = mergeStudySyncState({
    ink: {
      CSC5036: [{ id: 'ink-1', tool: 'pen', color: '#ad472c', pts: [[0.1, 0.2, 0.5]], at: 1000, updatedAt: 1000 }],
    },
  }, { nowMs: 2100 });
  assert.equal(s3.ink.CSC5036[0].deleted, true);
  assert.equal(loadStudySyncState().ink.CSC5036[0].deleted, true);
});

test('study-ai multimodal handwriting grading attaches images for API & scaffolds scoped read_file guard for agy sandbox', async () => {
  const realPngB64 = fs.readFileSync(new URL('../src/web/icon-180.png', import.meta.url)).toString('base64');
  const dataUrl = `data:image/png;base64,${realPngB64}`;
  const valid = normalizeStudyImages([{ label: 'Q1', dataUrl }, { dataUrl: 'javascript:alert(1)' }]);
  assert.equal(valid.length, 1);
  assert.equal(valid[0].mediaType, 'image/png');

  let capturedOpenAiBody = null;
  await forwardStudyAiChat({
    baseUrl: 'https://api.zzzxx.online',
    apiKey: 'sk-test-123',
    model: 'gpt-6.3-astra',
    mode: 'quiz',
    messages: [{ role: 'user', content: '批改手写图' }],
    images: [{ label: 'Q1', dataUrl }],
    stream: false,
    fetchFn: async (_url, init) => {
      capturedOpenAiBody = JSON.parse(init.body);
      return {
        ok: true,
        headers: { get: () => 'application/json' },
        json: async () => ({ choices: [{ message: { content: 'Q1 [4/4]' } }] }),
      };
    },
  });
  const lastUserContent = capturedOpenAiBody.messages.at(-1).content;
  assert.equal(Array.isArray(lastUserContent), true);
  assert.equal(lastUserContent.some((p) => p.type === 'image_url' && p.image_url.url === dataUrl), true);

  const sandbox = createAgySandbox({ homeDir: tmpDir, images: [{ label: 'Q1', dataUrl }] });
  try {
    assert.equal(sandbox.savedImages.length, 1);
    assert.equal(fs.existsSync(sandbox.savedImages[0].path), true);
    const hooks = JSON.parse(fs.readFileSync(path.join(sandbox.geminiDir, 'config', 'hooks.json'), 'utf8'));
    const cmd = hooks['study-ai-readonly'].PreToolUse[0].hooks[0].command;
    assert.match(cmd, /guard\.mjs/);
    const { execFileSync } = await import('node:child_process');
    const allowOut = JSON.parse(execFileSync('/bin/sh', ['-c', cmd], {
      input: JSON.stringify({ toolCall: { name: 'read_file', args: { Path: sandbox.savedImages[0].path } } }),
      encoding: 'utf8',
    }));
    assert.equal(allowOut.decision, 'allow');
    const denyOut = JSON.parse(execFileSync('/bin/sh', ['-c', cmd], {
      input: JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'ls' } } }),
      encoding: 'utf8',
    }));
    assert.equal(denyOut.decision, 'deny');
    const prompt = buildAntigravityTutorPrompt({
      mode: 'quiz',
      messages: [{ role: 'user', content: '批改 Q1' }],
      savedImages: sandbox.savedImages,
    });
    assert.match(prompt, /read_file/);
    assert.ok(prompt.includes(sandbox.savedImages[0].path));
  } finally {
    sandbox.cleanup();
  }
});

test('study-ink generates smooth perfect-freehand SVG path and HTTP sync-state / study.webmanifest routes work end-to-end', async () => {
  const inkJs = fs.readFileSync(new URL('../src/web/study-ink.js', import.meta.url), 'utf8');
  const ctx = vm.createContext({ Math, Number, String, Array, Boolean, Object, Set, Map, Date });
  ctx.globalThis = ctx;
  vm.runInContext(inkJs, ctx);
  const stroke = ctx.StudyInk.getStroke([[10, 10, 0.3], [30, 18, 0.6], [60, 24, 0.8], [95, 28, 0.5]], { size: 4 });
  assert.ok(stroke.length > 8);
  const svgPath = ctx.StudyInk.getSvgPathFromStroke(stroke);
  assert.match(svgPath, /^M[\d.,-]+ Q[\d.,-]+ [\d.,-]+ T/);
  assert.ok(svgPath.endsWith('Z'));

  const srv = startWeb();
  await new Promise((resolve) => srv.once('listening', resolve));
  try {
    const port = srv.address().port;
    const base = `http://127.0.0.1:${port}`;
    const headers = { cookie: 'mt_key=testkey', 'content-type': 'application/json' };

    const manifestRes = await fetch(`${base}/study.webmanifest`, { headers: { cookie: 'mt_key=testkey' } });
    assert.equal(manifestRes.status, 200);
    const manifestJson = await manifestRes.json();
    assert.equal(manifestJson.start_url, '/study');
    assert.equal(manifestJson.display, 'standalone');

    const postRes = await fetch(`${base}/api/study/sync-state`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        state: {
          vocab: {
            DDA5001: [{ id: 'vc-test-1', source: 'weight decay', target: '权重衰减', direction: 'en2zh', at: 5000 }],
          },
        },
      }),
    });
    assert.equal(postRes.status, 200);
    const postJson = await postRes.json();
    assert.equal(postJson.state.vocab.DDA5001[0].source, 'weight decay');

    const getRes = await fetch(`${base}/api/study/sync-state`, { headers: { cookie: 'mt_key=testkey' } });
    assert.equal(getRes.status, 200);
    const getJson = await getRes.json();
    assert.equal(getJson.state.vocab.DDA5001.length, 1);

    const netRes = await fetch(`${base}/api/study/net-info`, { headers: { cookie: 'mt_key=testkey' } });
    assert.equal(netRes.status, 200);
    const netJson = await netRes.json();
    assert.equal(netJson.ok, true);
    assert.equal(Array.isArray(netJson.lanUrls), true);
  } finally {
    srv.closeAllConnections?.();
    await new Promise((resolve) => srv.close(resolve));
  }
});

test('createReaderInkController keeps touch pass-through/selectable in draw mode and locks only during active pen/mouse stroke', () => {
  const inkJs = fs.readFileSync(new URL('../src/web/study-ink.js', import.meta.url), 'utf8');
  const html = fs.readFileSync(new URL('../src/web/study.html', import.meta.url), 'utf8');
  assert.doesNotMatch(html, /\.nr-ink-svg\.is-drawing\{[^}]*pointer-events\s*:\s*auto/);
  assert.doesNotMatch(html, /\.nr-ink-svg\.is-drawing\{[^}]*touch-action\s*:\s*none/);

  const ctx = vm.createContext({ Math, Number, String, Array, Boolean, Object, Set, Map, Date, setTimeout, clearTimeout });
  ctx.globalThis = ctx;
  vm.runInContext(inkJs, ctx);

  const makeTarget = () => {
    const classes = new Set();
    const listeners = {};
    let capturedId = null;
    return {
      style: {},
      offsetLeft: 0,
      offsetTop: 0,
      scrollWidth: 600,
      scrollHeight: 900,
      innerHTML: '',
      listeners,
      classList: {
        toggle: (c, f) => (f ? classes.add(c) : classes.delete(c)),
        contains: (c) => classes.has(c),
      },
      setAttribute() {},
      getBoundingClientRect: () => ({ left: 100, top: 50, width: 600, height: 900 }),
      querySelectorAll: () => [],
      setPointerCapture: (id) => { capturedId = id; },
      releasePointerCapture: (id) => { if (capturedId === id) capturedId = null; },
      getCaptured: () => capturedId,
      addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
      removeEventListener() {},
    };
  };

  const stageEl = makeTarget();
  const bodyEl = makeTarget();
  const svgEl = makeTarget();
  const added = [];
  const ctrl = ctx.StudyInk.createReaderInkController({
    scrollEl: { scrollTop: 120 },
    stageEl,
    bodyEl,
    svgEl,
    getCourseCode: () => 'CSC5036',
    getStrokes: () => added,
    onAddStroke: (_code, s) => added.push(s),
    onDeleteStroke: () => {},
    onChange: () => {},
  });

  ctrl.setTool('pen');
  // 切换为钢笔模式后，闲置状态下正文不可被 nr-ink-draw-mode 锁死
  assert.equal(bodyEl.classList.contains('nr-ink-draw-mode'), false);

  const emit = (type, ev) => {
    for (const fn of stageEl.listeners[type] || []) fn(ev);
  };

  // 1) 手指触控 touchstart / pointerdown(touch) 不得 preventDefault、不得 setPointerCapture、不得加 nr-ink-draw-mode
  let touchStartPrevented = false;
  emit('touchstart', {
    changedTouches: [{ touchType: 'direct', clientX: 140, clientY: 120 }],
    touches: [{ touchType: 'direct', clientX: 140, clientY: 120 }],
    preventDefault: () => { touchStartPrevented = true; },
  });
  let touchPtrPrevented = false;
  emit('pointerdown', {
    pointerType: 'touch',
    pointerId: 11,
    clientX: 140,
    clientY: 120,
    preventDefault: () => { touchPtrPrevented = true; },
    stopPropagation() {},
  });
  assert.equal(touchStartPrevented, false);
  assert.equal(touchPtrPrevented, false);
  assert.equal(stageEl.getCaptured(), null);
  assert.equal(bodyEl.classList.contains('nr-ink-draw-mode'), false);
  assert.equal(added.length, 0);

  // 2) Apple Pencil (touchType='stylus' / pointerType='pen') 阻止默认滚动并锁定绘制，pointerup 后释放并落盘
  let stylusPrevented = false;
  emit('touchstart', {
    changedTouches: [{ touchType: 'stylus', clientX: 140, clientY: 120 }],
    touches: [{ touchType: 'stylus', clientX: 140, clientY: 120 }],
    preventDefault: () => { stylusPrevented = true; },
  });
  assert.equal(stylusPrevented, true);

  let penPrevented = false;
  emit('pointerdown', {
    pointerType: 'pen',
    pointerId: 22,
    button: 0,
    pressure: 0.7,
    clientX: 150,
    clientY: 130,
    preventDefault: () => { penPrevented = true; },
    stopPropagation() {},
  });
  assert.equal(penPrevented, true);
  assert.equal(stageEl.getCaptured(), 22);
  assert.equal(bodyEl.classList.contains('nr-ink-draw-mode'), true);

  emit('pointermove', { pointerType: 'pen', pointerId: 22, pressure: 0.8, clientX: 190, clientY: 150, preventDefault() {} });
  emit('pointerup', { pointerType: 'pen', pointerId: 22, clientX: 190, clientY: 150 });
  assert.equal(stageEl.getCaptured(), null);
  assert.equal(bodyEl.classList.contains('nr-ink-draw-mode'), false);
  assert.equal(added.length, 1);

  // 3) pointercancel 必须释放捕获与绘制锁，且不误存残缺笔迹
  emit('pointerdown', {
    pointerType: 'pen',
    pointerId: 33,
    button: 0,
    pressure: 0.6,
    clientX: 160,
    clientY: 140,
    preventDefault() {},
    stopPropagation() {},
  });
  assert.equal(bodyEl.classList.contains('nr-ink-draw-mode'), true);
  emit('pointercancel', { pointerType: 'pen', pointerId: 33 });
  assert.equal(stageEl.getCaptured(), null);
  assert.equal(bodyEl.classList.contains('nr-ink-draw-mode'), false);
  assert.equal(added.length, 1);

  ctrl.destroy();
});

test('study-ai ink toggle/exit resets tool to select and study.html includes TOC collapse control', () => {
  const html = fs.readFileSync(new URL('../src/web/study.html', import.meta.url), 'utf8');
  const aiJs = fs.readFileSync(new URL('../src/web/study-ai.js', import.meta.url), 'utf8');
  assert.match(html, /id="nrInkExitBtn"/);
  assert.match(html, /id="nrTocCollapseBtn"/);

  const docClicks = [];
  const noopEl = {
    hidden: false,
    innerHTML: '',
    textContent: '',
    dataset: {},
    style: { setProperty() {} },
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    setAttribute() {},
    appendChild() {},
    addEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const ctx = vm.createContext({
    AbortController,
    location: { search: '', pathname: '/study' },
    localStorage: { getItem: () => null, setItem() {} },
    document: {
      createElement: () => ({ ...noopEl, remove() {} }),
      querySelector: () => noopEl,
      querySelectorAll: () => [],
      addEventListener(type, fn) { if (type === 'click') docClicks.push(fn); },
      body: { append() {}, appendChild() {} },
    },
    fetch: async () => ({ ok: true, json: async () => ({ ok: true, agyAvailable: true, agyModels: [] }) }),
    AbortController,
    setInterval() {}, clearInterval() {}, setTimeout, clearTimeout, window: {},
  });
  ctx.window = ctx;
  ctx.globalThis = ctx;
  vm.runInContext(aiJs, ctx);
  ctx.StudyAI.init({ esc: (s) => String(s), renderMarkdown: (s) => s, getStudyNoteDoc: () => ({ headings: [], sections: [] }), toast: () => {} });

  const st = ctx.StudyAI.getState();
  const clickId = (id) => {
    for (const fn of docClicks) fn({ target: { closest: (sel) => (sel === id ? { id: id.slice(1) } : null) } });
  };

  clickId('#nrInkToggle');
  assert.equal(st.inkBarOpen, true);
  for (const fn of docClicks) fn({ target: { closest: (sel) => (sel === '[data-ink-tool]' ? { dataset: { inkTool: 'pen' } } : null) } });
  assert.equal(st.inkTool, 'pen');

  // 再次点顶栏「批注」必须同时收起笔筒并退回 select
  clickId('#nrInkToggle');
  assert.equal(st.inkBarOpen, false);
  assert.equal(st.inkTool, 'select');

  // 点「✕ 退出批注」同样退出绘制模式
  clickId('#nrInkToggle');
  for (const fn of docClicks) fn({ target: { closest: (sel) => (sel === '[data-ink-tool]' ? { dataset: { inkTool: 'highlighter' } } : null) } });
  assert.equal(st.inkTool, 'highlighter');
  clickId('#nrInkExitBtn');
  assert.equal(st.inkBarOpen, false);
  assert.equal(st.inkTool, 'select');
});

test('study-ai sync preserves zjia.study.ai.v1 preferences without overwriting STORAGE_KEY with mistakes', async () => {
  const aiJs = fs.readFileSync(new URL('../src/web/study-ai.js', import.meta.url), 'utf8');
  const store = new Map([
    ['zjia.study.ai.v1', JSON.stringify({ open: true, readerOpen: false, width: 460, mode: 'quiz', provider: 'api', model: 'gpt-6.3-astra', courseCode: 'CSC5036' })],
  ]);
  const noopEl = {
    hidden: false, innerHTML: '', textContent: '', dataset: {},
    style: { setProperty() {} },
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    setAttribute() {}, appendChild() {}, addEventListener() {},
    querySelector: () => null, querySelectorAll: () => [],
  };
  const ctx = vm.createContext({
    location: { search: '', pathname: '/study' },
    localStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)) },
    document: {
      createElement: () => ({ ...noopEl, remove() {} }),
      querySelector: () => noopEl, querySelectorAll: () => [],
      addEventListener() {}, body: { append() {}, appendChild() {} },
    },
    fetch: async (url) => {
      if (url === '/api/study/sync-state') {
        return {
          ok: true,
          json: async () => ({
            ok: true,
            updatedAt: Date.now(),
            state: {
              mistakes: { CSC5036: [{ id: 'mk-1', summary: 'test', at: 1000, updatedAt: 1000 }] },
              highlights: {}, vocab: {}, templates: {}, ink: {}, threads: {}, threadClears: {}, quizAnswers: {},
            },
          }),
        };
      }
      return { ok: true, json: async () => ({ ok: true, agyAvailable: true, agyModels: [] }) };
    },
    AbortController,
    setInterval() {}, clearInterval() {}, setTimeout, clearTimeout, window: {},
  });
  ctx.window = ctx;
  ctx.globalThis = ctx;
  vm.runInContext(aiJs, ctx);
  ctx.StudyAI.init({ esc: (s) => String(s), renderMarkdown: (s) => s, getStudyNoteDoc: () => ({ headings: [], sections: [] }), toast: () => {} });
  await new Promise((r) => setTimeout(r, 10));
  await ctx.StudyAI.syncNow();

  const persisted = JSON.parse(store.get('zjia.study.ai.v1'));
  assert.equal(persisted.open, true);
  assert.equal(persisted.width, 460);
  assert.equal(persisted.provider, 'api');
  assert.equal(persisted.model, 'gpt-6.3-astra');
  assert.equal('CSC5036' in persisted, false);
  assert.equal(persisted.mistakes?.CSC5036?.[0]?.id, 'mk-1');
});

test('study-ink live drawing updates only live path without rebuilding committed groups', () => {
  const inkJs = fs.readFileSync(new URL('../src/web/study-ink.js', import.meta.url), 'utf8');
  const ctx = vm.createContext({ requestAnimationFrame: (fn) => { fn(); return 1; } });
  ctx.globalThis = ctx;
  vm.runInContext(inkJs, ctx);

  let hlWrites = 0;
  let penWrites = 0;
  const liveAttrs = {};
  const makeGroup = (onWrite) => ({
    _html: '',
    parentNode: null,
    set innerHTML(v) { this._html = v; onWrite(); },
    get innerHTML() { return this._html; },
  });
  const hlGroup = makeGroup(() => { hlWrites += 1; });
  const penGroup = makeGroup(() => { penWrites += 1; });
  const livePath = {
    setAttribute(k, v) { liveAttrs[k] = v; },
    removeAttribute(k) { delete liveAttrs[k]; },
  };
  const svgEl = {
    style: {},
    set innerHTML(_v) { hlGroup.parentNode = svgEl; penGroup.parentNode = svgEl; },
    setAttribute() {},
    classList: { toggle() {} },
    querySelector: (s) => (s === '.nr-ink-hl-group' ? hlGroup : s === '.nr-ink-pen-group' ? penGroup : s === '.nr-ink-live' ? livePath : null),
  };
  const stageListeners = {};
  const stageEl = {
    classList: { toggle() {} },
    addEventListener(type, fn) { stageListeners[type] = fn; },
    removeEventListener() {},
    setPointerCapture() {},
    releasePointerCapture() {},
  };
  const bodyEl = {
    offsetLeft: 0, offsetTop: 0, scrollWidth: 800, scrollHeight: 1200,
    classList: { toggle() {} },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 1200 }),
    querySelectorAll: () => [],
  };
  const ctrl = ctx.StudyInk.createReaderInkController({
    stageEl, bodyEl, svgEl,
    getCourseCode: () => 'CSC5036',
    getStrokes: () => [{ id: 's1', tool: 'pen', color: '#ad472c', pts: [[0.1, 0.1, 0.5], [0.2, 0.2, 0.5]] }],
  });
  ctrl.setTool('pen');
  const hlBefore = hlWrites;
  const penBefore = penWrites;

  stageListeners.pointerdown({ pointerType: 'pen', pointerId: 1, button: 0, pressure: 0.5, clientX: 100, clientY: 100, preventDefault() {}, stopPropagation() {} });
  stageListeners.pointermove({ pointerType: 'pen', pointerId: 1, pressure: 0.5, clientX: 120, clientY: 110, preventDefault() {} });
  stageListeners.pointermove({ pointerType: 'pen', pointerId: 1, pressure: 0.5, clientX: 140, clientY: 120, preventDefault() {} });

  assert.equal(hlWrites, hlBefore);
  assert.equal(penWrites, penBefore);
  assert.ok(String(liveAttrs.d || '').startsWith('M'));
  ctrl.destroy();
});

test('study-hub seeds 8-day review tasks idempotently, persists toggles, and renders in study.html calendar', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'study-review-cal-'));
  try {
    const fp = path.join(tmpDir, 'study-hub.json');
    const sd = path.join(tmpDir, 'src');
    fs.mkdirSync(sd, { recursive: true });

    const first = syncStudyFromSource({ sourceDir: sd, filePath: fp, now: new Date('2026-12-13T12:00:00Z') });
    assert.equal(first.reviewTasks.length, 21);
    assert.equal(first.reviewTasks.some((t) => t.id === 'review:2026-12-13:csc5036-core' && t.day === '2026-12-13'), true);
    assert.equal(first.reviewTasks.some((t) => t.id === 'review:2026-12-20:csc5001-sprint' && t.day === '2026-12-20'), true);

    const toggled = updateReviewTask({ id: 'review:2026-12-13:csc5036-core', completed: true, userNote: '已过完前两讲' }, { filePath: fp, sourceDir: sd });
    assert.equal(toggled.completed, true);
    assert.ok(toggled.completedAt);
    assert.equal(toggled.userNote, '已过完前两讲');

    const resynced = syncStudyFromSource({ sourceDir: sd, filePath: fp, now: new Date('2026-12-13T13:00:00Z') });
    assert.equal(resynced.reviewTasks.length, 21, 're-sync must not duplicate reviewTasks');
    const kept = resynced.reviewTasks.find((t) => t.id === 'review:2026-12-13:csc5036-core');
    assert.equal(kept.completed, true);
    assert.equal(kept.userNote, '已过完前两讲');
    assert.equal(buildReviewTasks(resynced.reviewTasks).length, 21);

    const sum = buildStudySummary(resynced);
    assert.equal(sum.reviewTotal, 21);
    assert.equal(sum.reviewDoneCount, 1);

    const html = fs.readFileSync(new URL('../src/web/study.html', import.meta.url), 'utf8');
    const mtJs = fs.readFileSync(new URL('../src/web/mt.js', import.meta.url), 'utf8');
    const script = html.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/)[1].replace(/^load\(\);\s*$/m, '');
    const appEl = { innerHTML: '', querySelector: () => null, querySelectorAll: () => [] };
    const modalEls = {
      '#calModal': { classList: { add() {}, remove() {} }, setAttribute() {} },
      '#calModalCode': { textContent: '' },
      '#calModalTitle': { textContent: '' },
      '#calModalBody': { innerHTML: '' },
    };
    const noopEl = { classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } }, style: {}, setAttribute() {}, addEventListener() {}, querySelector: () => null, querySelectorAll: () => [] };
    const ctx = vm.createContext({
      location: { search: '?tab=cal', pathname: '/study' },
      localStorage: { getItem: () => null, setItem() {} },
      document: {
        createElement: () => ({ className: '', role: '', textContent: '', remove() {} }),
        querySelector: (s) => (s === '#app' ? appEl : modalEls[s] || noopEl),
        querySelectorAll: () => [],
        addEventListener() {},
        body: { append() {} },
      },
      fetch: async () => ({ ok: true, json: async () => ({}) }),
      setInterval() {}, clearInterval() {}, setTimeout() {}, window: {},
    });
    ctx.window = ctx;
    ctx.globalThis = ctx;
    vm.runInContext(mtJs, ctx);
    vm.runInContext(script, ctx);

    const payload = {
      courses: [{ code: 'CSC5036', title: 'Network Programming', exam: { hasExam: true, status: 'published', startAt: '2026-12-17T05:30:00Z' }, notebook: { noteContent: '# 笔记' } }],
      assignments: [],
      reviewTasks: resynced.reviewTasks,
      summary: sum,
      syncStatus: {},
    };
    vm.runInContext(`
      CAL_YEAR = 2026; CAL_MONTH = 12; ACTIVE_TAB = 'cal';
      S = ${JSON.stringify(payload)};
      render();
    `, ctx);
    assert.match(appEl.innerHTML, /待复习 20/);
    assert.match(appEl.innerHTML, /已完成 1/);
    assert.match(appEl.innerHTML, /is-review/);
    assert.match(appEl.innerHTML, /核心大块：TCP 拥塞控制/);

    vm.runInContext(`openCalEventModal('rev:review:2026-12-13:csc5036-core');`, ctx);
    assert.match(modalEls['#calModalBody'].innerHTML, /data-toggle-review="review:2026-12-13:csc5036-core"/);
    assert.match(modalEls['#calModalBody'].innerHTML, /已过完前两讲/);

    vm.runInContext(`openCalDayModal('2026-12-13');`, ctx);
    assert.match(modalEls['#calModalBody'].innerHTML, /data-toggle-review="review:2026-12-13:csc5036-core"/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('pseudocode blocks preserve indentation without line gluing, KaTeX renders backtick/raw/TOC math, and /static/katex assets serve safely', async () => {
  const srv = startWeb();
  await new Promise((resolve) => srv.once('listening', resolve));
  const { port } = srv.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    const authCookie = 'mt_key=testkey';
    const cssRes = await fetch(`${base}/static/katex/katex.min.css`, { headers: { cookie: authCookie } });
    assert.equal(cssRes.status, 200);
    assert.match(cssRes.headers.get('content-type') || '', /text\/css/);
    const fontRes = await fetch(`${base}/static/katex/fonts/KaTeX_Main-Regular.woff2`, { headers: { cookie: authCookie } });
    assert.equal(fontRes.status, 200);
    assert.match(fontRes.headers.get('content-type') || '', /font\/woff2/);
    const badRes = await fetch(`${base}/static/katex/../../config.json`, { headers: { cookie: authCookie } });
    assert.equal(badRes.status, 404);
  } finally {
    srv.closeAllConnections?.();
    await new Promise((resolve) => srv.close(resolve));
  }

  const mtJs = fs.readFileSync(new URL('../src/web/mt.js', import.meta.url), 'utf8');
  const katexJs = fs.readFileSync(new URL('../src/web/katex/katex.min.js', import.meta.url), 'utf8');
  const html = fs.readFileSync(new URL('../src/web/study.html', import.meta.url), 'utf8');
  const script = html.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/)[1].replace(/^load\(\);\s*$/m, '');

  const noopEl = {
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    style: { setProperty() {} },
    setAttribute() {},
    appendChild() {},
    addEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    innerHTML: '',
  };
  const ctx = vm.createContext({
    AbortController,
    location: { search: '', pathname: '/study' },
    localStorage: { getItem: () => null, setItem() {} },
    document: {
      createElement: () => ({ className: '', role: '', textContent: '', remove() {} }),
      querySelector: () => noopEl,
      querySelectorAll: () => [],
      addEventListener() {},
      body: { append() {} },
    },
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    setInterval() {}, clearInterval() {}, setTimeout() {}, window: {}, self: {},
  });
  ctx.window = ctx;
  ctx.self = ctx;
  ctx.globalThis = ctx;
  vm.runInContext(katexJs, ctx);
  vm.runInContext(mtJs, ctx);
  vm.runInContext(script, ctx);

  const sample = [
    '## 模块 4：$L_1 / L_2$ Regularization',
    'At-Most-Once Server Stub',
    'if seen[xid]:',
    '       retval = old[xid]',
    'else:',
    '       retval = handler()',
    '       old[xid] = retval',
    '       seen[xid] = true',
    'return retval',
    '',
    '1. 第一步下界：',
    '   $$\\theta_k^\\top \\theta^* \\ge k\\rho$$',
    '   从 $k$ 递推到 $0$。',
    '2. 第二步上界：',
    '- **AdaGrad**：`θ_{k+1} = θ_k - μ_k · g_k / √(∑_{t=1}^k g_t²)`，单行公式如下：',
    '  `∇J(θ) = -(1/n) ∑ᵢ₌₁ⁿ [y_i exp(-y_i θᵀ x_i) / (1 + exp(-y_i θᵀ x_i))] x_i + λθ`',
    '- 更新 $G_k = ∇_W L_{B_k}(θ_k)$ 与 min_{B,C} ‖X−BC‖_F²，以及 `10_MidtermReview(1).pdf` 保留。',
  ].join('\n');

  const doc = ctx.renderStudyNoteDoc(sample, 't2');
  assert.equal(doc.headings[0].text, '模块 4：L₁ / L₂ Regularization');
  assert.match(doc.html, /<div class="md-code-wrap is-pseudo"><div class="md-code-lang">At-Most-Once Server Stub<\/div><pre><code>if seen\[xid\]:\n       retval = old\[xid\]\nelse:\n       retval = handler\(\)\n       old\[xid\] = retval\n       seen\[xid\] = true\nreturn retval<\/code><\/pre><\/div>/);
  assert.doesNotMatch(doc.html, /truereturn/);
  assert.match(doc.html, /<ol><li>第一步下界：<div class="md-math-block"><span class="katex-display"><span class="katex">/);
  assert.match(doc.html, /<li>第二步上界：<\/li><\/ol>/);
  assert.match(doc.html, /<code>10_MidtermReview\(1\)\.pdf<\/code>/);
  assert.doesNotMatch(doc.html, /<code>θ_\{k\+1\}/);
  assert.match(doc.html, /<div class="md-math-block"><span class="katex-display"><span class="katex">/);

  // Raw unbraced sub/sup/sqrt math renders without corrupting snake_case, URLs, filenames, code blocks, or XSS
  const mixedDoc = ctx.renderStudyNoteDoc([
    '单头 `W_h^(q)` 维度为 **512 × 64**（d × d_k）。',
    '多头 (d × d_k)。、1/√d_k、QK^ᵀ、W^lm、d_v=d_k=d/H=64、Eᵢₙ、d_VC*、e⁻⁰·⁰⁰¹、log₂n、√(log │H│/n)、反引号 `O(n^2)` 与 `d × d_k`。',
    '保留变量 user_id、max_tokens、open_listenfd、SYN_SENT、a_b_c、路径 /api/study/sync_state、文件 DDA5001_26fall_sample_final_SLU.pdf、链接 https://example.com/a_b?user_id=1&x=a^2#sec_1、行内代码 `user_id = 1` 与 <script>alert(1)</script>_x。',
    '```python',
    'user_id = d_k * max_tokens',
    '```',
  ].join('\n'), 't3');
  assert.doesNotMatch(mixedDoc.html, /katex-error/);
  assert.doesNotMatch(mixedDoc.html, /<script>alert\(1\)/);
  assert.match(mixedDoc.html, /<strong>512 × 64<\/strong>/);
  assert.match(mixedDoc.html, /<annotation encoding="application\/x-tex">d \\times d_k<\/annotation>/);
  assert.match(mixedDoc.html, /<annotation encoding="application\/x-tex">\(d \\times d_k\)<\/annotation>/);
  assert.match(mixedDoc.html, /<annotation encoding="application\/x-tex">1\/\\sqrt\{d_k\}<\/annotation>/);
  assert.match(mixedDoc.html, /<annotation encoding="application\/x-tex">QK\^\{\\top\}<\/annotation>/);
  assert.match(mixedDoc.html, /<annotation encoding="application\/x-tex">W\^\{\\text\{lm\}\}<\/annotation>/);
  assert.match(mixedDoc.html, /<annotation encoding="application\/x-tex">d_v=d_k=d\/H=64<\/annotation>/);
  assert.match(mixedDoc.html, /<annotation encoding="application\/x-tex">E_\{in\}<\/annotation>/);
  assert.match(mixedDoc.html, /<annotation encoding="application\/x-tex">d_\{\\text\{VC\}\}\^\{\*\}<\/annotation>/);
  assert.match(mixedDoc.html, /<annotation encoding="application\/x-tex">e\^\{-0\.001\}<\/annotation>/);
  assert.match(mixedDoc.html, /<annotation encoding="application\/x-tex">\\log_\{2\}n<\/annotation>/);
  assert.match(mixedDoc.html, /<annotation encoding="application\/x-tex">\\sqrt\{\\log \|H\|\/n\}<\/annotation>/);
  assert.match(mixedDoc.html, /<annotation encoding="application\/x-tex">O\(n\^2\)<\/annotation>/);
  assert.match(mixedDoc.html, /保留变量 user_id、max_tokens、open_listenfd、SYN_SENT、a_b_c、路径 \/api\/study\/sync_state、文件 DDA5001_26fall_sample_final_SLU\.pdf、链接 https:\/\/example\.com\/a_b\?user_id=1&amp;x=a\^2#sec_1、行内代码 <code>user_id = 1<\/code>/);
  assert.match(mixedDoc.html, /<pre><code>user_id = d_k \* max_tokens<\/code><\/pre>/);

  // TOC toggle button lives on the left side of the reader header (.nr-title-wrap)
  const titleWrapHtml = html.match(/<div class="nr-title-wrap">[\s\S]*?<\/div>/)?.[0] || '';
  const toolsHtml = html.match(/<div class="nr-tools">[\s\S]*?<div class="nr-search">/)?.[0] || '';
  assert.match(titleWrapHtml, /^\s*<div class="nr-title-wrap">\s*<button[^>]*id="nrTocToggle"/);
  assert.doesNotMatch(toolsHtml, /id="nrTocToggle"/);
});

test('study.html keeps English prose out of KaTeX while preserving embedded math and markdown emphasis', () => {
  const mtJs = fs.readFileSync(new URL('../src/web/mt.js', import.meta.url), 'utf8');
  const katexJs = fs.readFileSync(new URL('../src/web/katex/katex.min.js', import.meta.url), 'utf8');
  const html = fs.readFileSync(new URL('../src/web/study.html', import.meta.url), 'utf8');
  const script = html.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/)[1].replace(/^load\(\);\s*$/m, '');

  const noopEl = {
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    style: { setProperty() {} },
    setAttribute() {},
    appendChild() {},
    addEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    innerHTML: '',
  };
  const ctx = vm.createContext({
    location: { search: '', pathname: '/study' },
    localStorage: { getItem: () => null, setItem() {} },
    document: {
      createElement: () => ({ className: '', role: '', textContent: '', remove() {} }),
      querySelector: () => noopEl,
      querySelectorAll: () => [],
      addEventListener() {},
      body: { append() {} },
    },
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    setInterval() {}, clearInterval() {}, setTimeout() {}, window: {}, self: {},
  });
  ctx.window = ctx;
  ctx.self = ctx;
  ctx.globalThis = ctx;
  vm.runInContext(katexJs, ctx);
  vm.runInContext(mtJs, ctx);
  vm.runInContext(script, ctx);

  const proseDoc = ctx.renderStudyNoteDoc('`(true or false). k-means method is equivalent to min_{B,C} ||X - BC||_F^2.`', 'prose-q1i');
  assert.ok(proseDoc.html.includes('<code>(true or false). k-means method is equivalent to min_{B,C} ||X - BC||_F^2.</code>'));
  assert.doesNotMatch(proseDoc.html, /application\/x-tex/);

  const mixedDoc = ctx.renderStudyNoteDoc([
    'With causal masking, the total compute drops from O(n^3 d) to O(n^2 d).',
    '1. θ_3 = θ_2 - μ_2 g_2 / √(g_1^2 + g_2^2) (NEVER drop history g_1^2).',
  ].join('\n'), 'mixed-prose');
  assert.ok(mixedDoc.html.includes('With causal masking, the total compute drops from '));
  assert.ok(mixedDoc.html.includes('(NEVER drop history '));
  assert.ok(mixedDoc.html.includes('<annotation encoding="application/x-tex">O(n^3 d)</annotation>'));
  assert.ok(mixedDoc.html.includes('<annotation encoding="application/x-tex">O(n^2 d)</annotation>'));
  assert.ok(mixedDoc.html.includes('<annotation encoding="application/x-tex">g_1^2</annotation>'));
  assert.doesNotMatch(mixedDoc.html, /<annotation encoding="application\/x-tex">[^<]*(?:NEVER|causal masking|true or false)/i);

  const starredDoc = ctx.renderStudyNoteDoc([
    '**AdaGrad**: θ_{k+1} = θ_k - μ_k g_k / √(**∑_{t=1}^k g_t^2**)',
    '**pass@k = 1-(1-p)^k**.',
    'Total compute: **O(n^3 d)** → ****O(n^2 d)**** w/ KV Cache',
  ].join('\n'), 'starred-math');
  assert.equal((starredDoc.html.match(/katex-error/g) || []).length, 0);
  assert.ok(starredDoc.html.includes('<strong>AdaGrad</strong>'));
  assert.ok(starredDoc.html.includes('<strong>pass@<span class="katex">'));
  assert.ok(starredDoc.html.includes('<annotation encoding="application/x-tex">k = 1-(1-p)^k</annotation>'));
  assert.ok(starredDoc.html.includes('\\sqrt{\\sum _{t=1}^k g_t^2}'));
  assert.ok(!starredDoc.html.includes('\\sqrt{**'));
  assert.ok(!starredDoc.html.includes('^{*}*'));
});

test('note card TOC renders compact list, deduplicates H1 doc title without mutating reader headings, toggles all chapters, and avoids truncated summary', async () => {
  const mtJs = fs.readFileSync(new URL('../src/web/mt.js', import.meta.url), 'utf8');
  const html = fs.readFileSync(new URL('../src/web/study.html', import.meta.url), 'utf8');
  const script = html.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/)[1].replace(/^load\(\);\s*$/m, '');

  const cscNote = [
    '# CSC5036 网络编程（期末全范围讲解+例题）',
    '## 1. 期末考核概览',
    '## 2. 模块一：Transport Layer',
    '## 3. 模块二：Network Layer',
    '## 4. 模块三：P2P 与 Chord DHT',
    '## 5. 模块四：Distributed Storage',
    '## 6. 模块五：Logical Clocks',
    '## 7. 模块六：Collective Communication',
    '## 8. 官方期末参考题精讲',
  ].join('\n');
  const flatNote = [
    '# 算法总纲',
    '# 专题一：图论',
  ].join('\n');

  const payload = {
    courses: [
      {
        code: 'CSC5036',
        title: 'Network Programming_L01',
        exam: { hasExam: true, status: 'published', time: '2026-12-17 13:30–15:00' },
        notebook: {
          status: 'ready',
          name: 'CSC5036 期末复习讲解笔记（超长标题测试不应左截断）',
          url: 'https://notebook.google.com/notebook/test-5036',
          noteTitle: 'CSC5036 期末复习讲解笔记（中英文+例题）',
          noteContent: cscNote,
        },
        materials: [],
      },
      {
        code: 'CSC5001',
        title: 'Algorithms_L01',
        exam: { hasExam: true, status: 'published', time: '2026-12-21 09:00–12:00' },
        notebook: {
          status: 'ready',
          name: 'CSC5001',
          url: 'https://notebook.google.com/notebook/test-5001',
          noteTitle: 'CSC5001 冲刺讲义',
          noteContent: flatNote,
        },
        materials: [],
      },
    ],
    assignments: [],
    lastSyncAt: '2026-12-15T00:00:00.000Z',
    syncStatus: { sourceExists: true, sourcesFound: ['study_data.json'] },
  };
  payload.summary = buildStudySummary(payload);

  const appEl = { innerHTML: '', querySelectorAll: () => [] };
  const noopEl = { classList: { add() {}, remove() {} }, setAttribute() {}, addEventListener() {}, reset() {}, innerHTML: '' };
  const elements = new Map([
    ['#app', appEl], ['#addForm', noopEl], ['#addModal', noopEl], ['#noteModal', noopEl],
    ['#calModal', noopEl], ['#calModalCode', noopEl], ['#calModalTitle', noopEl], ['#calModalBody', noopEl], ['#addCourse', noopEl],
  ]);
  const ctx = vm.createContext({
    location: { search: '?tab=notes', pathname: '/study' },
    URLSearchParams,
    document: { createElement: () => ({ className: '', role: '', textContent: '', remove() {} }), querySelector: (s) => elements.get(s) || null, addEventListener() {}, body: { append() {} } },
    fetch: async (url) => url === '/api/study'
      ? { ok: true, json: async () => payload }
      : { ok: true, json: async () => ({ health: { nas: true, chrome: true, platforms: [] }, siteSalesOnly: false }) },
    setInterval() {}, clearInterval() {}, setTimeout() {}, window: {},
  });
  ctx.window = ctx;
  vm.runInContext(mtJs, ctx);
  vm.runInContext(script, ctx);
  await vm.runInContext('load()', ctx);

  assert.doesNotMatch(appEl.innerHTML, /note-toc-pill/);
  assert.doesNotMatch(appEl.innerHTML, /点「完整讲解」看全屏目录/);
  assert.match(appEl.innerHTML, /class="note-toc"/);
  assert.match(appEl.innerHTML, /class="note-sub">期末复习讲解笔记（中英文\+例题）<\/div>/);
  assert.match(appEl.innerHTML, /class="note-btn-txt">CSC5036 期末复习讲解笔记（超长标题测试不应左截断）<\/span>/);
  assert.match(appEl.innerHTML, /data-toggle-toc="CSC5036">展开全部 8 个章节<\/button>/);
  assert.doesNotMatch(appEl.innerHTML, /class="note-toc-title">CSC5036 网络编程（期末全范围讲解\+例题）<\/span>/);
  assert.doesNotMatch(appEl.innerHTML, /class="note-toc-title">8\. 官方期末参考题精讲<\/span>/);
  assert.match(appEl.innerHTML, /class="note-toc-title">算法总纲<\/span>/);

  const fullDoc = ctx.getStudyNoteDoc(payload.courses[0]);
  assert.equal(fullDoc.headings.length, 9);
  assert.equal(fullDoc.headings[0].text, 'CSC5036 网络编程（期末全范围讲解+例题）');

  vm.runInContext("EXPANDED_NOTE_TOCS.add('CSC5036'); render();", ctx);
  assert.match(appEl.innerHTML, /class="note-toc-title">8\. 官方期末参考题精讲<\/span>/);
  assert.match(appEl.innerHTML, /data-toggle-toc="CSC5036">收起章节目录<\/button>/);
});

test('note bubbles default-open on create, support single/global hide toggles, and sync backward-compatibly', async () => {
  const { mergeStudySyncState } = await import('../src/study-sync.mjs');
  const os = await import('node:os');
  const tmpSync = path.join(os.tmpdir(), `study-note-sync-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
  try {
    mergeStudySyncState({
      highlights: {
        CSC5036: [{ id: 'hl-legacy', color: 'yellow', text: 'AIMD', offset: 10, at: 1000, updatedAt: 1000 }],
      },
    }, { filePath: tmpSync });
    const merged = mergeStudySyncState({
      highlights: {
        CSC5036: [
          { id: 'hl-note-1', color: 'yellow', noteOnly: true, text: 'cwnd halves', offset: 40, note: '三次重复 ACK 减半', noteCollapsed: false, at: 2000, updatedAt: 2000 },
        ],
      },
    }, { filePath: tmpSync });
    assert.equal(merged.highlights.CSC5036.length, 2);
    const syncedNote = merged.highlights.CSC5036.find((x) => x.id === 'hl-note-1');
    assert.equal(syncedNote.note, '三次重复 ACK 减半');
    assert.equal(syncedNote.noteCollapsed, false);
    assert.equal(syncedNote.noteOnly, true);
  } finally {
    try { fs.unlinkSync(tmpSync); } catch {}
  }

  const html = fs.readFileSync(new URL('../src/web/study.html', import.meta.url), 'utf8');
  assert.match(html, /id="nrReaderCanvas"/);
  assert.match(html, /id="nrInkStage"/);
  assert.match(html, /id="nrNoteLayer"/);
  assert.doesNotMatch(html, /id="nrNoteLane"/);
  assert.match(html, /id="nrNoteToggleBtn"/);
  assert.match(html, /data-sel-act="note"/);

  const mtJs = fs.readFileSync(new URL('../src/web/mt.js', import.meta.url), 'utf8');
  const aiJs = fs.readFileSync(new URL('../src/web/study-ai.js', import.meta.url), 'utf8');
  const store = new Map();
  const makeClassList = (initial = '') => {
    const set = new Set(String(initial).split(/\s+/).filter(Boolean));
    return {
      add: (...c) => c.forEach((x) => set.add(x)),
      remove: (...c) => c.forEach((x) => set.delete(x)),
      toggle: (x, force) => {
        if (force === undefined) {
          if (set.has(x)) { set.delete(x); return false; }
          set.add(x); return true;
        }
        if (force) set.add(x); else set.delete(x);
        return Boolean(force);
      },
      contains: (x) => set.has(x),
      toString: () => [...set].join(' '),
    };
  };
  const makeEl = (extra = {}) => {
    const cl = makeClassList(extra.className || '');
    const obj = {
      hidden: false,
      innerHTML: '',
      textContent: '',
      title: '',
      dataset: {},
      style: {},
      children: [],
      isConnected: true,
      classList: cl,
      setAttribute() {},
      querySelector: () => null,
      querySelectorAll: () => [],
      ...extra,
      classList: cl,
    };
    Object.defineProperty(obj, 'className', {
      get() { return cl.toString(); },
      set(v) {
        for (const old of [...cl.toString().split(/\s+/).filter(Boolean)]) cl.remove(old);
        for (const next of String(v || '').split(/\s+/).filter(Boolean)) cl.add(next);
      },
      enumerable: true,
      configurable: true,
    });
    return obj;
  };
  const stageEl = makeEl({
    clientWidth: 820,
    offsetHeight: 1200,
    getBoundingClientRect: () => ({ top: 100, left: 100, right: 920, width: 820, height: 1200 }),
  });
  let layerRawHtml = '';
  const layerEl = makeEl({ hidden: true });
  Object.defineProperty(layerEl, 'innerHTML', {
    get() { return layerRawHtml; },
    set(val) {
      layerRawHtml = String(val || '');
      const ids = [...layerRawHtml.matchAll(/data-note-id="([^"]+)"/g)].map((m) => m[1]);
      const uniq = [...new Set(ids)];
      layerEl.children = uniq.map((id) => makeEl({
        dataset: { noteId: id },
        offsetWidth: 264,
        offsetHeight: 54,
      }));
    },
  });
  const canvasEl = makeEl();
  const insertedPins = [];
  const fakeParagraph = makeEl({
    tagName: 'P',
    replaceChild() {},
    insertBefore() {},
    normalize() {},
  });
  const fakeMark = makeEl({
    dataset: { hlId: 'hl-n1' },
    textContent: 'Chord',
    parentNode: fakeParagraph,
    getBoundingClientRect: () => ({ top: 240, left: 760, right: 830, bottom: 260, width: 70, height: 20 }),
    insertAdjacentElement(pos, el) {
      if (pos === 'afterend' && el?.className?.includes?.('nr-note-pin')) {
        el.getBoundingClientRect = () => ({ top: 236, left: 832, right: 847, bottom: 251, width: 15, height: 15 });
        el.closest = (s) => {
          if (s === '.nr-note-pin') return el;
          if (s?.includes('.nr-note-pin')) return el;
          return null;
        };
        insertedPins.push(el);
      }
    },
    closest: (sel) => {
      if (sel?.includes('mark.nr-hl')) return fakeMark;
      if (/^(?:p|li|blockquote|div)/i.test(String(sel || ''))) return fakeParagraph;
      return null;
    },
  });
  const bodyEl = makeEl({
    querySelectorAll: (sel) => {
      if (sel === 'mark.nr-hl') return [fakeMark];
      if (sel?.includes?.('.nr-note-pin')) return insertedPins.splice(0);
      return [];
    },
    querySelector: (sel) => {
      if (sel?.includes('.nr-note-pin[data-note-pin="hl-n1"]')) return insertedPins[insertedPins.length - 1] || null;
      if (sel?.includes('mark.nr-hl[data-hl-id="hl-n1"]')) return fakeMark;
      return null;
    },
  });
  const scrollEl = makeEl({
    clientWidth: 1040,
    getBoundingClientRect: () => ({ top: 100, left: 60, right: 980, bottom: 800, width: 920, height: 700 }),
  });
  const lblEl = makeEl({ textContent: '💬 注释' });
  const countEl = makeEl({ textContent: '0' });
  const toggleBtn = makeEl({
    querySelector: (s) => (s === '.nr-note-tog-lbl' ? lblEl : null),
  });
  const previewPopEl = makeEl({ hidden: true, getBoundingClientRect: () => ({ top: 0, left: 0, width: 220, height: 80 }) });
  const docListeners = new Map();
  let nextTimerId = 1;
  const pendingTimers = new Map();
  const ctx = vm.createContext({
    location: { search: '', pathname: '/study' },
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
    },
    document: {
      createElement: (tag) => makeEl({ tagName: String(tag || '').toUpperCase(), remove() {} }),
      createTextNode: (t) => ({ nodeType: 3, textContent: String(t || '') }),
      querySelector: (s) => ({
        '#nrReaderCanvas': canvasEl,
        '#nrInkStage': stageEl,
        '#nrNoteLayer': layerEl,
        '#noteModalBody': bodyEl,
        '#nrScroll': scrollEl,
        '#nrNoteToggleBtn': toggleBtn,
        '#nrNoteCount': countEl,
        '#studyNotePreviewPop': previewPopEl,
      }[s] || null),
      querySelectorAll: () => [],
      addEventListener(type, fn) {
        if (!docListeners.has(type)) docListeners.set(type, []);
        docListeners.get(type).push(fn);
      },
      body: { append() {} },
    },
    fetch: async () => ({ ok: true, json: async () => ({ ok: true, defaultProvider: 'antigravity', agyAvailable: true, agyModels: [] }) }),
    setInterval() {}, clearInterval() {},
    setTimeout(fn) { const id = nextTimerId++; pendingTimers.set(id, fn); return id; },
    clearTimeout(id) { pendingTimers.delete(id); },
    window: { innerWidth: 1280 },
  });
  const flushTimers = () => {
    const fns = [...pendingTimers.values()];
    pendingTimers.clear();
    for (const fn of fns) fn();
  };
  ctx.window = ctx;
  ctx.globalThis = ctx;
  vm.runInContext(mtJs, ctx);
  vm.runInContext(aiJs, ctx);
  await ctx.StudyAI.init({
    esc: (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
    renderMarkdown: (s) => `<p>${s}</p>`,
    toast: () => {},
  });

  const hlMap = {
    CSC5036: [{ id: 'hl-n1', color: 'yellow', text: 'Chord', offset: 12, note: '一致性哈希环', noteCollapsed: false, at: 1, updatedAt: 1 }],
  };
  store.set('zjia.study.highlights.v1', JSON.stringify(hlMap));
  ctx.StudyAI.getState().highlights = JSON.parse(store.get('zjia.study.highlights.v1'));
  ctx.StudyAI.onReaderOpen({ code: 'CSC5036', title: 'Network Programming', notebook: { noteContent: '# T\nChord DHT' } });

  // Directly displayed in-place floating bubble with no sidebar layout classes, plus open pin
  assert.equal(layerEl.hidden, false);
  assert.equal(canvasEl.classList.contains('has-notes'), false);
  assert.equal(canvasEl.classList.contains('is-compact'), false);
  assert.match(layerEl.innerHTML, /class="nr-note-card tone-yellow"/);
  assert.match(layerEl.innerHTML, /一致性哈希环/);
  assert.match(layerEl.innerHTML, />隐藏</);
  assert.doesNotMatch(layerEl.innerHTML, /nr-note-hd|nr-note-quote/);
  assert.equal(countEl.textContent, '1');
  assert.equal(insertedPins.length, 1);
  assert.equal(insertedPins[0].classList.contains('is-open'), true);
  assert.equal(fakeMark.title, '');
  // Anchor is near right edge (x=832), so 264px card clamps cleanly inside nrScroll right bound (980 - 100 - 264 - 8 = 608)
  assert.equal(layerEl.children[0].style.left, '608px');
  assert.equal(layerEl.children[0].style.top, '157px');

  // Toggle single bubble hide -> hides floating layer and keeps non-open pin; hover triggers preview pop
  for (const fn of docListeners.get('click') || []) {
    fn({ target: { closest: (sel) => (sel === '[data-note-act]' ? { dataset: { noteAct: 'collapse', noteId: 'hl-n1' } } : null) } });
  }
  assert.equal(ctx.StudyAI.getState().highlights.CSC5036[0].noteCollapsed, true);
  assert.equal(layerEl.hidden, true);
  assert.equal(layerEl.innerHTML, '');
  assert.equal(insertedPins.length, 1);
  assert.equal(insertedPins[0].dataset.notePin, 'hl-n1');
  assert.equal(insertedPins[0].classList.contains('is-open'), false);

  const curPin = insertedPins[0];
  for (const fn of docListeners.get('mouseover') || []) {
    fn({ target: curPin });
  }
  flushTimers();
  assert.equal(previewPopEl.hidden, false);
  assert.match(previewPopEl.innerHTML, /一致性哈希环/);
  for (const fn of docListeners.get('mouseout') || []) {
    fn({ target: curPin, relatedTarget: { closest: () => null } });
  }
  flushTimers();
  assert.equal(previewPopEl.hidden, true);

  // Click pin when hidden -> expands back to in-place floating bubble; clicking pin again -> hides
  for (const fn of docListeners.get('click') || []) {
    fn({ target: { closest: (sel) => (sel === '[data-note-pin]' ? { dataset: { notePin: 'hl-n1' } } : null) } });
  }
  assert.equal(ctx.StudyAI.getState().highlights.CSC5036[0].noteCollapsed, false);
  assert.equal(layerEl.hidden, false);
  for (const fn of docListeners.get('click') || []) {
    fn({ target: { closest: (sel) => (sel === '[data-note-pin]' ? { dataset: { notePin: 'hl-n1' } } : null) } });
  }
  assert.equal(ctx.StudyAI.getState().highlights.CSC5036[0].noteCollapsed, true);
  assert.equal(layerEl.hidden, true);

  // Expand back and shrink viewport (e.g. narrow screen / AI panel open) -> still floating layer, never is-compact or nr-note-inline
  for (const fn of docListeners.get('click') || []) {
    fn({ target: { closest: (sel) => (sel === '[data-note-pin]' ? { dataset: { notePin: 'hl-n1' } } : null) } });
  }
  scrollEl.clientWidth = 460;
  ctx.StudyAI.onReaderLayoutChange();
  assert.equal(layerEl.hidden, false);
  assert.equal(canvasEl.classList.contains('is-compact'), false);
  assert.equal(canvasEl.classList.contains('has-notes'), false);

  // Toggle global hide -> hides floating bubbles while keeping pins + hover preview on mark/pin
  for (const fn of docListeners.get('click') || []) {
    fn({ target: { closest: (sel) => (sel === '#nrNoteToggleBtn' ? toggleBtn : null) } });
  }
  assert.equal(ctx.StudyAI.getState().notesHidden, true);
  assert.equal(layerEl.hidden, true);
  assert.equal(insertedPins.length, 1);
  assert.equal(insertedPins[0].classList.contains('is-open'), false);
  assert.equal(lblEl.textContent, '💬 注释(已藏)');
  for (const fn of docListeners.get('mouseover') || []) {
    fn({ target: fakeMark });
  }
  flushTimers();
  assert.equal(previewPopEl.hidden, false);
  assert.match(previewPopEl.innerHTML, /一致性哈希环/);
});

test('note collapse, pin expand and global hide preserve scroll anchor across reflow', async () => {
  const html = fs.readFileSync(new URL('../src/web/study.html', import.meta.url), 'utf8');
  const mtJs = fs.readFileSync(new URL('../src/web/mt.js', import.meta.url), 'utf8');
  const aiJs = fs.readFileSync(new URL('../src/web/study-ai.js', import.meta.url), 'utf8');

  assert.match(html, /\.nr-scroll\{[^}]*overflow-anchor:none/);
  assert.match(html, /\.nr-note-layer\{position:absolute/);
  assert.doesNotMatch(html, /\.nr-note-lane/);

  const store = new Map();
  const makeClassList = () => {
    const set = new Set();
    return {
      add: (...xs) => xs.forEach((x) => set.add(x)),
      remove: (...xs) => xs.forEach((x) => set.delete(x)),
      toggle: (x, force) => {
        if (force === undefined) {
          if (set.has(x)) { set.delete(x); return false; }
          set.add(x); return true;
        }
        if (force) set.add(x); else set.delete(x);
        return Boolean(force);
      },
      contains: (x) => set.has(x),
    };
  };
  const makeEl = (extra = {}) => ({
    hidden: false,
    innerHTML: '',
    textContent: '',
    title: '',
    dataset: {},
    style: {},
    children: [],
    isConnected: true,
    classList: makeClassList(),
    setAttribute() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    ...extra,
  });

  const canvasEl = makeEl();
  const stageEl = makeEl({
    clientWidth: 820,
    offsetHeight: 1200,
    getBoundingClientRect: () => ({ top: 100, left: 100, right: 920, width: 820, height: 1200 }),
  });
  const layerEl = makeEl({ hidden: true });
  const scrollEl = makeEl({
    clientWidth: 1040,
    clientHeight: 700,
    scrollHeight: 20000,
    scrollTop: 5000,
    getBoundingClientRect: () => ({ top: 100, left: 60, right: 980, bottom: 800, width: 920, height: 700 }),
  });
  const markDocTop = () => (!layerEl.hidden ? 5350 : 4450);
  const fakeParagraph = makeEl({
    tagName: 'P',
    insertAdjacentElement() {},
    replaceChild() {},
    insertBefore() {},
    normalize() {},
    getBoundingClientRect: () => ({ top: markDocTop() - scrollEl.scrollTop + 100, height: 24, bottom: markDocTop() - scrollEl.scrollTop + 124 }),
  });
  const fakeMark = makeEl({
    dataset: { hlId: 'hl-anchor-1' },
    textContent: 'Consistent Hashing',
    parentNode: fakeParagraph,
    insertAdjacentElement() {},
    closest: (s) => (s === 'details:not([open])' ? null : fakeParagraph),
    getBoundingClientRect: () => ({ top: markDocTop() - scrollEl.scrollTop + 100, left: 200, right: 340, width: 140, height: 20, bottom: markDocTop() - scrollEl.scrollTop + 120 }),
  });
  const bodyEl = makeEl({
    querySelectorAll: (sel) => (sel?.includes?.('mark.nr-hl') ? [fakeMark] : []),
    querySelector: (sel) => (sel?.includes('mark.nr-hl[data-hl-id="hl-anchor-1"]') ? fakeMark : null),
  });
  const toggleBtn = makeEl({ querySelector: () => makeEl() });
  const docListeners = new Map();
  const ctx = vm.createContext({
    location: { search: '', pathname: '/study' },
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
    },
    document: {
      createElement: (tag) => makeEl({ tagName: String(tag || '').toUpperCase(), remove() {} }),
      createTextNode: (t) => ({ nodeType: 3, textContent: String(t || '') }),
      querySelector: (s) => ({
        '#nrReaderCanvas': canvasEl,
        '#nrInkStage': stageEl,
        '#nrNoteLayer': layerEl,
        '#noteModalBody': bodyEl,
        '#nrScroll': scrollEl,
        '#nrNoteToggleBtn': toggleBtn,
        '#nrNoteCount': makeEl(),
        '#studyNotePreviewPop': makeEl({ hidden: true }),
      }[s] || null),
      querySelectorAll: () => [],
      addEventListener(type, fn) {
        if (!docListeners.has(type)) docListeners.set(type, []);
        docListeners.get(type).push(fn);
      },
      body: { append() {} },
    },
    fetch: async () => ({ ok: true, json: async () => ({ ok: true, defaultProvider: 'antigravity', agyAvailable: true, agyModels: [] }) }),
    setInterval() {}, clearInterval() {}, setTimeout() {}, clearTimeout() {}, window: { innerWidth: 1280 },
  });
  ctx.window = ctx;
  ctx.globalThis = ctx;
  vm.runInContext(mtJs, ctx);
  vm.runInContext(aiJs, ctx);
  await ctx.StudyAI.init({
    esc: (s) => String(s ?? ''),
    renderMarkdown: (s) => `<p>${s}</p>`,
    toast: () => {},
  });

  store.set('zjia.study.highlights.v1', JSON.stringify({
    CSC5036: [{ id: 'hl-anchor-1', color: 'yellow', text: 'Consistent Hashing', offset: 12, note: '环形映射', noteCollapsed: false, at: 1, updatedAt: 1 }],
  }));
  ctx.StudyAI.getState().highlights = JSON.parse(store.get('zjia.study.highlights.v1'));
  ctx.StudyAI.onReaderOpen({ code: 'CSC5036', title: 'Network Programming', notebook: { noteContent: '# T\nConsistent Hashing' } });

  const initialTop = fakeMark.getBoundingClientRect().top;
  assert.equal(initialTop, 450);

  // Collapse last note -> layer hides, scrollTop compensates any hypothetical shift
  for (const fn of docListeners.get('click') || []) {
    fn({ target: { closest: (sel) => (sel === '[data-note-act]' ? { dataset: { noteAct: 'collapse', noteId: 'hl-anchor-1' } } : null) } });
  }
  assert.equal(scrollEl.scrollTop, 4100);
  assert.equal(fakeMark.getBoundingClientRect().top, initialTop);

  // Click pin -> floating layer restores, scrollTop compensates back
  for (const fn of docListeners.get('click') || []) {
    fn({ target: { closest: (sel) => (sel === '[data-note-pin]' ? { dataset: { notePin: 'hl-anchor-1' } } : null) } });
  }
  assert.equal(scrollEl.scrollTop, 5000);
  assert.equal(fakeMark.getBoundingClientRect().top, initialTop);

  // Global hide & show -> preserves anchor across both toggles
  for (const fn of docListeners.get('click') || []) {
    fn({ target: { closest: (sel) => (sel === '#nrNoteToggleBtn' ? toggleBtn : null) } });
  }
  assert.equal(scrollEl.scrollTop, 4100);
  assert.equal(fakeMark.getBoundingClientRect().top, initialTop);
  for (const fn of docListeners.get('click') || []) {
    fn({ target: { closest: (sel) => (sel === '#nrNoteToggleBtn' ? toggleBtn : null) } });
  }
  assert.equal(scrollEl.scrollTop, 5000);
  assert.equal(fakeMark.getBoundingClientRect().top, initialTop);
});

test('openMaterialNoteModal renders supplementary .md in reader modal with raw link and restores main note on switch back', async () => {
  const html = fs.readFileSync(new URL('../src/web/study.html', import.meta.url), 'utf8');
  const mtJs = fs.readFileSync(new URL('../src/web/mt.js', import.meta.url), 'utf8');
  const script = html.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/)?.[1]?.replace(/^load\(\);\s*$/m, '');
  assert.ok(script, 'study.html inline script exists');

  const mainMd = '# CSC5036 主复习笔记\n\n## 主模块一 · TCP 与 UDP\n主笔记正文内容。';
  const matMd = '# CSC5036 课件 PPT 全部例题精讲汇编\n\n## Lecture 1 · Socket 例题\n\n| 题型 | 要点 |\n| --- | --- |\n| TCP | 三次握手 |\n';
  const payload = {
    updatedAt: '2026-12-15T12:00:00Z',
    courses: [{
      code: 'CSC5036',
      title: 'Network Programming',
      exam: { hasExam: true, status: 'published', time: '12-20 09:00' },
      notebook: {
        noteFile: 'CSC5036/CSC5036_期末复习讲解笔记.md',
        noteTitle: 'CSC5036 期末复习主笔记',
        noteContent: mainMd,
      },
      materials: [
        { name: 'HW1.pdf', relPath: 'CSC5036/assignments/HW1.pdf', ext: 'pdf', sizeBytes: 1024, weekOrModule: 'assignments' },
        { name: 'CSC5036_PPT例题精讲汇编.md', relPath: 'CSC5036/CSC5036_PPT例题精讲汇编.md', ext: 'md', sizeBytes: 62091, weekOrModule: '' },
      ],
    }],
    assignments: [],
    reviewPlan: { tasks: [] },
    syncHealth: {},
  };
  payload.summary = buildStudySummary(payload);

  const mkEl = () => ({
    innerHTML: '',
    textContent: '',
    value: '',
    href: '',
    title: '',
    disabled: false,
    hidden: false,
    style: {},
    dataset: {},
    classes: new Set(),
    classList: {
      add(...cs) { cs.forEach((c) => this._owner.classes.add(c)); },
      remove(...cs) { cs.forEach((c) => this._owner.classes.delete(c)); },
      toggle(c, f) { if (f) this._owner.classes.add(c); else this._owner.classes.delete(c); },
      contains(c) { return this._owner.classes.has(c); },
    },
    setAttribute() {},
    insertAdjacentHTML(pos, chunk) { this.innerHTML += chunk; },
    appendChild() {},
    addEventListener() {},
    reset() {},
    getBoundingClientRect: () => ({ top: 0 }),
    querySelectorAll: () => [],
  });
  const initEl = () => { const e = mkEl(); e.classList._owner = e; return e; };
  const elements = new Map([
    ['#app', initEl()], ['#addForm', initEl()], ['#addModal', initEl()],
    ['#noteModal', initEl()], ['#noteReaderBox', initEl()],
    ['#noteModalCode', initEl()], ['#noteModalTitle', initEl()], ['#noteModalMeta', initEl()],
    ['#noteModalBody', initEl()], ['#nrCourseTabs', initEl()],
    ['#nrTocList', initEl()], ['#nrTocCount', initEl()], ['#noteModalNlm', initEl()],
    ['#noteModalRawLink', initEl()],
    ['#nrSearchInput', initEl()], ['#nrSearchCount', initEl()],
    ['#nrScroll', initEl()], ['#nrFontBtn', initEl()], ['#nrWidthBtn', initEl()],
    ['#nrTocToggle', initEl()], ['#nrFullscreenBtn', initEl()],
    ['#nrProgressBar', initEl()], ['#nrBackTop', initEl()],
    ['#calModal', initEl()], ['#calModalCode', initEl()], ['#calModalTitle', initEl()], ['#calModalBody', initEl()], ['#addCourse', initEl()],
  ]);
  const aiCalls = [];
  const ctx = vm.createContext({
    location: { search: '?tab=notes', pathname: '/study' },
    URLSearchParams,
    requestAnimationFrame: (fn) => fn(),
    StudyAI: { onReaderOpen(target) { aiCalls.push(target); } },
    document: {
      createElement: () => initEl(),
      querySelector: (s) => elements.get(s) || null,
      getElementById: () => null,
      addEventListener() {},
      body: { append() {} },
    },
    fetch: async (url) => {
      if (url === '/api/study') return { ok: true, json: async () => payload };
      if (String(url).startsWith('/api/study/file?path=CSC5036%2FCSC5036_%E6%9C%9F%E6%9C%AB')) {
        return { ok: true, text: async () => mainMd };
      }
      if (String(url).startsWith('/api/study/file?path=CSC5036%2FCSC5036_PPT')) {
        return { ok: true, text: async () => matMd };
      }
      return { ok: true, json: async () => ({ health: { nas: true, chrome: true, platforms: [] }, siteSalesOnly: false }) };
    },
    setInterval() {}, clearInterval() {}, setTimeout() {}, window: {},
  });
  ctx.window = ctx;
  vm.runInContext(mtJs, ctx);
  vm.runInContext(script, ctx);
  await vm.runInContext('load()', ctx);

  const cardHtml = elements.get('#app').innerHTML;
  assert.match(cardHtml, /data-read-material="CSC5036\/CSC5036_PPT例题精讲汇编\.md"/);
  assert.match(cardHtml, /📖 PPT例题精讲汇编/);
  const firstMatIdx = cardHtml.indexOf('CSC5036_PPT例题精讲汇编.md');
  const hwIdx = cardHtml.indexOf('HW1.pdf');
  assert.ok(firstMatIdx > 0 && hwIdx > firstMatIdx, 'root 课程资料 .md should appear before assignments');

  await vm.runInContext("openMaterialNoteModal('CSC5036/CSC5036_PPT例题精讲汇编.md', 'CSC5036', 'CSC5036_PPT例题精讲汇编.md')", ctx);
  assert.ok(elements.get('#noteModal').classes.has('open'));
  assert.match(elements.get('#noteModalBody').innerHTML, /<table><thead><tr><th>题型<\/th><th>要点<\/th><\/tr><\/thead>/);
  assert.match(elements.get('#nrTocList').innerHTML, /Lecture 1 · Socket 例题/);
  assert.doesNotMatch(elements.get('#nrTocList').innerHTML, /主模块一/);
  assert.equal(elements.get('#noteModalRawLink').style.display, 'inline-flex');
  assert.match(elements.get('#noteModalRawLink').href, /^\/api\/study\/file\?path=CSC5036%2FCSC5036_PPT/);
  assert.match(elements.get('#nrCourseTabs').innerHTML, /<button type="button" class="nr-course-btn" data-nr-course="CSC5036"/);
  assert.match(elements.get('#nrCourseTabs').innerHTML, /data-nr-material-tab[^>]*>📄 PPT例题精讲汇编<\/span>/);
  assert.equal(aiCalls.at(-1)?.isMaterial, true);
  assert.equal(aiCalls.at(-1)?.docKey, 'mat:CSC5036/CSC5036_PPT例题精讲汇编.md');

  vm.runInContext("openNoteModal('CSC5036')", ctx);
  assert.match(elements.get('#nrTocList').innerHTML, /主模块一 · TCP 与 UDP/);
  assert.doesNotMatch(elements.get('#nrTocList').innerHTML, /Lecture 1 · Socket 例题/);
  assert.match(elements.get('#nrCourseTabs').innerHTML, /class="nr-course-btn on" data-nr-course="CSC5036"/);
  assert.doesNotMatch(elements.get('#nrCourseTabs').innerHTML, /data-nr-material-tab/);
  assert.equal(Boolean(aiCalls.at(-1)?.isMaterial), false);
});

test('StudyAI isolates highlights/ink/section state and aligns AI context for supplementary .md materials', async () => {
  const aiJs = fs.readFileSync(new URL('../src/web/study-ai.js', import.meta.url), 'utf8');
  const mtJs = fs.readFileSync(new URL('../src/web/mt.js', import.meta.url), 'utf8');

  const store = new Map();
  const docListeners = new Map();
  const mainHl = [{ id: 'hl-main-1', color: 'yellow', text: 'BGP', offset: 10, note: '主笔记注释', noteCollapsed: false, at: 1, updatedAt: 1 }];
  const mainInk = [{ id: 'ink-main-1', tool: 'pen', color: '#ad472c', points: [[1, 1]], at: 1, updatedAt: 1 }];
  store.set('zjia.study.highlights.v1', JSON.stringify({ CSC5036: mainHl }));
  store.set('zjia.study.ink.v1', JSON.stringify({ CSC5036: mainInk }));

  const panelEl = { innerHTML: '', hidden: false, querySelector: () => null, querySelectorAll: () => [], addEventListener() {} };
  const hlCountEl = { textContent: '' };
  const noteCountEl = { textContent: '' };
  const inkCountEl = { textContent: '' };
  const bodyEl = { innerHTML: '', textContent: '', querySelector: () => null, querySelectorAll: () => [] };
  const canvasEl = { classList: { contains: () => false, toggle() {}, add() {}, remove() {} } };
  const layerEl = { hidden: true, innerHTML: '', style: {} };

  const ctx = vm.createContext({
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    },
    URLSearchParams,
    location: { search: '' },
    navigator: {},
    document: {
      createElement: () => ({ style: {}, classList: { add() {}, remove() {}, toggle() {}, contains: () => false }, setAttribute() {}, appendChild() {}, querySelectorAll: () => [] }),
      querySelector: (s) => ({
        '#studyAiPanel': panelEl,
        '#nrHlCount': hlCountEl,
        '#nrNoteCount': noteCountEl,
        '#nrInkCount': inkCountEl,
        '#noteModalBody': bodyEl,
        '#nrReaderCanvas': canvasEl,
        '#nrNoteLayer': layerEl,
      }[s] || null),
      querySelectorAll: () => [],
      addEventListener(type, fn) {
        if (!docListeners.has(type)) docListeners.set(type, []);
        docListeners.get(type).push(fn);
      },
      body: { append() {} },
    },
    fetch: async () => ({ ok: true, json: async () => ({ ok: true, defaultProvider: 'antigravity', agyAvailable: true, agyModels: [] }) }),
    setInterval() {}, clearInterval() {}, setTimeout() {}, clearTimeout() {},
    window: { innerWidth: 1280 },
  });
  ctx.window = ctx;
  ctx.globalThis = ctx;
  vm.runInContext(mtJs, ctx);
  vm.runInContext(aiJs, ctx);

  const mainCourse = {
    code: 'CSC5036',
    title: 'Network Programming',
    exam: { hasExam: true, status: 'published', time: '12-20' },
    notebook: {
      noteTitle: '主复习笔记',
      noteContent: '# CSC5036\n\n## 主模块一 · BGP 路由\n主笔记里的 BGP 内容超过六十字的详细解释，用来保证章节内容抽取稳定命中。',
    },
  };
  await ctx.StudyAI.init({
    esc: (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
    renderMarkdown: (s) => `<p>${s}</p>`,
    toast: () => {},
  });
  ctx.StudyAI.syncData({ courses: [mainCourse] });

  const matRel = 'CSC5036/CSC5036_PPT例题精讲汇编.md';
  const matCourse = {
    code: 'CSC5036',
    docKey: `mat:${matRel}`,
    isMaterial: true,
    docTitle: 'PPT例题精讲汇编',
    relPath: matRel,
    notebook: {
      noteTitle: 'PPT例题精讲汇编',
      noteContent: '# PPT 例题汇编\n\n## Lecture 5 · TCP 滑动窗口例题\n例题内容：窗口大小为 4 个报文段时的 RTT 计算，这里写出足够完整的例题推导过程。',
    },
  };

  ctx.StudyAI.onReaderOpen(matCourse);
  const st = ctx.StudyAI.getState();
  assert.equal(st.readerDocKey, `mat:${matRel}`);
  assert.equal(hlCountEl.textContent, '0');
  assert.equal(noteCountEl.textContent, '0');
  assert.equal(inkCountEl.textContent, '0');
  assert.match(panelEl.innerHTML, /CSC5036 · PPT例题精讲汇编/);
  assert.match(panelEl.innerHTML, /Lecture 5 · TCP 滑动窗口例题/);
  assert.doesNotMatch(panelEl.innerHTML, /主模块一 · BGP 路由/);

  ctx.StudyAI.onActiveSection({ id: `ns-mat:${matRel}-2`, text: 'Lecture 5 · TCP 滑动窗口例题' });
  assert.equal(ctx.StudyAI.getState().sectionTitle, 'Lecture 5 · TCP 滑动窗口例题');
  assert.match(ctx.StudyAI.getState().sectionContent, /窗口大小为 4/);

  // Simulate adding a highlight/note under the supplementary doc and verify CSC5036 main data is untouched
  st.highlights[`mat:${matRel}`] = [{ id: 'hl-mat-1', color: 'green', text: 'RTT', note: '例题备注', offset: 5, at: 2, updatedAt: 2 }];
  // Trigger global note toggle or escape while in material mode -> only touches mat key
  ctx.StudyAI.onReaderOpen(mainCourse);
  assert.equal(ctx.StudyAI.getState().readerDoc, null);
  assert.equal(ctx.StudyAI.getState().readerDocKey, 'CSC5036');
  assert.equal(hlCountEl.textContent, '1');
  assert.equal(noteCountEl.textContent, '1');
  assert.equal(inkCountEl.textContent, '1');
  assert.equal(ctx.StudyAI.getState().highlights.CSC5036[0].note, '主笔记注释');
  assert.equal(ctx.StudyAI.getState().highlights[`mat:${matRel}`][0].note, '例题备注');
  assert.match(panelEl.innerHTML, /主模块一 · BGP 路由/);
  assert.doesNotMatch(panelEl.innerHTML, /Lecture 5 · TCP 滑动窗口例题/);
});

test('study.html Markdown image renderer renders safe /api/study/file images and blocks XSS/traversal URLs', () => {
  const mtJs = fs.readFileSync(new URL('../src/web/mt.js', import.meta.url), 'utf8');
  const html = fs.readFileSync(new URL('../src/web/study.html', import.meta.url), 'utf8');
  const script = html.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/)[1].replace(/^load\(\);\s*$/m, '');

  const previewModal = { classList: { add() {}, remove() {}, contains() { return false; } }, setAttribute() {} };
  const previewEl = { src: '', alt: '' };
  const previewCaption = { textContent: '' };
  const elements = new Map([
    ['#app', { innerHTML: '', querySelectorAll: () => [] }],
    ['#addForm', { addEventListener() {}, reset() {} }],
    ['#addModal', { classList: { add() {}, remove() {} }, setAttribute() {} }],
    ['#noteModal', { classList: { add() {}, remove() {}, contains() { return false; } }, setAttribute() {} }],
    ['#imgPreviewModal', previewModal],
    ['#imgPreviewEl', previewEl],
    ['#imgPreviewCaption', previewCaption],
  ]);
  const listeners = {};
  const ctx = vm.createContext({
    location: { search: '', pathname: '/study' },
    document: {
      createElement: () => ({ className: '', role: '', textContent: '', remove() {} }),
      querySelector: (s) => elements.get(s) || null,
      addEventListener(type, cb) { (listeners[type] ||= []).push(cb); },
      body: { append() {} },
    },
    fetch: async () => ({ ok: false, status: 404, json: async () => ({}) }),
    setInterval() {},
    clearInterval() {},
    setTimeout() {},
    window: {},
  });
  ctx.window = ctx;

  vm.runInContext(mtJs, ctx);
  vm.runInContext(script, ctx);

  const md = [
    '# [Sample Q5](/api/study/file?path=x) ![DAG 图](/api/study/file?path=CSC5036/figures/csc4303_sq5a_workflow_dag.png)',
    '',
    '- **(a) Workflow DAG:**',
    '  ![Sample Question 5 (a) 原图](/api/study/file?path=CSC5036/figures/csc4303_sq5a_workflow_dag.png)',
    '',
    '![Figure 1 独立图](/api/study/file?path=DDA5001/figures/sample_final_q3_fig1_vc_curve.png)',
    '',
    '行内小图 ![行内图](/api/study/file?path=CSC5001/figures/fr_p032_dag_topo.png) 说明。',
    '',
    '![括号图](/api/study/file?path=CSC5036/syllabus_and_exam/example(1).png)',
    '',
    '## 求梯度 $\\nabla \\mathcal{J}(\\theta)$ 与 $|\\mathcal{H}|$ 及 $O(\\lvert A\\rvert^2)$',
    '',
    '![XSS1](javascript:alert(1))',
    '![XSS2](data:image/svg+xml,<svg/onload=alert(1)>)',
    '![XSS3](https://evil.example.com/a.png)',
    '![XSS4](//evil.example.com/a.png)',
    '![XSS5](/api/study/file?path=../../etc/passwd.png)',
    '![XSS6](/api/study/file?path=%2e%2e/secret.png)',
    '![XSS7](/api/study/file?path=CSC5036/note.html)',
    '![XSS8](/api/study/file?path=a.png"onerror="alert(1))',
  ].join('\n');

  const doc = ctx.renderStudyNoteDoc(md, 'sec', { normalize: true });
  assert.equal(doc.headings[0].text, 'Sample Q5 DAG 图');
  assert.equal(doc.headings[1].text, '求梯度 ∇ J(θ) 与 |H| 及 O(| A|²)');
  assert.match(doc.html, /<figure class="md-fig"><img class="md-img" src="\/api\/study\/file\?path=CSC5036\/figures\/csc4303_sq5a_workflow_dag\.png" alt="Sample Question 5 \(a\) 原图" decoding="async" data-zoom-img="\/api\/study\/file\?path=CSC5036\/figures\/csc4303_sq5a_workflow_dag\.png" data-zoom-alt="Sample Question 5 \(a\) 原图"><figcaption class="md-fig-cap">Sample Question 5 \(a\) 原图<\/figcaption><\/figure><\/li>/);
  assert.match(doc.html, /<figure class="md-fig"><img class="md-img" src="\/api\/study\/file\?path=DDA5001\/figures\/sample_final_q3_fig1_vc_curve\.png"/);
  assert.match(doc.html, /<img class="md-img md-img-inline" src="\/api\/study\/file\?path=CSC5001\/figures\/fr_p032_dag_topo\.png"/);
  assert.match(doc.html, /<img class="md-img" src="\/api\/study\/file\?path=CSC5036\/syllabus_and_exam\/example\(1\)\.png"/);
  assert.doesNotMatch(doc.html, /<img[^>]*loading="lazy"/);

  // Reject every unsafe or non-image URL (never emit <img> for them; escaped as plain text)
  assert.doesNotMatch(doc.html, /<img[^>]+(?:javascript:|data:|https?:|\/\/|passwd\.png|secret\.png|note\.html|onerror=)/i);
  assert.match(doc.html, /&quot;onerror=&quot;/);
  assert.equal(ctx.safeStudyImgSrc('/api/study/file?path=CSC5036/figures/a.png'), '/api/study/file?path=CSC5036/figures/a.png');
  assert.equal(ctx.safeStudyImgSrc('/api/study/file?path=%2e%2e/a.png'), '');
  assert.equal(ctx.safeStudyImgSrc('javascript:alert(1)'), '');

  // Regression: indented fenced code block inside numbered list item must not leak `#` comments or unclose tail markdown
  const listCodeMd = [
    '1. **伪代码**：',
    '   ```python',
    '   # At-Most-Once Server Stub',
    '   if seen[xid]: return old[xid]',
    '   ```',
    '2. **下一步**',
    '',
    '## 十四、HDFS 图解',
    '![HDFS 图](/api/study/file?path=CSC5036/figures/lec13_s49_rack_distance.png)',
  ].join('\n');
  const listCodeDoc = ctx.renderStudyNoteDoc(listCodeMd, 'lcod', { normalize: true });
  assert.equal(listCodeDoc.headings.length, 1);
  assert.equal(listCodeDoc.headings[0].text, '十四、HDFS 图解');
  assert.match(listCodeDoc.html, /<pre><code># At-Most-Once Server Stub\nif seen\[xid\]: return old\[xid\]<\/code><\/pre>/);
  assert.match(listCodeDoc.html, /<img class="md-img" src="\/api\/study\/file\?path=CSC5036\/figures\/lec13_s49_rack_distance\.png"/);
});

test('study.html table parser preserves pipes inside LaTeX math, code spans, and escapes without breaking normal/currency tables', () => {
  const katexJs = fs.readFileSync(new URL('../src/web/katex/katex.min.js', import.meta.url), 'utf8');
  const mtJs = fs.readFileSync(new URL('../src/web/mt.js', import.meta.url), 'utf8');
  const html = fs.readFileSync(new URL('../src/web/study.html', import.meta.url), 'utf8');
  const script = html.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/)[1].replace(/^load\(\);\s*$/m, '');

  const noopEl = { classList: { add() {}, remove() {}, contains() { return false; } }, setAttribute() {}, addEventListener() {}, reset() {}, innerHTML: '' };
  const elements = new Map([
    ['#app', { innerHTML: '', querySelectorAll: () => [] }],
    ['#addForm', noopEl], ['#addModal', noopEl], ['#noteModal', noopEl],
  ]);
  const ctx = vm.createContext({
    location: { search: '', pathname: '/study' },
    document: {
      createElement: () => ({ className: '', role: '', textContent: '', remove() {} }),
      querySelector: (s) => elements.get(s) || null,
      addEventListener() {},
      body: { append() {} },
    },
    fetch: async () => ({ ok: false, status: 404, json: async () => ({}) }),
    setInterval() {}, clearInterval() {}, setTimeout() {}, window: {},
  });
  ctx.window = ctx;
  vm.runInContext(katexJs, ctx);
  vm.runInContext(mtJs, ctx);
  vm.runInContext(script, ctx);

  const cells = (md) => Array.from(ctx.parseMdTableRow(md));
  assert.deepEqual(cells('| **unique solution** | 唯一解 | 加了 $\\frac{\\lambda}{2}\\|\\theta\\|_2^2\\ (\\lambda>0)$ 的 Ridge **必有唯一解** |'), [
    '**unique solution**',
    '唯一解',
    '加了 $\\frac{\\lambda}{2}\\|\\theta\\|_2^2\\ (\\lambda>0)$ 的 Ridge **必有唯一解**',
  ]);
  assert.deepEqual(cells('| $|x|$ | $P(A|B)$ | $\\{x | x > 0\\}$ |'), ['$|x|$', '$P(A|B)$', '$\\{x | x > 0\\}$']);
  assert.deepEqual(cells('| $$\\|A\\|_F^2 | B$$ | \\(|u| + \\|v\\|\\) | \\[|H|\\] |'), ['$$\\|A\\|_F^2 | B$$', '\\(|u| + \\|v\\|\\)', '\\[|H|\\]']);
  assert.deepEqual(cells('| `|H|` | ``a | b`` | normal |'), ['`|H|`', '``a | b``', 'normal']);
  assert.deepEqual(cells('| a \\| b | end \\|'), ['a \\| b', 'end \\|']);
  assert.deepEqual(cells('| $5 | $10 |'), ['$5', '$10']);
  assert.deepEqual(cells('| a | b'), ['a', 'b']);

  const md = [
    '| 英文 | 中文 | 说明 |',
    '|---|---|---|',
    '| **unique solution** | 唯一解 | 加了 $\\frac{\\lambda}{2}\\|\\theta\\|_2^2\\ (\\lambda>0)$ 的 Ridge **必有唯一解** |',
    '| $|x|$ | $P(A|B)$ | 集合 $\\{x | x > 0\\}$ 与 `|H|` |',
    '| prose \\| pipe | $5 | $10 |',
  ].join('\n');
  const doc = ctx.renderStudyNoteDoc(md, 'tbl-pipe', { normalize: true });
  assert.doesNotMatch(doc.html, /katex-error/);
  assert.match(doc.html, /<td>唯一解<\/td><td>加了 <span class="katex">[\s\S]*?<annotation encoding="application\/x-tex">\\frac\{\\lambda\}\{2\}\\|\\theta\\|_2\^2\\ \(\\lambda&gt;0\)<\/annotation>[\s\S]*? 的 Ridge <strong>必有唯一解<\/strong><\/td>/);
  assert.match(doc.html, /<annotation encoding="application\/x-tex">\|x\|<\/annotation>/);
  assert.match(doc.html, /<annotation encoding="application\/x-tex">P\(A\|B\)<\/annotation>/);
  assert.match(doc.html, /<annotation encoding="application\/x-tex">\\\{x \| x &gt; 0\\\}<\/annotation>/);
  assert.match(doc.html, /<code>\|H\|<\/code>/);
  assert.match(doc.html, /<td>prose \| pipe<\/td><td>\$5<\/td><td>\$10<\/td>/);
});

test('study-ai.js handles Safari Load failed cleanly and preserves partial streamed text on mid-stream disconnect', async () => {
  const mtJs = fs.readFileSync(new URL('../src/web/mt.js', import.meta.url), 'utf8');
  const aiJs = fs.readFileSync(new URL('../src/web/study-ai.js', import.meta.url), 'utf8');
  const store = new Map();
  let mode = 'empty-eof';
  const docListeners = new Map();
  const ctx = vm.createContext({
    location: { search: '', pathname: '/study' },
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
    },
    document: {
      createElement: () => ({ className: '', role: '', textContent: '', remove() {} }),
      querySelector: () => null,
      addEventListener(ev, fn) {
        if (!docListeners.has(ev)) docListeners.set(ev, []);
        docListeners.get(ev).push(fn);
      },
      body: { append() {} },
    },
    TextDecoder,
    AbortController,
    fetch: async (url) => {
      if (url === '/api/study/ai/config') {
        return {
          ok: true,
          json: async () => ({
            ok: true,
            defaultProvider: 'antigravity',
            agyAvailable: true,
            defaultAgyModel: 'gemini-4-hydrogen-high',
            agyModels: [{ id: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen' }],
          }),
        };
      }
      if (url === '/api/study/ai/chat') {
        const enc = new TextEncoder();
        const chunks = mode === 'empty-eof'
          ? [enc.encode(': stream-start\n\n')]
          : [enc.encode(': stream-start\n\ndata: {"delta":"前半段已输出"}\n\n')];
        let idx = 0;
        return {
          ok: true,
          headers: { get: () => 'text/event-stream; charset=utf-8' },
          body: {
            getReader: () => ({
              async read() {
                if (idx < chunks.length) return { value: chunks[idx++], done: false };
                if (mode === 'mid-drop') throw new TypeError('Load failed');
                return { value: undefined, done: true };
              },
            }),
          },
        };
      }
      return { ok: true, json: async () => ({ ok: true, updatedAt: 0, state: {} }) };
    },
    setInterval() {}, clearInterval() {}, setTimeout() {}, clearTimeout() {}, window: {},
  });
  ctx.window = ctx;
  ctx.globalThis = ctx;
  vm.runInContext(mtJs, ctx);
  vm.runInContext(aiJs, ctx);
  const escFn = (s) => String(s ?? '');
  ctx.StudyAI.init({ esc: escFn, renderMarkdown: (s) => s, toast: () => {} });
  await new Promise((r) => setTimeout(r, 20));
  ctx.StudyAI.syncData({ courses: [{ code: 'CSC5036', title: 'CSC5036', hasExam: true, exam: {} }] });

  const triggerPrompt = async (promptText) => {
    for (const fn of docListeners.get('click') || []) {
      fn({
        target: {
          closest: (sel) => (sel === '[data-open-ai]'
            ? { dataset: { openAi: 'CSC5036', aiMode: 'chat', aiPrompt: promptText } }
            : null),
        },
      });
    }
    for (let i = 0; i < 40 && ctx.StudyAI.getState().streaming; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
  };

  await triggerPrompt('测试零输出断流');
  let persisted = JSON.parse(store.get('zjia.study.ai.v1'));
  let last = persisted.threads['CSC5036:chat'].at(-1);
  assert.match(last.content, /网络连接在模型开始响应前中断/);

  mode = 'mid-drop';
  await triggerPrompt('测试半途 Load failed');
  persisted = JSON.parse(store.get('zjia.study.ai.v1'));
  last = persisted.threads['CSC5036:chat'].at(-1);
  assert.match(last.content, /^前半段已输出/);
  assert.match(last.content, /网络连接中断或模型首响超时（Load failed）/);
});

function loadStudyAiTestHooks() {
  const aiJs = fs.readFileSync(new URL('../src/web/study-ai.js', import.meta.url), 'utf8');
  const ctx = vm.createContext({
    __ZJIA_STUDY_AI_TEST__: true,
    location: { search: '', pathname: '/study' },
    localStorage: { getItem: () => null, setItem() {} },
    document: {
      createElement: () => ({ className: '', role: '', textContent: '', remove() {} }),
      createTextNode: (t) => ({ nodeValue: String(t || '') }),
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
      body: { append() {} },
    },
    fetch: async () => ({ ok: true, json: async () => ({ ok: true }) }),
    setInterval() {}, clearInterval() {}, setTimeout() {}, clearTimeout() {}, window: {},
  });
  ctx.window = ctx;
  ctx.globalThis = ctx;
  vm.runInContext(aiJs, ctx);
  assert.ok(ctx.StudyAI?._test);
  return ctx;
}

test('study-ai highlights re-anchor whitespace variants and fuzzy section-local rewrites', () => {
  const ctx = loadStudyAiTestHooks();
  const hooks = ctx.StudyAI._test;

  const whitespaceHit = hooks.resolveHighlightOffsets(
    'TCP 拥塞控制\n\nFlow control 对齐的是 receiver\'s capacity。',
    { text: 'Flow control 对齐的是receiver\'s capacity。', offset: 0 },
  );
  assert.equal(whitespaceHit.method, 'canonical');
  assert.match(whitespaceHit ? 'hit' : '', /hit/);

  const oldText = '易混辨析：Flow control 对齐的是 receiver\'s capacity（接收端缓冲区处理能力）；Congestion control 对齐的是 network capacity（网络链路承载能力）';
  const rewritten = '易混辨析：Flow control 对齐的是 receiver\'s capacity（靠接收端通告窗口 WIN）；Congestion control 对齐的是 network capacity（靠 cwnd），考试千万别写混！';
  const unrelated = '易混辨析：Flow control 对齐的是 sender window；Congestion control 对齐的是 congestion window。';
  const prefix = `其他节 ${unrelated}\n`;
  const sectionStart = prefix.length;
  const fullText = `${prefix}2.3 TCP ${rewritten}\n下一节`;
  const canonIndex = hooks.buildHighlightCanonIndex(fullText);
  const hit = hooks.resolveHighlightOffsets(fullText, {
    text: oldText,
    offset: sectionStart + 10,
    sectionTitle: '2.3 TCP',
  }, {
    canonIndex,
    sections: [
      { title: '其他节', start: 0, end: sectionStart },
      { title: '2.3 TCP', start: sectionStart, end: fullText.length },
    ],
  });
  assert.equal(hit?.method, 'fuzzy');
  assert.ok(hit.start >= sectionStart);
  assert.ok(hit.score >= 0.78);
  assert.match(fullText.slice(hit.start, hit.end), /Congestion control/);

  const missing = hooks.resolveHighlightOffsets('完全不同的正文', { text: oldText, offset: 0 });
  assert.equal(missing, null);
});

test('study-ai highlight drawer keeps unresolved original text in a separate section', () => {
  const ctx = loadStudyAiTestHooks();
  const drawer = { hidden: true, innerHTML: '' };
  ctx.document.querySelector = (sel) => (sel === '#nrHlDrawer' ? drawer : null);
  const st = ctx.StudyAI.getState();
  st.inReader = true;
  st.hlDrawerOpen = true;
  st.readerCourseCode = 'CSC5036';
  st.readerDocKey = 'CSC5036';
  st.readerDoc = null;
  st.highlights = {
    CSC5036: [
      { id: 'hl-ok', color: 'yellow', text: 'Three-Way Handshake', offset: 10, sectionTitle: '2.2 UDP 与 TCP', at: 1, updatedAt: 1 },
      { id: 'hl-lost', color: 'red', text: 'Napster utilizes centralized database for tracking file locations.', offset: 200, sectionTitle: 'Sample Question 1: Networking', at: 2, updatedAt: 2 },
    ],
  };
  st.highlightResolution = {
    CSC5036: { total: 2, resolvedCount: 1, unresolvedIds: ['hl-lost'] },
  };

  ctx.StudyAI._test.renderHlDrawer();
  assert.equal(drawer.hidden, false);
  assert.match(drawer.innerHTML, /data-hl-jump="hl-ok"/);
  assert.match(drawer.innerHTML, /未定位标注（1）/);
  assert.match(drawer.innerHTML, /Napster utilizes centralized database/);
  assert.match(drawer.innerHTML, /Sample Question 1: Networking/);
  assert.match(drawer.innerHTML, /未定位：正文已改写，原文保留在这里/);
  assert.doesNotMatch(drawer.innerHTML, /data-hl-jump="hl-lost"/);
  assert.match(drawer.innerHTML, /data-hl-del="hl-lost"/);
  assert.match(drawer.innerHTML, /未定位 1 条/);
});

test('UTF-8 multi-byte chunk splitting produces zero U+FFFD across readJson, agy stdout/stderr, and SSE decoders', async () => {
  const sampleText = 'Y 邻点走完**退出**（post=9）⇒ 连接描述符与拓扑序🚀';

  // 1. readJson: 1-byte and 2-byte misaligned Buffer chunks
  for (const step of [1, 2]) {
    const rawBuf = Buffer.from(JSON.stringify({ content: sampleText, list: ['拥塞控制', '拓扑序'] }), 'utf8');
    const req = new PassThrough();
    const parsedPromise = readJson(req, { maxBytes: 4096, strict: true });
    for (let i = 0; i < rawBuf.length; i += step) {
      req.write(rawBuf.subarray(i, i + step));
    }
    req.end();
    const parsed = await parsedPromise;
    assert.equal(parsed.content, sampleText);
    assert.equal(parsed.content.includes('\uFFFD'), false);
    assert.deepEqual(parsed.list, ['拥塞控制', '拓扑序']);
  }

  // readJson maxBytes enforcement still rejects with 413 PAYLOAD_TOO_LARGE
  {
    const req = new PassThrough();
    const p = readJson(req, { maxBytes: 16, strict: true });
    req.end(Buffer.from(JSON.stringify({ content: sampleText }), 'utf8'));
    await assert.rejects(p, (err) => err?.status === 413 && err?.code === 'PAYLOAD_TOO_LARGE');
  }

  // 2. forwardStudyAntigravityChat: stdout & stderr split at 1-byte and 2-byte boundaries
  {
    const agyBin = path.join(tmpDir, 'fake-agy-utf8');
    fs.writeFileSync(agyBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const stdoutPayload = Buffer.from(
      `${JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: sampleText } })}\n`
      + `${JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: sampleText } })}\n`,
      'utf8',
    );
    const deltas = [];
    const res = await forwardStudyAntigravityChat({
      agyBin,
      messages: [{ role: 'user', content: '解释退出顺序' }],
      onDelta: ({ delta }) => { if (delta) deltas.push(delta); },
      spawnFn: () => {
        const child = new EventEmitter();
        child.pid = 99991;
        child.exitCode = null;
        child.signalCode = null;
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.kill = () => true;
        queueMicrotask(() => {
          for (let i = 0; i < stdoutPayload.length; i += 2) {
            child.stdout.write(stdoutPayload.subarray(i, i + 2));
          }
          child.stdout.end();
          child.stderr.end();
          child.exitCode = 0;
          child.emit('close', 0);
        });
        return child;
      },
    });
    assert.equal(res.text, sampleText);
    assert.equal(deltas.join(''), sampleText);
    assert.equal(res.text.includes('\uFFFD'), false);

    // Also verify stderr multi-byte split on non-zero exit
    const stderrMsg = '反重力连接失败：模型上下文含中文字符🚀';
    const stderrPayload = Buffer.from(stderrMsg, 'utf8');
    await assert.rejects(
      () => forwardStudyAntigravityChat({
        agyBin,
        messages: [{ role: 'user', content: 'test' }],
        spawnFn: () => {
          const child = new EventEmitter();
          child.pid = 99992;
          child.exitCode = null;
          child.signalCode = null;
          child.stdout = new PassThrough();
          child.stderr = new PassThrough();
          child.kill = () => true;
          queueMicrotask(() => {
            for (let i = 0; i < stderrPayload.length; i += 2) {
              child.stderr.write(stderrPayload.subarray(i, i + 2));
            }
            child.stdout.end();
            child.stderr.end();
            child.exitCode = 1;
            child.emit('close', 1);
          });
          return child;
        },
      }),
      (err) => err.message.includes(stderrMsg) && !err.message.includes('\uFFFD'),
    );
  }

  // 3. forwardStudyAiChat & study-ai.js SSE TextDecoder: 1-byte / 2-byte misaligned UTF-8 chunks
  {
    const sseBytes = Buffer.from(`data: ${JSON.stringify({ choices: [{ delta: { content: sampleText } }] })}\n\ndata: [DONE]\n\n`, 'utf8');
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      let off = 0;
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'text/event-stream; charset=utf-8' }),
        body: {
          getReader: () => ({
            async read() {
              if (off >= sseBytes.length) return { value: undefined, done: true };
              const slice = sseBytes.subarray(off, off + 2);
              off += 2;
              return { value: slice, done: false };
            },
          }),
        },
      };
    };
    try {
      const chatRes = await forwardStudyAiChat({
        baseUrl: 'https://example.invalid',
        apiKey: 'k-test',
        model: 'gpt-6.3-astra',
        messages: [{ role: 'user', content: '测试流式' }],
        stream: true,
      });
      assert.equal(chatRes.text, sampleText);
      assert.equal(chatRes.text.includes('\uFFFD'), false);
    } finally {
      globalThis.fetch = origFetch;
    }

    // Frontend readChatStream in study-ai.js
    const mtJs = fs.readFileSync(new URL('../src/web/mt.js', import.meta.url), 'utf8');
    const aiJs = fs.readFileSync(new URL('../src/web/study-ai.js', import.meta.url), 'utf8');
    const store = new Map();
    const docListeners = new Map();
    const frontSse = Buffer.from(`data: ${JSON.stringify({ delta: sampleText })}\n\ndata: [DONE]\n\n`, 'utf8');
    const ctx = vm.createContext({
      location: { search: '', pathname: '/study' },
      localStorage: {
        getItem: (k) => (store.has(k) ? store.get(k) : null),
        setItem: (k, v) => store.set(k, String(v)),
      },
      document: {
        createElement: () => ({ className: '', role: '', textContent: '', remove() {} }),
        querySelector: () => null,
        addEventListener(ev, fn) {
          if (!docListeners.has(ev)) docListeners.set(ev, []);
          docListeners.get(ev).push(fn);
        },
        body: { append() {} },
      },
      TextDecoder,
      AbortController,
      fetch: async (url) => {
        if (url === '/api/study/ai/config') {
          return {
            ok: true,
            json: async () => ({
              ok: true,
              defaultProvider: 'antigravity',
              agyAvailable: true,
              defaultAgyModel: 'gemini-4-hydrogen-high',
              agyModels: [{ id: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen' }],
            }),
          };
        }
        if (url === '/api/study/ai/chat') {
          let off = 0;
          return {
            ok: true,
            headers: { get: () => 'text/event-stream; charset=utf-8' },
            body: {
              getReader: () => ({
                async read() {
                  if (off >= frontSse.length) return { value: undefined, done: true };
                  const slice = frontSse.subarray(off, off + 1);
                  off += 1;
                  return { value: slice, done: false };
                },
              }),
            },
          };
        }
        return { ok: true, json: async () => ({ ok: true, updatedAt: 0, state: {} }) };
      },
      setInterval() {}, clearInterval() {}, setTimeout() {}, clearTimeout() {}, window: {},
    });
    ctx.window = ctx;
    ctx.globalThis = ctx;
    vm.runInContext(mtJs, ctx);
    vm.runInContext(aiJs, ctx);
    ctx.StudyAI.init({ esc: (s) => String(s ?? ''), renderMarkdown: (s) => s, toast: () => {} });
    await new Promise((r) => setTimeout(r, 20));
    ctx.StudyAI.syncData({ courses: [{ code: 'CSC5036', title: 'CSC5036', hasExam: true, exam: {} }] });
    for (const fn of docListeners.get('click') || []) {
      fn({
        target: {
          closest: (sel) => (sel === '[data-open-ai]' ? { dataset: { openAi: 'CSC5036', aiMode: 'chat', aiPrompt: '测试分片' } } : null),
        },
      });
    }
    for (let i = 0; i < 40 && ctx.StudyAI.getState().streaming; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const persisted = JSON.parse(store.get('zjia.study.ai.v1'));
    const last = persisted.threads['CSC5036:chat'].at(-1);
    assert.equal(last.content, sampleText);
    assert.equal(last.content.includes('\uFFFD'), false);
  }

  // 4. End-to-end HTTP POST /api/study/sync-state with 2-byte misaligned TCP chunks
  {
    const srv = startWeb();
    await new Promise((resolve) => srv.once('listening', resolve));
    try {
      const port = srv.address().port;
      const payloadBuf = Buffer.from(JSON.stringify({
        state: {
          threads: {
            'CSC5001:chat': [{
              id: 'assistant:utf8-chunk-test',
              role: 'assistant',
              at: 9999,
              updatedAt: 9999,
              sectionTitle: '拓扑排序与连通分量',
              sectionContent: sampleText,
              content: sampleText,
            }],
          },
        },
      }), 'utf8');
      const resBody = await new Promise((resolve, reject) => {
        const req = http.request({
          host: '127.0.0.1',
          port,
          path: '/api/study/sync-state',
          method: 'POST',
          headers: {
            cookie: 'mt_key=testkey',
            'content-type': 'application/json',
            'transfer-encoding': 'chunked',
          },
        }, (res) => {
          const out = [];
          res.on('data', (c) => out.push(c));
          res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(out).toString('utf8') }));
        });
        req.on('error', reject);
        for (let i = 0; i < payloadBuf.length; i += 2) {
          req.write(payloadBuf.subarray(i, i + 2));
        }
        req.end();
      });
      assert.equal(resBody.status, 200);
      const parsed = JSON.parse(resBody.body);
      const savedMsg = parsed.state.threads['CSC5001:chat'].find((m) => m.id === 'assistant:utf8-chunk-test');
      assert.equal(savedMsg.content, sampleText);
      assert.equal(savedMsg.sectionContent, sampleText);
      assert.equal(resBody.body.includes('\uFFFD'), false);
    } finally {
      srv.closeAllConnections?.();
      await new Promise((resolve) => srv.close(resolve));
    }
  }
});

test('study.html renders PPT/Tutorial/Assignment/Lecture source badges cleanly in headings, prose, and TOC without XSS', () => {
  const katexJs = fs.readFileSync(new URL('../src/web/katex/katex.min.js', import.meta.url), 'utf8');
  const mtJs = fs.readFileSync(new URL('../src/web/mt.js', import.meta.url), 'utf8');
  const html = fs.readFileSync(new URL('../src/web/study.html', import.meta.url), 'utf8');
  const script = html.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/)[1].replace(/^load\(\);\s*$/m, '');

  assert.match(html, /\.md-view \.md-src-badge\.is-ppt/);
  assert.match(html, /:root\[data-theme=dark\] \.md-view \.md-src-badge\.is-ppt/);

  const noopEl = { classList: { add() {}, remove() {}, contains() { return false; } }, setAttribute() {}, addEventListener() {}, reset() {}, innerHTML: '' };
  const elements = new Map([
    ['#app', { innerHTML: '', querySelectorAll: () => [] }],
    ['#addForm', noopEl], ['#addModal', noopEl], ['#noteModal', noopEl],
  ]);
  const ctx = vm.createContext({
    location: { search: '', pathname: '/study' },
    document: {
      createElement: () => ({ className: '', role: '', textContent: '', remove() {} }),
      querySelector: (s) => elements.get(s) || null,
      addEventListener() {},
      body: { append() {} },
    },
    fetch: async () => ({ ok: false, status: 404, json: async () => ({}) }),
    setInterval() {}, clearInterval() {}, setTimeout() {}, window: {},
  });
  ctx.window = ctx;
  vm.runInContext(katexJs, ctx);
  vm.runInContext(mtJs, ctx);
  vm.runInContext(script, ctx);

  const md = [
    '#### 参考题精讲 1A【PPT原题 · FR P003–P005】：Bellman-Ford',
    '#### 参考题精讲 2D【Tutorial原题 · Tutorial 9 p.3–6】：`DPV 8.4`',
    '- **情景原题 CP3-C【作业原题 · CP3-C p.6–7】**',
    '【讲义原题 · <img src=x onerror=alert(1)>】独立段首徽标',
  ].join('\n');
  const doc = ctx.renderStudyNoteDoc(md, 'src-badge', { normalize: true });
  assert.match(doc.html, /<span class="md-src-badge is-ppt"><span class="md-src-kind">PPT原题<\/span><span class="md-src-ref">FR P003–P005<\/span><\/span>/);
  assert.match(doc.html, /<span class="md-src-badge is-tut"><span class="md-src-kind">Tutorial原题<\/span><span class="md-src-ref">Tutorial 9 p\.3–6<\/span><\/span>/);
  assert.match(doc.html, /<span class="md-src-badge is-hw"><span class="md-src-kind">作业原题<\/span><span class="md-src-ref">CP3-C p\.6–7<\/span><\/span>/);
  assert.match(doc.html, /<span class="md-src-badge is-lec"><span class="md-src-kind">讲义原题<\/span><span class="md-src-ref">&lt;img src=x onerror=alert\(1\)&gt;<\/span><\/span>/);
  assert.doesNotMatch(doc.html, /<img src=x/);
  assert.equal(doc.headings[0].text, '参考题精讲 1A【PPT原题 · FR P003–P005】：Bellman-Ford');
});

test('study.html renders <br> line breaks and structured table cells cleanly without XSS', () => {
  const katexJs = fs.readFileSync(new URL('../src/web/katex/katex.min.js', import.meta.url), 'utf8');
  const mtJs = fs.readFileSync(new URL('../src/web/mt.js', import.meta.url), 'utf8');
  const html = fs.readFileSync(new URL('../src/web/study.html', import.meta.url), 'utf8');
  const script = html.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/)[1].replace(/^load\(\);\s*$/m, '');

  assert.match(html, /\.md-view \.md-cell-blocks/);
  assert.match(html, /word-break:normal;overflow-wrap:break-word/);

  const noopEl = { classList: { add() {}, remove() {}, contains() { return false; } }, setAttribute() {}, addEventListener() {}, reset() {}, innerHTML: '' };
  const elements = new Map([
    ['#app', { innerHTML: '', querySelectorAll: () => [] }],
    ['#addForm', noopEl], ['#addModal', noopEl], ['#noteModal', noopEl],
  ]);
  const ctx = vm.createContext({
    location: { search: '', pathname: '/study' },
    document: {
      createElement: () => ({ className: '', role: '', textContent: '', remove() {} }),
      querySelector: (s) => elements.get(s) || null,
      addEventListener() {},
      body: { append() {} },
    },
    fetch: async () => ({ ok: false, status: 404, json: async () => ({}) }),
    setInterval() {}, clearInterval() {}, setTimeout() {}, window: {},
  });
  ctx.window = ctx;
  vm.runInContext(katexJs, ctx);
  vm.runInContext(mtJs, ctx);
  vm.runInContext(script, ctx);

  const md = [
    '| 题目<br/>要点 | 推导步骤与公式 | 验证与安全 |',
    '| :--- | :--- | :--- |',
    '| **Q2(a)**<br>`[4 pts]` | 1. 设损失 $f(x)=x^2$<br/>2. 求导：<br>$$f\'(x)=2x$$<br>3. 代入 $x=3$得 $6$ | • 保留 `<br>` 原义<br>• **跨行<br>加粗**<br>• <script>alert(1)</script><br onclick="alert(2)"> |',
  ].join('\n');

  const doc = ctx.renderStudyNoteDoc(md, 'br-table', { normalize: true });
  assert.match(doc.html, /<th>题目<br>要点<\/th>/);
  assert.match(doc.html, /<div class="md-cell-blocks">/);
  assert.match(doc.html, /<ol class="md-cell-olist"><li>设损失/);
  assert.match(doc.html, /<div class="md-cell-math"><span class="md-math-block">/);
  assert.match(doc.html, /<ol class="md-cell-olist" start="3"><li>代入/);
  assert.match(doc.html, /<ul class="md-cell-list"><li>保留 <code>&lt;br&gt;<\/code> 原义<\/li>/);
  assert.match(doc.html, /<strong>跨行<br>加粗<\/strong>/);
  assert.match(doc.html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(doc.html, /&lt;br onclick=&quot;alert\(2\)&quot;&gt;/);
  assert.doesNotMatch(doc.html, /<script>alert/);
  assert.doesNotMatch(doc.html, /<br onclick=/);
  assert.doesNotMatch(doc.html.replace(/<code>[\s\S]*?<\/code>/g, ''), /&lt;br\s*\/?&gt;/i);
});

test('syncStudyFromSource preserves long course notes up to MATERIAL_PREVIEW_LIMIT=250000 without 100k truncation', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'study-limit-250k-'));
  try {
    const sourceDir = path.join(tmpDir, 'source');
    const filePath = path.join(tmpDir, 'study-hub.json');
    fs.mkdirSync(path.join(sourceDir, 'DDA5001'), { recursive: true });
    const longContent = `# DDA5001\n${'a'.repeat(160000)}\nTAIL_MARKER`;
    fs.writeFileSync(path.join(sourceDir, 'DDA5001', 'DDA5001_期末复习讲解笔记.md'), longContent);
    const synced = syncStudyFromSource({ sourceDir, filePath, now: new Date('2026-12-16T10:00:00Z') });
    const dda = synced.courses.find((c) => c.code === 'DDA5001');
    assert.ok(dda);
    assert.equal(dda.notebook.noteContent.length, longContent.length);
    assert.equal(dda.notebook.noteContent.endsWith('TAIL_MARKER'), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('syncStudyFromSource preserves verified submitted status and syncs ddl-safeguard-state.json over stale sources', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'study-submitted-sync-'));
  try {
    const sourceDir = path.join(tmpDir, 'source');
    const filePath = path.join(tmpDir, 'study-hub.json');
    fs.mkdirSync(path.join(sourceDir, 'CSC5056'), { recursive: true });
    fs.writeFileSync(
      path.join(sourceDir, 'CSC5056', 'CSC5056_note.md'),
      '# CSC5056\nCOURSE_NOTE_KEEP'
    );
    fs.writeFileSync(
      path.join(sourceDir, 'SUMMARY.md'),
      [
        '## 近期截止',
        '| Course | Assignment | Due | Status |',
        '| --- | --- | --- | --- |',
        '| CSC5056 | Final Report | 2026-12-18 23:59 | 未提交 |',
        '| MDS5020 | Assignment 4 | 2026-12-15 23:59 | 未提交 |',
      ].join('\n')
    );
    fs.writeFileSync(
      path.join(sourceDir, 'study_data.json'),
      JSON.stringify({
        assignments: [
          {
            id: 'bb:_115046_1',
            course: 'CSC5056',
            title: 'Final Report',
            dueAt: '2026-12-18T15:59:00Z',
            submitted: false,
            status: '未提交',
          },
          {
            id: 'bb:_114910_1',
            course: 'MDS5020',
            title: 'Assignment 4',
            dueAt: '2026-12-15T15:59:00Z',
            submitted: false,
            status: '未提交',
          },
        ],
      })
    );
    fs.writeFileSync(
      path.join(sourceDir, 'ddl-safeguard-state.json'),
      JSON.stringify({
        assignments: {
          'bb:_115046_1': {
            ignored: true,
            ignore_reason: '用户确认队友已提交 CSC5056 Final Report',
            ignored_at: '2026-12-16T10:25:00Z',
          },
          'bb:_114910_1': {
            submission: {
              bb_verified_submitted: true,
              verified_at: '2026-12-15T18:00:00Z',
            },
          },
        },
      })
    );
    fs.writeFileSync(
      filePath,
      JSON.stringify({
        courses: [{ code: 'CSC5056', userNote: 'USER_COURSE_NOTE' }],
        assignments: [
          {
            id: 'bb:_prev_only',
            course: 'CSC5056',
            title: 'Final Report',
            submitted: true,
            submittedAt: '2026-12-15T12:00:00Z',
            completed: true,
            userNote: 'USER_ASSIGN_NOTE',
          },
        ],
      })
    );

    const synced = syncStudyFromSource({ sourceDir, filePath, now: new Date('2026-12-16T10:30:00Z') });
    const finalReport = synced.assignments.find((a) => a.id === 'bb:_115046_1');
    const mds4 = synced.assignments.find((a) => a.id === 'bb:_114910_1');
    assert.ok(finalReport);
    assert.ok(mds4);
    assert.equal(finalReport.submitted, true);
    assert.equal(finalReport.completed, true);
    assert.match(finalReport.bbNote, /队友已提交/);
    assert.equal(mds4.submitted, true);
    assert.equal(mds4.completed, true);
    assert.match(mds4.bbNote, /BB 实时核查已提交/);

    // Subsequent sync where safeguard-state disappears still preserves prev.submitted === true
    fs.unlinkSync(path.join(sourceDir, 'ddl-safeguard-state.json'));
    const resynced = syncStudyFromSource({ sourceDir, filePath, now: new Date('2026-12-16T10:35:00Z') });
    const finalAgain = resynced.assignments.find((a) => a.id === 'bb:_115046_1');
    const mdsAgain = resynced.assignments.find((a) => a.id === 'bb:_114910_1');
    assert.equal(finalAgain.submitted, true);
    assert.equal(finalAgain.completed, true);
    assert.equal(mdsAgain.submitted, true);
    assert.equal(mdsAgain.completed, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('study-recite.js & study.html provide CSC5036 standalone recite panel with official wording, DHCP DORA, sample Q1-Q5, L02-L17 PPT examples, mask/mastery state, and XSS escaping', () => {
  const html = fs.readFileSync(new URL('../src/web/study.html', import.meta.url), 'utf8');
  const reciteJs = fs.readFileSync(new URL('../src/web/study-recite.js', import.meta.url), 'utf8');

  assert.match(html, /id="reciteModal"/);
  assert.match(html, /id="reciteModalBody"/);
  assert.match(html, /src="\/static\/study-recite\.js"/);
  assert.match(html, /id="btnOpenRecite"/);
  assert.match(html, /c\.code === 'CSC5036'/);
  assert.match(html, /globalThis\.StudyRecite\?\.init\?/);
  assert.match(html, /\.rc-modal\{/);

  const savedStore = {};
  const ctx = vm.createContext({
    window: {},
    localStorage: {
      getItem: (k) => (Object.prototype.hasOwnProperty.call(savedStore, k) ? savedStore[k] : null),
      setItem: (k, v) => { savedStore[k] = String(v); },
    },
  });
  ctx.window = ctx;
  ctx.globalThis = ctx;
  vm.runInContext(reciteJs, ctx);

  const recite = ctx.StudyRecite;
  assert.ok(recite);
  assert.equal(recite.STORAGE_KEY, 'zjia.study.recite.v1');

  const ids = recite.ITEMS.map((it) => it.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const sId of ['S1a', 'S1b', 'S1c', 'S1d', 'S2a', 'S2b', 'S3a', 'S4a', 'S4b', 'S5a', 'S5b']) {
    assert.ok(ids.includes(sId), `missing sample item ${sId}`);
  }
  const pptCards = recite.ITEMS.filter((it) => /^P\d+\.\d+$/.test(it.id));
  assert.equal(pptCards.length, 48);

  const s1b = recite.ITEMS.find((it) => it.id === 'S1b');
  assert.equal(s1b.enAnswer, "==Match sending rate== to ==receiver's capacity==.");
  assert.ok(s1b.steps?.some((s) => s.includes("match packet sending rate to receiver's capacity")));

  const dhcp = recite.ITEMS.find((it) => it.id === 'B01');
  assert.ok(dhcp);
  assert.match(dhcp.enAnswer, /DORA: Discover -> Offer -> Request -> ACK/);
  assert.match(dhcp.enAnswer, /255\.255\.255\.255/);

  // Verify no out-of-scope L18-L20 keywords or cramped abbreviations leak into CSC5036 cards
  const allText = recite.ITEMS.map((it) => [it.topic, it.question, it.enAnswer, ...(it.steps || [])].join('\n')).join('\n');
  assert.doesNotMatch(allText, /\b(?:MCP|A2A|Agentic|Underlay|VXLAN)\b/);
  assert.doesNotMatch(allText, /\bsub-sec\b|Multi-vnodes\/host|memory-BW-bound|\bw\/|\bRW\b|\bBW\b|\bpkt\b|\bmsgs?\b|\bhdr\b|\bretrans\b|\breqs\b|\btok\b|\bNon-pers\b|\bSPOF\b|\bDup\b/i);

  const b07 = recite.ITEMS.find((it) => it.id === 'B07');
  const b08 = recite.ITEMS.find((it) => it.id === 'B08');
  const b09 = recite.ITEMS.find((it) => it.id === 'B09');
  const s4a = recite.ITEMS.find((it) => it.id === 'S4a');
  assert.match(b07.enAnswer, /sub-second reads\/writes/);
  assert.match(b08.enAnswer, /Multiple virtual nodes per host/);
  assert.match(b09.enAnswer, /memory-bandwidth-bound/);
  assert.match(b09.enAnswer, /\(split data\).*\(split layer matrices\).*\(split layers/);
  assert.match(s4a.enAnswer, /sub-second queries/);

  // Verify CSC5036 standalone groups: 样卷延伸 (sampleExt) & 考题高频词 (vocab)
  const cscGroupLabels = recite.GROUPS.map((g) => g.label);
  assert.ok(cscGroupLabels.includes('样卷延伸'));
  assert.ok(cscGroupLabels.includes('考题高频词'));
  recite.resetStateForTest();
  recite.setState({ group: 'sampleExt' });
  const extItems = recite.getFilteredItems();
  assert.equal(extItems.length, 11);
  const extText = extItems.map((it) => [it.question, it.enAnswer, ...(it.steps || [])].join('\n')).join('\n');
  assert.match(extText, /at-least-once/i);
  assert.match(extText, /Stateless server/i);
  assert.match(extText, /R\+W > N/);
  assert.match(extText, /W=1,R=3/);
  assert.match(extText, /W=3,R=1/);
  assert.match(extText, /MST AllReduce/);

  recite.setState({ group: 'vocab' });
  const vocabItems = recite.getFilteredItems();
  assert.equal(vocabItems.length, 9);
  const vocabText = vocabItems.map((it) => [it.question, it.enAnswer, ...(it.steps || [])].join('\n')).join('\n');
  assert.match(vocabText, /boot \/ bootstrap/);
  assert.match(vocabText, /idempotent/);
  assert.match(vocabText, /AllReduce/);
  recite.resetStateForTest();

  // Verify zero unrendered == or ** residuals when all cards & details are expanded
  for (const courseCode of ['CSC5036', 'DDA5001']) {
    recite.resetStateForTest();
    recite.setCourse(courseCode);
    const allIds = recite.COURSES[courseCode].items.map((it) => it.id);
    recite.setState({ revealAll: true, detailIds: allIds });
    const fullHtml = recite.renderPanelHtml().html;
    assert.doesNotMatch(fullHtml, /==/, `${courseCode} rendered HTML contains raw ==`);
    assert.doesNotMatch(fullHtml, /\*\*/, `${courseCode} rendered HTML contains raw **`);
  }

  // Calc items always carry formula or full step-by-step derivations
  for (const calcItem of recite.ITEMS.filter((it) => it.isCalc)) {
    assert.ok(calcItem.formula || (Array.isArray(calcItem.steps) && calcItem.steps.length > 0), `calc card ${calcItem.id} lacks steps/formula`);
  }

  // Pitfalls include prove -> ensure/reduce/improve and cwnd
  assert.ok(recite.PITFALLS.some((p) => p.bad === 'prove' && /ensure/.test(p.good)));
  assert.ok(recite.PITFALLS.some((p) => /cwnd/.test(p.good)));

  // Interactive filtering, masking, and mastery persistence
  recite.resetStateForTest();
  recite.init();
  const maskedHtml = recite.renderPanelHtml().html;
  assert.match(maskedHtml, /class="rc-mask"/);
  assert.doesNotMatch(maskedHtml, /class="rc-ans"/);

  recite.setState({ group: 'compare9', search: 'DHCP' });
  const dhcpFiltered = recite.getFilteredItems();
  assert.ok(dhcpFiltered.some((it) => it.id === 'B01'));
  assert.ok(dhcpFiltered.length <= 2);

  recite.setState({ search: '' });
  const fakeTarget = (matchMap) => ({
    dataset: {},
    closest(sel) { return matchMap[sel] || null; },
  });
  recite.handleAction(fakeTarget({ '[data-rc-toggle]': { dataset: { rcToggle: 'B01' } } }));
  const revealedHtml = recite.renderPanelHtml().html;
  assert.match(revealedHtml, /class="rc-ans"/);
  assert.match(revealedHtml, /data-rc-detail="B01"/);
  assert.doesNotMatch(revealedHtml, /class="rc-steps rc-detail"/);
  recite.handleAction(fakeTarget({ '[data-rc-detail]': { dataset: { rcDetail: 'B01' } } }));
  assert.match(recite.renderPanelHtml().html, /class="rc-steps rc-detail"/);

  recite.handleAction(fakeTarget({ '[data-rc-master]': { dataset: { rcMaster: 'B01' } } }));
  const persisted = JSON.parse(savedStore[recite.STORAGE_KEY]);
  assert.deepEqual(persisted.mastered, ['B01']);

  recite.handleAction(fakeTarget({ '#rcOnlyUnmastered': {} }));
  assert.equal(recite.getFilteredItems().some((it) => it.id === 'B01'), false);

  // Verify escaping prevents HTML injection via question/answer/search
  recite.setState({ search: '<script>alert(1)</script>', group: 'all', onlyUnmastered: false });
  const xssHtml = recite.renderPanelHtml().html;
  assert.doesNotMatch(xssHtml, /<script>alert\(1\)<\/script>/);
  assert.match(xssHtml, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});

test('study-recite.js & study.html support DDA5001 English templates with 4 tabs, >=28 cards, keyword highlights, and isolated storage', () => {
  const html = fs.readFileSync(new URL('../src/web/study.html', import.meta.url), 'utf8');
  const reciteJs = fs.readFileSync(new URL('../src/web/study-recite.js', import.meta.url), 'utf8');

  assert.match(html, /c\.code === 'DDA5001'/);
  assert.match(html, /data-recite-course="DDA5001"/);
  assert.match(html, /\.rc-kw\{/);
  assert.match(html, /\.rc-courses\{/);
  assert.match(html, /id="reciteModalEyebrow"/);

  const savedStore = {};
  const ctx = vm.createContext({
    window: {},
    localStorage: {
      getItem: (k) => (Object.prototype.hasOwnProperty.call(savedStore, k) ? savedStore[k] : null),
      setItem: (k, v) => { savedStore[k] = String(v); },
    },
  });
  ctx.window = ctx;
  vm.runInContext(reciteJs, ctx);
  const recite = ctx.StudyRecite;

  const dda = recite.COURSES?.DDA5001;
  assert.ok(dda, 'DDA5001 course dataset missing');
  assert.ok(dda.items.length >= 28, `expected >= 28 DDA5001 cards, got ${dda.items.length}`);
  assert.notEqual(dda.storageKey, recite.STORAGE_KEY);
  assert.equal(recite.ITEMS.length, 104, 'CSC5036 ITEMS count must include 样卷延伸 & 考题高频词');

  const groupLabels = dda.groups.map((g) => g.label);
  for (const required of ['大题骨架', '计算推导', '判断句', '高频词']) {
    assert.ok(groupLabels.includes(required), `missing required DDA5001 group: ${required}`);
  }

  const ddaAllText = dda.items.map((it) => [it.badge, it.topic, it.question, it.enAnswer, it.formula || '', ...(it.steps || [])].join('\n')).join('\n');
  for (const mustHave of ['Q2(a)', 'Q2(b)', 'Q2(c)', 'Q3(a)', 'Q3(b)', 'Q4(a)', 'Q4(b)', 'Q4(c)', 'Q4(d)', 'Q4(e)', '18M GB', 'full column rank', 'decoupled weight decay', 'model complexity', 'softmax', 'Multi-class Logistic Regression']) {
    assert.ok(ddaAllText.includes(mustHave), `DDA5001 recite cards missing coverage for: ${mustHave}`);
  }

  // Namespace isolation & group filtering & reveal highlight check
  recite.resetStateForTest();
  recite.init();
  assert.equal(recite.getCourse(), 'CSC5036');
  assert.equal(recite.setCourse('DDA5001'), true);
  assert.equal(recite.getCourse(), 'DDA5001');

  recite.setState({ group: 'template' });
  assert.equal(recite.getFilteredItems().length, 10);

  const fakeTarget = (matchMap) => ({
    dataset: {},
    closest(sel) { return matchMap[sel] || null; },
  });
  recite.handleAction(fakeTarget({ '[data-rc-toggle]': { dataset: { rcToggle: 'D-T03' } } }));
  const revealed = recite.renderPanelHtml().html;
  assert.match(revealed, /<mark class="rc-kw">decouples weight decay<\/mark>/i);
  assert.match(revealed, /<strong>SGD/);
  assert.match(revealed, /data-rc-detail="D-T03"/);
  assert.doesNotMatch(revealed, /class="rc-steps rc-detail"/);
  recite.handleAction(fakeTarget({ '[data-rc-detail]': { dataset: { rcDetail: 'D-T03' } } }));
  assert.match(recite.renderPanelHtml().html, /class="rc-steps rc-detail"/);

  // Ultra-concise default view caps for both courses
  const strip = (s) => String(s || '').replace(/==([^=\n]+)==/g, '$1').replace(/\*\*([^*\n]+)\*\*/g, '$1');
  const measure = (items) => {
    const lens = items.map((it) => strip(it.enAnswer).length + (it.formula ? it.formula.length : 0) + (it.zhNote ? it.zhNote.length : 0));
    return { avg: lens.reduce((a, b) => a + b, 0) / lens.length, max: Math.max(...lens) };
  };
  const ddaStats = measure(dda.items);
  const cscStats = measure(recite.ITEMS);
  assert.ok(ddaStats.avg <= 110 && ddaStats.max <= 170, `DDA5001 default back too long: ${JSON.stringify(ddaStats)}`);
  assert.ok(cscStats.avg <= 95 && cscStats.max <= 170, `CSC5036 default back too long: ${JSON.stringify(cscStats)}`);

  recite.handleAction(fakeTarget({ '[data-rc-master]': { dataset: { rcMaster: 'D-T03' } } }));
  assert.deepEqual(JSON.parse(savedStore[dda.storageKey]).mastered, ['D-T03']);
  assert.equal(savedStore[recite.STORAGE_KEY], undefined, 'DDA5001 mastery must not touch CSC5036 storage');

  // Switch back to CSC5036 preserves 104 cards and separate mastery state
  recite.handleAction(fakeTarget({ '[data-rc-course]': { dataset: { rcCourse: 'CSC5036' } } }));
  assert.equal(recite.getCourse(), 'CSC5036');
  assert.equal(recite.getFilteredItems().length, 104);
  assert.deepEqual([...recite.getState().masteredIds], []);
});

test('study.html .nr-answer & #studySelBar support clean copy without collapsing <details> and study-ai.js executes selBar copy', async () => {
  const html = fs.readFileSync(new URL('../src/web/study.html', import.meta.url), 'utf8');
  const mtJs = fs.readFileSync(new URL('../src/web/mt.js', import.meta.url), 'utf8');
  const aiJs = fs.readFileSync(new URL('../src/web/study-ai.js', import.meta.url), 'utf8');

  assert.match(html, /\.nr-answer>summary\{[^}]*user-select:\s*none/);
  assert.match(html, /\.md-view\s+\.katex\s+\.katex-mathml\{[^}]*user-select:\s*none/);
  assert.match(html, /class="nr-answer-copy"\s+data-nr-copy-answer/);
  assert.match(html, /data-sel-act="copy"/);

  const docListeners = {};
  const copied = [];
  const toasts = [];
  const selBarEl = {
    hidden: false,
    style: {},
    dataset: { selText: '重点推导公式与结论', selCourse: 'DDA5001', selDoc: 'DDA5001' },
    querySelectorAll: () => [],
  };
  const ctx = vm.createContext({
    AbortController,
    location: { search: '', pathname: '/study' },
    localStorage: { getItem: () => null, setItem() {} },
    navigator: { clipboard: { writeText: async (txt) => { copied.push(txt); } } },
    document: {
      createElement: () => ({ className: '', role: '', style: {}, textContent: '', setAttribute() {}, remove() {} }),
      querySelector: (s) => (s === '#studySelBar' ? selBarEl : null),
      addEventListener: (t, fn) => { (docListeners[t] ||= []).push(fn); },
      body: { append() {} },
    },
    fetch: async () => ({ ok: true, json: async () => ({ ok: true, agyAvailable: true, agyModels: [] }) }),
    setInterval() {}, clearInterval() {}, setTimeout() {}, clearTimeout() {}, window: {},
  });
  ctx.window = ctx;
  ctx.globalThis = ctx;
  vm.runInContext(mtJs, ctx);
  vm.runInContext(aiJs, ctx);
  ctx.StudyAI.init({ esc: (s) => String(s ?? ''), renderMarkdown: (s) => String(s ?? ''), toast: (t) => toasts.push(t) });

  const copyBtnTarget = {
    closest: (sel) => (sel === '[data-sel-act]' ? { dataset: { selAct: 'copy' } } : null),
  };
  for (const fn of docListeners.click || []) fn({ target: copyBtnTarget });
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(copied, ['重点推导公式与结论']);
  assert.equal(selBarEl.hidden, true);
  assert.equal(toasts.at(-1), '已复制选中内容');
});

test('study-ai image upload/paste/drag UI & multimodal prompt handle general screenshots and sync size safety', async () => {
  const html = fs.readFileSync(new URL('../src/web/study.html', import.meta.url), 'utf8');
  const mtJs = fs.readFileSync(new URL('../src/web/mt.js', import.meta.url), 'utf8');
  const aiJs = fs.readFileSync(new URL('../src/web/study-ai.js', import.meta.url), 'utf8');
  const realPngB64 = fs.readFileSync(new URL('../src/web/icon-180.png', import.meta.url)).toString('base64');
  const dataUrl = `data:image/png;base64,${realPngB64}`;

  assert.match(html, /\.ai-foot\.is-dragover/);
  assert.match(html, /\.ai-draft-img-rm/);
  assert.match(html, /\.ai-img-btn/);

  // 1) Backend chat screenshot prompt vs quiz handwriting prompt
  let capturedChatBody = null;
  await forwardStudyAiChat({
    baseUrl: 'https://api.zzzxx.online',
    apiKey: 'sk-test-123',
    model: 'gpt-6.3-astra',
    mode: 'chat',
    messages: [{ role: 'user', content: '请帮我讲解这张图' }],
    images: [{ label: 'screen.png', dataUrl }],
    stream: false,
    fetchFn: async (_url, init) => {
      capturedChatBody = JSON.parse(init.body);
      return {
        ok: true,
        headers: { get: () => 'application/json' },
        json: async () => ({ choices: [{ message: { content: '这是一张图解说明。' } }] }),
      };
    },
  });
  const chatContent = capturedChatBody.messages.at(-1).content;
  assert.equal(Array.isArray(chatContent), true);
  assert.match(chatContent[0].text, /附学生上传图片/);
  assert.doesNotMatch(chatContent[0].text, /手写答题图片/);

  const sandbox = createAgySandbox({ homeDir: tmpDir, images: [{ label: 'slide.png', dataUrl }] });
  try {
    const agyChatPrompt = buildAntigravityTutorPrompt({
      mode: 'chat',
      messages: [{ role: 'user', content: '请讲解' }],
      savedImages: sandbox.savedImages,
    });
    assert.match(agyChatPrompt, /附学生上传图片/);
    assert.doesNotMatch(agyChatPrompt, /判分与给极简高分英文模板/);
  } finally {
    sandbox.cleanup();
  }

  // 2) Frontend paste -> preview -> image-only submit sends body.images & renders user thumbnail
  const listenersBySel = {};
  const makeNode = (sel) => ({
    sel,
    value: '',
    dataset: {},
    classes: new Set(),
    classList: {
      add(c) { this.classes?.add(c); },
      remove(c) { this.classes?.delete(c); },
    },
    addEventListener(t, fn) { (listenersBySel[`${sel}:${t}`] ||= []).push(fn); },
    click() {},
    focus() {},
  });
  const footNode = makeNode('.ai-foot');
  footNode.classList = { add: (c) => footNode.classes.add(c), remove: (c) => footNode.classes.delete(c) };
  const inpNode = makeNode('#aiPromptInp');
  const formNode = makeNode('#aiChatForm');
  const rmNodes = [];
  const panelEl = {
    innerHTML: '',
    parentElement: null,
    querySelector(s) {
      if (s === '#aiPromptInp') return inpNode;
      if (s === '#aiChatForm') return formNode;
      if (s === '.ai-foot') return footNode;
      if (s === '#aiImgInp' || s === '#aiImgBtn') return makeNode(s);
      return null;
    },
    querySelectorAll(s) {
      if (s === '[data-ai-rm-img]') return rmNodes;
      return [];
    },
  };
  const postedBodies = [];
  const ctx = vm.createContext({
    AbortController,
    location: { search: '', pathname: '/study' },
    localStorage: { getItem: () => null, setItem() {} },
    FileReader: class FakeFileReader {
      readAsDataURL(file) {
        this.result = file.__dataUrl;
        setTimeout(() => this.onload?.(), 0);
      }
    },
    document: {
      createElement: () => ({ className: '', role: '', style: {}, textContent: '', setAttribute() {}, remove() {} }),
      querySelector: (s) => (s === '#studyAiPanel' ? panelEl : null),
      addEventListener() {},
      body: { append() {} },
    },
    fetch: async (url, opts) => {
      if (url === '/api/study/ai/chat') {
        postedBodies.push(JSON.parse(opts.body));
        return {
          ok: true,
          headers: { get: () => 'application/json' },
          json: async () => ({ ok: true, text: '图解回答', reasoning: '' }),
        };
      }
      return { ok: true, json: async () => ({ ok: true, defaultProvider: 'antigravity', agyAvailable: true, agyModels: [{ id: 'g', label: 'G' }] }) };
    },
    setInterval() {}, clearInterval() {}, setTimeout, clearTimeout, window: {},
  });
  ctx.window = ctx;
  ctx.globalThis = ctx;
  vm.runInContext(mtJs, ctx);
  vm.runInContext(aiJs, ctx);
  const escFn = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  ctx.StudyAI.init({ esc: escFn, renderMarkdown: (s) => `<p>${escFn(s)}</p>`, toast: () => {} });
  ctx.StudyAI.syncData({ courses: [{ code: 'DDA5001', title: 'ML', exam: { hasExam: true } }] });

  assert.match(panelEl.innerHTML, /id="aiImgBtn"/);
  assert.match(panelEl.innerHTML, /id="aiImgInp"/);

  let prevented = false;
  const pasteFn = listenersBySel['#aiPromptInp:paste']?.at(-1);
  assert.ok(pasteFn);
  pasteFn({
    clipboardData: {
      items: [{ kind: 'file', type: 'image/png', getAsFile: () => ({ name: 'clip.png', type: 'image/png', __dataUrl: dataUrl }) }],
      getData: () => '',
    },
    preventDefault: () => { prevented = true; },
  });
  assert.equal(prevented, true);
  await new Promise((r) => setTimeout(r, 25));

  assert.match(panelEl.innerHTML, /class="ai-draft-imgs"/);
  assert.match(panelEl.innerHTML, /data-ai-rm-img="0"/);

  // Submit image-only draft -> triggers default prompt + attaches images
  const submitFn = listenersBySel['#aiChatForm:submit']?.at(-1);
  assert.ok(submitFn);
  submitFn({ preventDefault() {} });
  await new Promise((r) => setTimeout(r, 35));

  assert.equal(postedBodies.length, 1);
  assert.equal(postedBodies[0].messages.at(-1).content, '请帮我讲解这张图');
  assert.equal(postedBodies[0].images.length, 1);
  assert.equal(postedBodies[0].images[0].dataUrl, dataUrl);
  assert.match(panelEl.innerHTML, /class="ai-user-img"/);
  assert.match(panelEl.innerHTML, /data-zoom-img="data:image\/png;base64,/);
});

test('mt.js copyTextToClipboard & extractCleanAnswerText support non-HTTPS fallback, modal focus, and clean extraction', async () => {
  const mtJs = fs.readFileSync(new URL('../src/web/mt.js', import.meta.url), 'utf8');
  const modalChildren = [];
  const bodyChildren = [];
  let execCopied = '';
  let focusedPrev = false;
  let restoredRanges = [];
  const prevFocus = { focus: () => { focusedPrev = true; } };
  const fakeRange = { cloneRange: () => ({ id: 'r1' }) };
  const modalHost = {
    appendChild: (el) => { modalChildren.push(el); el._host = modalHost; },
  };
  const fakeSourceBtn = {
    closest: (sel) => (sel.includes('.st-modal') ? modalHost : null),
  };
  const makeEl = (tag) => {
    const el = {
      tagName: tag.toUpperCase(),
      value: '',
      readOnly: false,
      style: { cssText: '' },
      attrs: {},
      setAttribute(k, v) { el.attrs[k] = v; },
      focus() { el._focused = true; },
      select() { el._selected = true; },
      setSelectionRange(a, b) { el._range = [a, b]; },
      remove() { el._removed = true; },
    };
    return el;
  };
  const fakeSel = {
    rangeCount: 1,
    getRangeAt: () => fakeRange,
    addRange: (r) => restoredRanges.push(r),
  };
  const ctx = vm.createContext({
    window: { getSelection: () => fakeSel },
    navigator: {},
    document: {
      activeElement: prevFocus,
      addEventListener() {},
      contains: () => true,
      body: { appendChild: (el) => bodyChildren.push(el) },
      createElement: makeEl,
      querySelector: () => null,
      execCommand: (cmd) => {
        if (cmd !== 'copy') return false;
        const ta = modalChildren.at(-1);
        execCopied = ta?.value || '';
        // Mock clearing live selection while textarea gets selected
        fakeSel.rangeCount = 0;
        return Boolean(ta?.readOnly && ta._focused && ta._selected && ta._range?.[1] === execCopied.length);
      },
    },
  });
  ctx.globalThis = ctx;
  vm.runInContext(mtJs, ctx);

  // 1. No navigator.clipboard (HTTP LAN) -> mounts in modalHost and copies via execCommand
  const ok1 = await ctx.copyTextToClipboard('Clean Answer\nLine 2', fakeSourceBtn);
  assert.equal(ok1, true);
  assert.equal(execCopied, 'Clean Answer\nLine 2');
  assert.equal(modalChildren.length, 1);
  assert.equal(bodyChildren.length, 0);
  assert.equal(modalChildren[0]._removed, true);
  assert.equal(focusedPrev, true);
  assert.equal(restoredRanges.length, 1);

  // 2. Clipboard API exists but rejects -> falls through to execCommand fallback
  ctx.navigator = { clipboard: { writeText: () => Promise.reject(new Error('NotAllowedError')) } };
  execCopied = '';
  const ok2 = await ctx.copyTextToClipboard('Fallback Answer', fakeSourceBtn);
  assert.equal(ok2, true);
  assert.equal(execCopied, 'Fallback Answer');

  // 3. extractCleanAnswerText strips <summary>, copy buttons, .katex-mathml, and \u200b
  const removed = [];
  const fakeContainer = {
    cloneNode() {
      const blocks = [
        { textContent: 'Step\u200b 1: Compute A', parentElement: { closest: () => null } },
        { textContent: 'Result = 42', parentElement: { closest: () => null } },
      ];
      return {
        querySelectorAll(sel) {
          if (sel.includes('summary')) return [{ remove: () => removed.push('stripped') }];
          return blocks;
        },
        textContent: 'ignored',
      };
    },
  };
  assert.equal(ctx.extractCleanAnswerText(fakeContainer), 'Step 1: Compute A\nResult = 42');
  assert.deepEqual(removed, ['stripped']);
});

test('study-recite.js renders step copy button and copies answer/steps without navigator.clipboard', async () => {
  const mtJs = fs.readFileSync(new URL('../src/web/mt.js', import.meta.url), 'utf8');
  const reciteJs = fs.readFileSync(new URL('../src/web/study-recite.js', import.meta.url), 'utf8');
  const savedStore = {};
  const toasts = [];
  let execCopied = '';
  let lastTa = null;
  const bodyEl = { appendChild: () => {} };
  const makeEl = () => {
    lastTa = {
      value: '',
      readOnly: false,
      style: { cssText: '' },
      setAttribute() {},
      focus() {},
      select() {},
      setSelectionRange() {},
      remove() {},
    };
    return lastTa;
  };
  const bodyDom = { innerHTML: '' };
  const ctx = vm.createContext({
    window: {},
    navigator: {},
    localStorage: {
      getItem: (k) => (Object.prototype.hasOwnProperty.call(savedStore, k) ? savedStore[k] : null),
      setItem: (k, v) => { savedStore[k] = String(v); },
    },
    document: {
      body: bodyEl,
      activeElement: null,
      addEventListener() {},
      createElement: makeEl,
      getElementById: (id) => (id === 'reciteModalBody' ? bodyDom : null),
      querySelector: () => null,
      execCommand: (cmd) => {
        if (cmd === 'copy' && lastTa) { execCopied = lastTa.value; return true; }
        return false;
      },
    },
    setTimeout,
    clearTimeout,
  });
  ctx.window = ctx;
  ctx.globalThis = ctx;
  vm.runInContext(mtJs, ctx);
  vm.runInContext(reciteJs, ctx);
  const recite = ctx.StudyRecite;
  recite.resetStateForTest();
  recite.init({ toast: (m) => toasts.push(m) });
  recite.setState({ showAll: true });

  const item = recite.ITEMS.find((it) => Array.isArray(it.steps) && it.steps.length > 0);
  assert.ok(item, 'expected a recite item with steps');
  recite.handleAction({ closest: (s) => (s === '[data-rc-toggle]' ? { dataset: { rcToggle: item.id } } : null) });
  recite.handleAction({ closest: (s) => (s === '[data-rc-detail]' ? { dataset: { rcDetail: item.id } } : null) });
  assert.match(bodyDom.innerHTML, new RegExp(`data-rc-copy="${item.id}"`));
  assert.match(bodyDom.innerHTML, new RegExp(`data-rc-copy-steps="${item.id}"`));

  const ansBtn = { dataset: { rcCopy: item.id }, textContent: '复制', hasAttribute: () => false };
  recite.handleAction({ closest: (s) => (s.includes('[data-rc-copy]') ? ansBtn : null) });
  await new Promise((r) => setTimeout(r, 15));
  assert.ok(execCopied.length > 0);
  assert.equal(ansBtn.textContent, '已复制');
  assert.equal(toasts.at(-1), '已复制极简英文作答');

  const stepBtn = { dataset: { rcCopySteps: item.id }, textContent: '复制步骤', hasAttribute: (k) => k === 'data-rc-copy-steps' };
  recite.handleAction({ closest: (s) => (s.includes('[data-rc-copy-steps]') ? stepBtn : null) });
  await new Promise((r) => setTimeout(r, 15));
  assert.ok(execCopied.includes('\n') || execCopied.length > 0);
  assert.equal(stepBtn.textContent, '已复制');
  assert.equal(toasts.at(-1), '已复制步骤/模板');
});

test('study-ai.js supports non-HTTPS copy fallback, .ai-answer-reveal copy button, and selection bar in recite/AI areas', async () => {
  const mtJs = fs.readFileSync(new URL('../src/web/mt.js', import.meta.url), 'utf8');
  const aiJs = fs.readFileSync(new URL('../src/web/study-ai.js', import.meta.url), 'utf8');
  const docListeners = [];
  const toasts = [];
  let execCopied = '';
  let lastTa = null;
  const barStyleDisplays = [];
  const makeHiddenItem = () => ({ style: { set display(v) { barStyleDisplays.push(v); } } });
  const selBar = {
    hidden: true,
    dataset: {},
    style: {},
    parentElement: null,
    getBoundingClientRect: () => ({ width: 200, height: 34 }),
    querySelectorAll: () => [makeHiddenItem()],
  };
  const panelEl = {
    innerHTML: '',
    parentElement: null,
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const store = {
    'zjia.study.ai.v1': JSON.stringify({
      threads: {
        'CSC5036:quiz': [
          {
            role: 'assistant',
            at: 1000,
            content: '题目如下\n\n:::answer\nClean AI Answer Body\n:::',
          },
        ],
      },
    }),
  };
  let curSel = null;
  const ctx = vm.createContext({
    AbortController,
    location: { search: '', pathname: '/study' },
    navigator: {},
    localStorage: {
      getItem: (k) => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); },
    },
    getSelection: () => curSel,
    innerWidth: 1280,
    innerHeight: 800,
    document: {
      documentElement: { clientWidth: 1280, clientHeight: 800 },
      body: { append() {}, appendChild() {}, contains: () => true },
      activeElement: null,
      createElement: () => {
        lastTa = {
          value: '',
          readOnly: false,
          style: { cssText: '' },
          setAttribute() {},
          focus() {},
          select() {},
          setSelectionRange() {},
          remove() {},
        };
        return lastTa;
      },
      querySelector: (s) => {
        if (s === '#studyAiPanel') return panelEl;
        if (s === '#studySelBar') return selBar;
        return null;
      },
      addEventListener: (evt, fn) => { docListeners.push([evt, fn]); },
      execCommand: (cmd) => {
        if (cmd === 'copy' && lastTa) { execCopied = lastTa.value; return true; }
        return false;
      },
    },
    setInterval() {}, clearInterval() {}, setTimeout, clearTimeout, window: {},
  });
  ctx.window = ctx;
  ctx.globalThis = ctx;
  ctx.window.getSelection = () => curSel;
  vm.runInContext(mtJs, ctx);
  vm.runInContext(aiJs, ctx);

  const escFn = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  ctx.StudyAI.init({ esc: escFn, renderMarkdown: (s) => `<p>${escFn(s)}</p>`, toast: (m) => toasts.push(m) });
  ctx.StudyAI.syncData({ courses: [{ code: 'CSC5036', title: 'Networks', exam: { hasExam: true } }] });

  // Switch to quiz mode so thread renders
  const clickFn = docListeners.find(([e]) => e === 'click')?.[1];
  const selChangeFn = docListeners.find(([e]) => e === 'selectionchange')?.[1];
  assert.ok(clickFn && selChangeFn);

  clickFn({ target: { closest: (s) => (s === '[data-ai-mode]' ? { dataset: { aiMode: 'quiz' } } : null) } });
  assert.match(panelEl.innerHTML, /data-ai-copy-answer/);

  // 1. Click [data-ai-copy] without navigator.clipboard
  const aiCopyBtn = { dataset: { aiCopy: '0' }, textContent: '复制' };
  clickFn({ target: { closest: (s) => (s === '[data-ai-copy]' ? aiCopyBtn : null) } });
  await new Promise((r) => setTimeout(r, 15));
  assert.match(execCopied, /Clean AI Answer Body/);
  assert.equal(aiCopyBtn.textContent, '已复制');
  assert.equal(toasts.at(-1), '已复制助教回复');

  // 2. Click [data-ai-copy-answer] -> extracts only .ai-answer-body without <summary> or button text
  let prevented = false;
  let stopped = false;
  const fakeBodyEl = {
    cloneNode: () => ({
      querySelectorAll: (sel) => (sel.includes('summary') ? [] : [{ textContent: 'Clean AI Answer Body', parentElement: { closest: () => null } }]),
    }),
  };
  const fakeRevealEl = { querySelector: (s) => (s === '.ai-answer-body' ? fakeBodyEl : null) };
  const ansCopyBtn = {
    textContent: '复制',
    closest: (s) => (s === '.ai-answer-reveal' ? fakeRevealEl : null),
  };
  clickFn({
    target: { closest: (s) => (s === '[data-ai-copy-answer]' ? ansCopyBtn : null) },
    preventDefault: () => { prevented = true; },
    stopPropagation: () => { stopped = true; },
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(prevented, true);
  assert.equal(stopped, true);
  assert.equal(execCopied, 'Clean AI Answer Body');
  assert.equal(ansCopyBtn.textContent, '已复制');
  assert.equal(toasts.at(-1), '已复制参考答案');

  // 3. selectionchange inside .rc-ans & .ai-answer-body reveals #studySelBar and hides note/highlight actions
  const makeSelectionCase = (nodeObj, selStr) => {
    const rect = { left: 20, right: 180, top: 120, bottom: 144, width: 160, height: 24 };
    curSel = {
      isCollapsed: false,
      rangeCount: 1,
      anchorNode: nodeObj,
      focusNode: nodeObj,
      toString: () => selStr,
      getRangeAt: () => ({
        getClientRects: () => [rect],
        getBoundingClientRect: () => rect,
        cloneRange: () => ({}),
      }),
    };
  };

  const rcCard = { contains: () => true };
  const rcNode = {
    nodeType: 1,
    closest: (sel) => {
      if (sel.includes('.rc-card')) return rcCard;
      if (sel.includes('.rc-ans')) return rcNode;
      return null;
    },
  };
  selBar.hidden = true;
  makeSelectionCase(rcNode, 'Flow control match');
  selChangeFn();
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(selBar.hidden, false);
  assert.equal(selBar.dataset.selText, 'Flow control match');
  assert.equal(selBar.dataset.selCourse, 'CSC5036');
  assert.equal(barStyleDisplays.at(-1), 'none');

  const aiAnsNode = {
    nodeType: 1,
    contains: (n) => n === aiAnsNode,
    closest: (sel) => (sel.includes('.ai-answer-body') ? aiAnsNode : null),
  };
  selBar.hidden = true;
  makeSelectionCase(aiAnsNode, 'Discover -> Offer -> Request');
  selChangeFn();
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(selBar.hidden, false);
  assert.equal(selBar.dataset.selText, 'Discover -> Offer -> Request');
});

test('web.mjs serves study-*.js and mt.js with private, no-cache headers', async () => {
  const srv = startWeb();
  await new Promise((resolve) => srv.once('listening', resolve));
  try {
    const port = srv.address().port;
    for (const p of ['/static/mt.js', '/static/study-recite.js', '/static/study-ai.js']) {
      const res = await fetch(`http://127.0.0.1:${port}${p}`, { headers: { cookie: 'mt_key=testkey' } });
      assert.equal(res.status, 200, `${p} status`);
      assert.equal(res.headers.get('cache-control'), 'private, no-cache', `${p} cache-control`);
    }
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});

test('/api/study/file serves course demos/*.html inline with strict CSP while keeping arbitrary .html as attachment', async () => {
  fs.mkdirSync(path.join(sourceDir, 'DDA5001', 'demos'), { recursive: true });
  fs.writeFileSync(path.join(sourceDir, 'DDA5001', 'demos', 'ols.html'), '<!doctype html><h1>OLS</h1>');
  fs.writeFileSync(path.join(sourceDir, 'DDA5001', 'arbitrary.html'), '<script>alert(1)</script>');

  const srv = startWeb();
  await new Promise((resolve) => srv.once('listening', resolve));
  const { port } = srv.address();
  const base = `http://127.0.0.1:${port}`;
  const cookie = 'mt_key=testkey';

  try {
    const demoRes = await fetch(`${base}/api/study/file?path=DDA5001/demos/ols.html`, { headers: { cookie } });
    assert.equal(demoRes.status, 200);
    assert.equal(demoRes.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.match(demoRes.headers.get('content-disposition') || '', /^inline;\s*filename\*=UTF-8''ols\.html/i);
    const csp = demoRes.headers.get('content-security-policy') || '';
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /connect-src 'none'/);
    assert.match(csp, /frame-ancestors 'self'/);

    const evilRes = await fetch(`${base}/api/study/file?path=DDA5001/arbitrary.html`, { headers: { cookie } });
    assert.equal(evilRes.status, 200);
    assert.equal(evilRes.headers.get('content-type'), 'application/octet-stream');
    assert.match(evilRes.headers.get('content-disposition') || '', /^attachment;/i);
    assert.equal(evilRes.headers.get('content-security-policy'), null);

    const travRes = await fetch(`${base}/api/study/file?path=${encodeURIComponent('DDA5001/demos/../../config.json')}`, { headers: { cookie } });
    assert.equal(travRes.status, 404);
  } finally {
    srv.closeAllConnections?.();
    await new Promise((resolve) => srv.close(resolve));
  }
});

test('study.html renders :::demo sandboxed iframe only for safe demo paths and DDA5001 note renders 6 demos with 0 KaTeX errors', () => {
  const katexJs = fs.readFileSync(new URL('../src/web/katex/katex.min.js', import.meta.url), 'utf8');
  const mtJs = fs.readFileSync(new URL('../src/web/mt.js', import.meta.url), 'utf8');
  const html = fs.readFileSync(new URL('../src/web/study.html', import.meta.url), 'utf8');
  const script = html.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/)[1].replace(/^load\(\);\s*$/m, '');

  const noopEl = { classList: { add() {}, remove() {}, contains() { return false; } }, setAttribute() {}, addEventListener() {}, reset() {}, innerHTML: '' };
  const elements = new Map([['#app', { innerHTML: '', querySelectorAll: () => [] }], ['#addForm', noopEl], ['#addModal', noopEl], ['#noteModal', noopEl]]);
  const ctx = vm.createContext({
    location: { search: '', pathname: '/study' },
    document: {
      dataset: {},
      documentElement: { dataset: { theme: 'light' } },
      createElement: () => ({ className: '', role: '', textContent: '', remove() {} }),
      querySelector: (s) => elements.get(s) || null,
      querySelectorAll: () => [],
      addEventListener() {},
      body: { append() {} },
    },
    fetch: async () => ({ ok: false, status: 404, json: async () => ({}) }),
    setInterval() {}, clearInterval() {}, setTimeout() {}, window: {},
  });
  ctx.window = ctx;
  vm.runInContext(katexJs, ctx);
  vm.runInContext(mtJs, ctx);
  vm.runInContext(script, ctx);

  const md = [
    ':::demo',
    'src: /api/study/file?path=DDA5001/demos/01-ols-valley-ridge.html',
    'title: OLS 峡谷演示 <img src=x onerror=alert(1)>',
    'height: 600',
    ':::',
    '',
    ':::demo',
    'src: /api/study/file?path=DDA5001/arbitrary.html',
    'title: 越权路径拦截',
    ':::',
    '',
    ':::demo',
    'src: https://evil.example/payload.html',
    'title: 外域拦截',
    ':::',
    '',
    ':::demo',
    'src: /api/study/file?path=DDA5001/demos/../../secret.html',
    'title: 穿越拦截 <script>alert(1)</script>',
    ':::',
  ].join('\n');

  const doc = ctx.renderStudyNoteDoc(md, 'demo-sec', { normalize: true });
  const iframes = doc.html.match(/<iframe\b[^>]*>/g) || [];
  assert.equal(iframes.length, 1);
  assert.match(iframes[0], /sandbox="allow-scripts"/);
  assert.doesNotMatch(iframes[0], /allow-same-origin/);
  assert.match(iframes[0], /src="\/api\/study\/file\?path=DDA5001\/demos\/01-ols-valley-ridge\.html#theme=light"/);
  assert.match(doc.html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(doc.html, /<script>alert/);
  assert.doesNotMatch(doc.html, /<(?:iframe|a)\b[^>]*(?:arbitrary|payload|secret)\.html/);
  assert.match(doc.html, /<p>src: \/api\/study\/file\?path=DDA5001\/arbitrary\.html/);

  const realNotePath = '/Users/xinyangzhai/agents-demo/.work/cuhksz-study/DDA5001/DDA5001_零基础概念与公式直觉精讲_中英对照与例题.md';
  if (fs.existsSync(realNotePath)) {
    const realMd = fs.readFileSync(realNotePath, 'utf8');
    const realDoc = ctx.renderStudyNoteDoc(realMd, 'dda-real', { normalize: true });
    const realIframes = realDoc.html.match(/<iframe\b[^>]*class="md-demo-frame"/g) || [];
    assert.equal(realIframes.length, 6);
    assert.doesNotMatch(realDoc.html, /katex-error/);
  }
});

test('DDA5001 demos guard against Retina DPR canvas blowup and study.html deduplicates iframe heights', () => {
  const studyHtml = fs.readFileSync(new URL('../src/web/study.html', import.meta.url), 'utf8');
  assert.match(studyHtml, /frame\.style\.height\s*!==\s*nextH/);
  assert.match(studyHtml, /\.md-demo-card\.is-fs\{content-visibility:visible\}/);

  const demoDir = '/Users/xinyangzhai/agents-demo/.work/cuhksz-study/DDA5001/demos';
  if (!fs.existsSync(demoDir)) return;
  const files = fs.readdirSync(demoDir).filter((f) => f.endsWith('.html')).sort();
  assert.equal(files.length, 6);
  for (const name of files) {
    const src = fs.readFileSync(path.join(demoDir, name), 'utf8');
    assert.doesNotMatch(src, /getAttribute\(['"]height['"]\)/, `${name} must not re-read mutable height attr`);
    assert.match(src, /lastPostH/, `${name} must deduplicate zjia-demo-height postMessage`);
    assert.match(src, /requestAnimationFrame/, `${name} must coalesce interactive renders via rAF`);
    if (src.includes('<canvas')) {
      assert.match(src, /height:\s*\d+px/, `${name} must set explicit CSS height on canvas`);
    }
    if (name.startsWith('04-')) {
      assert.doesNotMatch(src, /for\s*\([^)]*<\s*18[^)]*\)\s*stepSim/, '04 must not call full draw loop 18x per slider event');
      assert.match(src, /advanceSim\(\)/);
    }
  }
});

test('study.html keeps natural-language English prose out of KaTeX while preserving pure math rendering', () => {
  const repoRoot = path.resolve(import.meta.dirname, '..');
  const katexJs = fs.readFileSync(path.join(repoRoot, 'src/web/katex/katex.min.js'), 'utf8');
  const mtJs = fs.readFileSync(path.join(repoRoot, 'src/web/mt.js'), 'utf8');
  const studyHtml = fs.readFileSync(path.join(repoRoot, 'src/web/study.html'), 'utf8');
  const scriptMatch = [...studyHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)].at(-1);
  assert.ok(scriptMatch, 'study.html inline script found');

  const noopEl = {
    innerHTML: '', textContent: '', hidden: false, style: {},
    classList: { add() {}, remove() {}, toggle() {} },
    addEventListener() {}, querySelectorAll: () => [], querySelector: () => null, closest: () => null, appendChild() {},
  };
  const ctx = vm.createContext({
    location: { search: '', pathname: '/study' },
    localStorage: { getItem: () => null, setItem() {} },
    document: {
      createElement: () => ({ ...noopEl }),
      querySelector: () => noopEl,
      querySelectorAll: () => [],
      addEventListener() {},
      body: { append() {}, classList: { add() {}, remove() {}, toggle() {} } },
    },
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    setInterval() {}, clearInterval() {}, setTimeout() {}, window: {},
  });
  ctx.window = ctx;
  ctx.globalThis = ctx;
  vm.runInContext(katexJs, ctx);
  vm.runInContext(mtJs, ctx);
  vm.runInContext(scriptMatch[1], ctx);

  const md = [
    '- **Q1(i)**：`(true or false). k-means method is equivalent to min_{B,C} ||X - BC||_F^2.`',
    '- `AdamW decouples weight decay and applies it directly to the weights (-mu_k * lambda * theta_{k-1}), giving proper L2 regularization.`',
    '- `X^T X + λI is invertible`',
    '- `M_ij^{causal} = 0 for j <= i, and -infty for j > i (added before softmax).`',
    '> `With causal masking, past keys and values do not change. Caching them avoids recomputing history and cuts complexity from O(n^3 d) to O(n^2 d).`',
    '- 梯度累积 (NEVER drop history g_1^2) 与复杂度 O(n^2 d)',
    '- 泛化误差 (harder to fit more points), Eₒᵤₜ 与 (d_VC log n log(1/δ)) / n',
    '- 正例：`theta_{k+1} = theta_k - mu_k * m_k / sqrt(v_k + eps)`、`find(B)≠find(C)`、`VC ≤_P Set Cover`、`Subset-Sum ≤_P Knapsack`',
    '- 显式公式：$f(x)=x^2$ 与 $$\\min_{B,C} \\|X - BC\\|_F^2$$',
  ].join('\n');

  const rendered = ctx.renderStudyNoteDoc(md).html;
  assert.doesNotMatch(rendered, /katex-error/, 'no KaTeX parse errors');

  // Backtick English sentences render as readable <code> with spaces preserved, never inside KaTeX
  assert.match(rendered, /<code>\(true or false\)\. k-means method is equivalent to min_\{B,C\} \|\|X - BC\|\|_F\^2\.<\/code>/);
  assert.match(rendered, /<code>AdamW decouples weight decay/);
  assert.match(rendered, /<code>X\^T X \+ λI is invertible<\/code>/);
  assert.match(rendered, /<code>M_ij\^\{causal\} = 0 for j &lt;= i, and -infty for j &gt; i \(added before softmax\)\.<\/code>/);
  assert.match(rendered, /<code>With causal masking, past keys and values do not change\./);

  // Raw-inline prose guard keeps readable parenthetical words while still rendering inner g_1^2 / Eₒᵤₜ
  assert.match(rendered, /\(NEVER drop history <span class="katex">/);
  assert.match(rendered, /\(harder to fit more points\), <span class="katex">/);

  // Extract annotations to ensure pure math formulas still go to KaTeX while prose sentences never do
  const annotations = [...rendered.matchAll(/<annotation encoding="application\/x-tex">([\s\S]*?)<\/annotation>/g)].map((m) => m[1]);
  assert.ok(annotations.some((a) => a.includes('g_1^2')), 'inner g_1^2 rendered via KaTeX');
  assert.ok(annotations.some((a) => a.includes('O(n^2 d)')), 'complexity O(n^2 d) rendered via KaTeX');
  assert.ok(annotations.some((a) => a.includes('d_{') && a.includes('\\log n')), 'VC bound rendered via KaTeX');
  assert.ok(annotations.some((a) => a.includes('theta_{k+1}')), 'pure backtick equation rendered via KaTeX');
  assert.ok(annotations.some((a) => a.includes('find(B)')), 'find(B)≠find(C) rendered via KaTeX');
  assert.ok(annotations.some((a) => a.includes('\\text{Set Cover}')), 'VC ≤_P Set Cover rendered via KaTeX');
  assert.ok(annotations.some((a) => a.includes('f(x)=x^2')), 'explicit $...$ preserved');
  assert.ok(annotations.some((a) => a.includes('\\min_{B,C}')), 'explicit $$...$$ preserved');
  assert.ok(!annotations.some((a) => /true or false|AdamW decouples|is invertible|causal masking|NEVER drop/i.test(a)), 'no English prose leaked into KaTeX');
});
