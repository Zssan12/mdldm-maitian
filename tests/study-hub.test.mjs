import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maitian-study-test-'));
const cfgPath = path.join(tmpDir, 'config.json');
const dbPath = path.join(tmpDir, 'hub.db');
const studyFile = path.join(tmpDir, 'data', 'study-hub.json');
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
process.env.MAITIAN_STUDY_SOURCE_DIR = sourceDir;

const {
  syncStudyFromSource,
  loadStudyHub,
  updateAssignment,
  addManualAssignment,
  buildStudySummary,
  resolveStudyMaterialPath,
} = await import('../src/study-hub.mjs');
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
            text: 'Review Submission History: Assignment 3 Submitted',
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
  assert.match(appEl.innerHTML, /近期最紧急待办/);
  assert.match(appEl.innerHTML, /最近考试 \/ 考核倒计时/);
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
