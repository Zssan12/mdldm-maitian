// 学业管理（z家 /study）：聚合 #1768 产出的 Blackboard 作业/考试/课件与 NotebookLM 笔记，并持久化本地完成状态
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CFG } from './feishu.mjs';

const SRC_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(SRC_DIR, '..');
const DEFAULT_SOURCE_DIR = '/Users/xinyangzhai/agents-demo/.work/cuhksz-study';
const ALLOWED_MATERIAL_EXTS = new Set(['.pdf', '.ppt', '.pptx', '.doc', '.docx', '.xls', '.xlsx', '.txt', '.md', '.zip', '.ipynb']);
const IGNORE_MATERIAL_NAMES = new Set(['summary.md', 'readme.md', 'inspect_result.json', 'bb_structure.json', 'bb_full.json']);
const MATERIAL_PREVIEW_LIMIT = 100000; // 来源：实测 CSC5036 期末笔记已达 41683 字，放宽到 100000 字避免长课程笔记被截断
const EXAM_SNIPPET_LIMIT = 600; // 来源：参考 AGENTS.md 网页卡片摘要截断控制在 600 字符内以免撑破布局
const DEFAULT_TERM_YEAR = 2026; // 来源：bb_structure.json 2026-27 Term 1 课程年份
const STALE_OVERDUE_DAYS = 90; // 来源：#1769 实测 CSC5010 存在逾期 198-276 天的旧学期模板项，以 90 天作为跨学期阈值
const RECENT_ACTIVE_ANN_DAYS = 45; // 来源：#1768 实测 CSC5010 在 11-26 发布公告重启 NLP 项目，取 45 天内公告校验是否仍为本学期任务
const EXAM_HIGHLIGHT_LIMIT = 4; // 来源：考试卡片要点标签最多展示 4 条以免移动端换行拥挤

function parseMonthDayToIso(text, defaultHour = 9, defaultMin = 0) {
  const cn = String(text || '').match(/(?:(\d{4})年)?(\d{1,2})月(\d{1,2})日/);
  if (cn) {
    const year = cn[1] || String(DEFAULT_TERM_YEAR);
    const mon = String(cn[2]).padStart(2, '0');
    const day = String(cn[3]).padStart(2, '0');
    const hh = String(defaultHour).padStart(2, '0');
    const mm = String(defaultMin).padStart(2, '0');
    const t = Date.parse(`${year}-${mon}-${day}T${hh}:${mm}:00+08:00`);
    return Number.isFinite(t) ? new Date(t).toISOString() : '';
  }
  const m = String(text || '').match(/\b(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2})(?:,\s*(\d{4}))?/i);
  if (!m) return '';
  const year = m[3] || String(DEFAULT_TERM_YEAR);
  const hh = String(defaultHour).padStart(2, '0');
  const mm = String(defaultMin).padStart(2, '0');
  const t = Date.parse(`${m[1]} ${m[2]}, ${year} ${hh}:${mm}:00 GMT+0800`);
  return Number.isFinite(t) ? new Date(t).toISOString() : '';
}

function extractExamHighlights(combined) {
  const rules = [
    [/\bclosed-book\b|闭卷/i, '闭卷'],
    [/\bopen-book\b|开卷/i, '开卷'],
    [/no cheat sheets|no computers|electronic devices are not allowed/i, '禁电子设备'],
    [/student id card/i, '携带学生证'],
    [/blue or black ink|not write.*pencil/i, '蓝/黑水笔作答'],
    [/attend in person and speak/i, '全员到场发言'],
    [/maximum of 7 minutes/i, '每组限 7 分钟'],
    [/电子版和纸质版/i, '电子+纸质双提交'],
    [/查重/i, '需提前查重'],
    [/Liwen Hall/i, 'Liwen Hall'],
  ];
  const tags = [];
  for (const [re, label] of rules) {
    if (re.test(combined) && !tags.includes(label)) tags.push(label);
    if (tags.length >= EXAM_HIGHLIGHT_LIMIT) break;
  }
  return tags;
}

function extractExamFromAnnouncements(announcements) {
  if (!Array.isArray(announcements) || !announcements.length) return null;
  const ranked = announcements
    .map((a) => {
      const title = String(a?.title || '').trim();
      const details = String(a?.details || '').replace(/^Posted on:[^\n]*?(?:CST|GMT|UTC)\s*/i, '').trim();
      const hay = `${title}\n${details}`;
      if (/mid-?term|期中|quiz|小测|seat assignment|appeal|class schedule change|guest lecture|rescheduled/i.test(title) && !/final|期末/i.test(title)) {
        return { title, details, score: -10 };
      }
      let score = 0;
      if (/final\s*exam|期末考试|期末考核/i.test(title)) score += 8;
      else if (/final\s*exam|期末考试|期末考核/i.test(details)) score += 5;
      if (/final\s*(?:presentation|paper)|期末论文/i.test(title)) score += 4;
      if (/time\s*&\s*venue|closed-book|open-book|liwen hall|考试时间|考试地点|开卷|闭卷|提交日期为/i.test(hay)) score += 2;
      if (/final\s*project\s*part/i.test(title) && !/exam|presentation/i.test(title)) score -= 3;
      return { title, details, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score);
  if (!ranked.length) return null;
  const top = ranked[0];
  const combined = `${top.title}\n${top.details}`;
  const timeMatch = combined.match(/(?:held on|scheduled for|will be on|时间[：:]?)\s*([A-Za-z]+\s+\d{1,2}(?:,\s*\d{4})?(?:\s*(?:and|,)\s*\d{1,2})?(?:,?\s*(?:in|at)\s+[^,.\n]+)?(?:,?\s*from\s+\d{1,2}:\d{2}\s*(?:a\.m\.|p\.m\.|AM|PM)?\s*(?:to|-)\s*\d{1,2}:\d{2}\s*(?:a\.m\.|p\.m\.|AM|PM)?)?)/i)
    || combined.match(/提交日期为\s*(\d{1,2}月\d{1,2}日)/)
    || combined.match(/(\d{4}年\d{1,2}月\d{1,2}日[^\n，。]*)/);
  const venueMatch = combined.match(/\bin\s+([A-Z][A-Za-z0-9\s]+?(?:Hall|Building|Room|Center|Centre|Auditorium)[A-Za-z0-9\s-]*)/)
    || combined.match(/(?:地点|Venue|Location)[：:]\s*([^\n，。]+)/i);
  const formatMatch = combined.match(/\b(closed-book|open-book)\b/i)
    || combined.match(/(闭卷|开卷|期末论文|Presentation)/i);
  let timeStr = timeMatch ? timeMatch[1].trim() : '';
  if (!timeStr && /期末论文/.test(top.title) && /12月11日/.test(combined)) {
    timeStr = '12月11日（第13周课堂提交）';
  }
  const startHourMatch = timeStr.match(/from\s+(\d{1,2}):(\d{2})\s*(p\.m\.|pm|a\.m\.|am)?(?:\s*(?:to|-)\s*(\d{1,2}):(\d{2})\s*(p\.m\.|pm|a\.m\.|am)?)?/i);
  let startHour = 9;
  let startMin = 0;
  if (startHourMatch) {
    startHour = Number(startHourMatch[1]);
    startMin = Number(startHourMatch[2]);
    const startMer = startHourMatch[3] || '';
    const endHour = startHourMatch[4] ? Number(startHourMatch[4]) : null;
    const endMer = startHourMatch[6] || '';
    // 如 "from 1:30 to 3:00 p.m."，起始时间省略了 p.m.，需从结束时间继承下午时段
    if (/p/i.test(startMer)) {
      if (startHour < 12) startHour += 12;
    } else if (!startMer && /p/i.test(endMer) && startHour < 12 && (startHour < 8 || (endHour != null && startHour <= endHour))) {
      startHour += 12;
    }
  }
  const startAt = parseMonthDayToIso(timeStr || combined, startHour, startMin);
  if (/期末论文/.test(top.title) && /12月11日/.test(combined) && !/课堂/.test(timeStr)) {
    timeStr = `${timeStr}（第13周课堂提交）`;
  }
  return {
    status: 'published',
    time: timeStr,
    startAt,
    location: venueMatch ? venueMatch[1].trim() : (/期末论文/.test(top.title) ? '第13周课堂 + BB Turnitin' : ''),
    format: formatMatch ? formatMatch[1].trim() : (/presentation/i.test(combined) ? 'Presentation（线下汇报）' : ''),
    highlights: extractExamHighlights(combined),
    scope: `${top.title}：${top.details}`.slice(0, EXAM_SNIPPET_LIMIT),
    focus: '',
    note: '摘自 Blackboard 课程公告',
  };
}

/** 解析 study-hub.json 持久化文件路径（测试环境自动随 MAITIAN_CONFIG 或 MAITIAN_STUDY_FILE 隔离）。 */
export function studyFilePath() {
  if (process.env.MAITIAN_STUDY_FILE) return path.resolve(process.env.MAITIAN_STUDY_FILE);
  if (process.env.MAITIAN_CONFIG) return path.join(path.dirname(path.resolve(CFG)), 'data', 'study-hub.json');
  return path.join(ROOT_DIR, 'data', 'study-hub.json');
}

/** 解析 #1768 学业数据产出目录路径。 */
export function studySourceDir() {
  return path.resolve(process.env.MAITIAN_STUDY_SOURCE_DIR || DEFAULT_SOURCE_DIR);
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function readTextSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return '';
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return '';
  }
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

function extractCourseCode(text) {
  const m = String(text || '').toUpperCase().match(/\b([A-Z]{2,5}\d{4})\b/);
  return m ? m[1] : '';
}

function normalizeTitleKey(title) {
  return String(title || '')
    .replace(/\bDue:\s*[A-Za-z]+\s+\d{1,2},\s*\d{4}/gi, '')
    .replace(/\b(Assignment|Assessment)\s*$/i, '')
    .replace(/[\s:：\-_]+/g, '')
    .toLowerCase();
}

function cleanGradeRowTitle(raw) {
  return String(raw || '')
    .replace(/\s+Due:\s*[A-Za-z]+\s+\d{1,2},\s*\d{4}(?:\s+(?:Assignment|Assessment))?\s*$/i, '')
    .replace(/\s+(?:Assignment|Assessment)\s*$/i, '')
    .trim();
}

function parseDueFromGradeTitle(raw) {
  const m = String(raw || '').match(/\bDue:\s*([A-Za-z]+\s+\d{1,2},\s*\d{4})/i);
  if (!m) return { dueAt: '', dueDisplay: '' };
  const parsed = Date.parse(`${m[1]} 23:59:00 GMT+0800`);
  if (!Number.isFinite(parsed)) return { dueAt: '', dueDisplay: m[1] };
  const d = new Date(parsed);
  return { dueAt: d.toISOString(), dueDisplay: formatBjt(d) };
}

function formatBjt(dateOrStr) {
  const d = dateOrStr instanceof Date ? dateOrStr : new Date(dateOrStr);
  if (Number.isNaN(d.getTime())) return String(dateOrStr || '');
  const parts = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(d).reduce((acc, p) => {
    acc[p.type] = p.value;
    return acc;
  }, {});
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}

function parseIsoOrBjt(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(s)) {
    const t = Date.parse(s);
    return Number.isFinite(t) ? new Date(t).toISOString() : '';
  }
  const normalized = s.includes('T') ? s : s.replace(' ', 'T');
  const t = Date.parse(`${normalized}+08:00`);
  if (Number.isFinite(t)) return new Date(t).toISOString();
  const fallback = Date.parse(s);
  return Number.isFinite(fallback) ? new Date(fallback).toISOString() : '';
}

function inferCategory(title, eventType = '') {
  const s = `${eventType} ${title}`.toLowerCase();
  if (/midterm|final\s*exam|exam|期末考|期中考/.test(s)) return 'Exam';
  if (/quiz|测验|小测/.test(s)) return 'Quiz';
  if (/project|大作业|论文|presentation/.test(s)) return 'Project';
  if (/lab|实验/.test(s)) return 'Lab';
  return 'Assignment';
}

function ensureCourse(map, code, defaults = {}) {
  const key = extractCourseCode(code) || String(code || '').trim().toUpperCase();
  if (!key) return null;
  if (!map.has(key)) {
    map.set(key, {
      code: key,
      cid: '',
      title: '',
      fullTitle: key,
      blackboardUrl: '',
      gradesUrl: '',
      totalGrade: '',
      menuLinks: [],
      exam: {
        hasExam: true,
        status: 'pending_sync',
        time: '',
        startAt: '',
        location: '',
        format: '',
        highlights: [],
        scope: '',
        focus: '',
        note: '',
      },
      notebook: {
        status: 'pending_sync',
        name: '',
        url: '',
        sourceCount: null,
        noteTitle: '',
        noteContent: '',
        noteFile: '',
      },
      materials: [],
    });
  }
  const cur = map.get(key);
  if (defaults.cid && !cur.cid) cur.cid = defaults.cid;
  if (defaults.title && !cur.title) cur.title = defaults.title;
  if (defaults.fullTitle && (!cur.fullTitle || cur.fullTitle === cur.code)) cur.fullTitle = defaults.fullTitle;
  if (defaults.blackboardUrl && !cur.blackboardUrl) cur.blackboardUrl = defaults.blackboardUrl;
  if (defaults.gradesUrl && !cur.gradesUrl) cur.gradesUrl = defaults.gradesUrl;
  if (Array.isArray(defaults.menuLinks) && defaults.menuLinks.length && !cur.menuLinks.length) {
    cur.menuLinks = defaults.menuLinks;
  }
  return cur;
}

function cleanCourseDisplayTitle(fullTitle, code) {
  const s = String(fullTitle || '').trim();
  const prefix = `${code}:`;
  return s.toUpperCase().startsWith(prefix) ? s.slice(prefix.length).trim() : s;
}

function parseGradeStatus(row) {
  const rowText = String(row?.rowText || '');
  const status = String(row?.status || '');
  const dateInfo = String(row?.dateInfo || '').trim();
  const grade = String(row?.grade || '').trim();
  const combined = `${status} ${rowText}`;
  if (/Needs Grading|Submitted/i.test(combined)) {
    return { submitted: true, submittedAt: dateInfo, grade: grade === '-' ? '' : grade, bbNote: /Needs Grading/i.test(combined) ? '已提交，待评分' : '已提交' };
  }
  if (/Graded/i.test(combined) || (grade && !/^-+(?:\/\d+)?$/.test(grade))) {
    return { submitted: true, submittedAt: dateInfo, grade, bbNote: '已评分' };
  }
  if (/Upcoming|Unsubmitted|Not Submitted/i.test(combined) || /^-+\/\d+/.test(grade)) {
    return { submitted: false, submittedAt: '', grade: '', bbNote: '尚未提交' };
  }
  if (dateInfo) {
    return { submitted: true, submittedAt: dateInfo, grade: grade === '-' ? '' : grade, bbNote: '有提交记录' };
  }
  return { submitted: null, submittedAt: '', grade: '', bbNote: '' };
}

function scanCourseDirectories(sourceDir, courseMap) {
  if (!fs.existsSync(sourceDir)) return;
  const entries = fs.readdirSync(sourceDir, { withFileTypes: true });
  for (const ent of entries) {
    if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
    const code = extractCourseCode(ent.name);
    if (!code) continue;
    const course = ensureCourse(courseMap, code);
    const courseDir = path.join(sourceDir, ent.name);
    const stack = [courseDir];
    const seenPaths = new Set(course.materials.map((m) => m.relPath));
    while (stack.length) {
      const dir = stack.pop();
      for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
        if (item.name.startsWith('.')) continue;
        const full = path.join(dir, item.name);
        if (item.isDirectory()) {
          stack.push(full);
          continue;
        }
        const ext = path.extname(item.name).toLowerCase();
        const lower = item.name.toLowerCase();
        if (IGNORE_MATERIAL_NAMES.has(lower) || ext === '.py') continue;
        const relPath = path.relative(sourceDir, full).split(path.sep).join('/');
        if (!ALLOWED_MATERIAL_EXTS.has(ext)) continue;
        const stat = fs.statSync(full);
        const inScopeHint = /考试范围|exam|scope|review|复习/i.test(relPath) ? true : null;
        if (!seenPaths.has(relPath)) {
          seenPaths.add(relPath);
          course.materials.push({
            name: item.name,
            relPath,
            sizeBytes: stat.size,
            ext: ext.slice(1),
            inExamScope: inScopeHint,
            weekOrModule: path.relative(courseDir, dir) === '' ? '' : path.relative(courseDir, dir).split(path.sep).join('/'),
          });
        }
        if (ext === '.md' && /note|笔记|study|summary|重点|复习/i.test(lower)) {
          const content = readTextSafe(full).trim();
          if (content && (!course.notebook.noteContent || content.length > course.notebook.noteContent.length)) {
            course.notebook.noteContent = content.slice(0, MATERIAL_PREVIEW_LIMIT);
            course.notebook.noteTitle = item.name.replace(/\.md$/i, '');
            course.notebook.noteFile = relPath;
            course.notebook.status = 'ready';
          }
        }
      }
    }
    const metaJson = readJsonSafe(path.join(courseDir, 'meta.json')) || readJsonSafe(path.join(courseDir, 'course.json'));
    if (metaJson && typeof metaJson === 'object') {
      mergeStructuredCourse(course, metaJson);
    }
  }
}

function mergeStructuredCourse(course, raw) {
  if (!raw || typeof raw !== 'object') return;
  if (raw.title && (!course.title || course.title === course.code)) course.title = String(raw.title);
  if (raw.blackboardUrl) course.blackboardUrl = String(raw.blackboardUrl);
  if (raw.exam && typeof raw.exam === 'object') {
    const e = raw.exam;
    if (typeof e.hasExam === 'boolean') course.exam.hasExam = e.hasExam;
    if (e.status) course.exam.status = e.status;
    else if (e.time || e.scope || e.location) course.exam.status = 'published';
    if (e.hasExam === false || e.status === 'no_exam') {
      course.exam.hasExam = false;
      course.exam.status = 'no_exam';
      course.exam.startAt = '';
      course.exam.location = '';
      course.exam.highlights = [];
      course.exam.focus = '';
    }
    for (const k of ['time', 'startAt', 'location', 'format', 'scope', 'focus', 'note']) {
      if (e[k] != null && e[k] !== '') course.exam[k] = String(e[k]);
    }
    if (Array.isArray(e.highlights) && e.highlights.length) {
      course.exam.highlights = e.highlights.map((h) => String(h));
    }
  }
  const nb = raw.notebook || raw.notebooklm;
  if (course.exam?.hasExam === false || course.exam?.status === 'no_exam' || nb?.status === 'not_needed') {
    course.notebook = {
      status: 'not_needed',
      name: '',
      url: '',
      sourceCount: 0,
      noteTitle: '',
      noteContent: '',
      noteFile: '',
    };
  } else if (nb && typeof nb === 'object') {
    if (nb.url) {
      course.notebook.url = String(nb.url);
      course.notebook.status = 'ready';
    }
    if (nb.name) course.notebook.name = String(nb.name);
    if (nb.sourceCount != null) course.notebook.sourceCount = Number(nb.sourceCount);
    if (nb.noteTitle) course.notebook.noteTitle = String(nb.noteTitle);
    if (nb.noteContent) {
      course.notebook.noteContent = String(nb.noteContent);
      course.notebook.status = 'ready';
    }
    if (nb.status) course.notebook.status = String(nb.status);
  }
}

function parseMarkdownTable(lines) {
  const rows = [];
  let headers = null;
  for (const line of lines) {
    if (!line.trim().startsWith('|')) {
      if (headers) break;
      continue;
    }
    const cells = line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
    if (cells.every((c) => /^:?-+:?$/.test(c))) continue;
    if (!headers) {
      headers = cells;
      continue;
    }
    const obj = {};
    headers.forEach((h, idx) => { obj[h] = cells[idx] ?? ''; });
    rows.push(obj);
  }
  return rows;
}

function parseSummaryMarkdown(mdText, courseMap, upsertAssignment) {
  if (!mdText) return false;
  const lines = mdText.split(/\r?\n/);
  let currentCourse = '';
  let inNotesBlock = false;
  let noteBuffer = [];

  const flushNote = () => {
    if (currentCourse && noteBuffer.length) {
      const course = ensureCourse(courseMap, currentCourse);
      const body = noteBuffer.join('\n').trim();
      if (course && body && !course.notebook.noteContent) {
        course.notebook.noteContent = body.slice(0, MATERIAL_PREVIEW_LIMIT);
        course.notebook.status = 'ready';
      }
    }
    noteBuffer = [];
    inNotesBlock = false;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const heading = line.match(/^#{1,4}\s+(.+)$/);
    if (heading) {
      flushNote();
      const code = extractCourseCode(heading[1]);
      if (code) currentCourse = code;
      if (/学习笔记|笔记|重点|summary|note/i.test(heading[1]) && currentCourse) inNotesBlock = true;
    } else if (inNotesBlock && !line.trim().startsWith('|')) {
      noteBuffer.push(line);
    }

    const nlmMatch = line.match(/https:\/\/(?:notebooklm|notebook)\.google\.com\/notebook\/[^\s)>\]"']+/);
    if (nlmMatch) {
      const code = extractCourseCode(line) || currentCourse;
      if (code) {
        const course = ensureCourse(courseMap, code);
        course.notebook.url = nlmMatch[0];
        course.notebook.status = 'ready';
      }
    }

    if (line.trim().startsWith('|') && (i === 0 || !lines[i - 1].trim().startsWith('|'))) {
      const tableRows = parseMarkdownTable(lines.slice(i));
      for (const row of tableRows) {
        const vals = Object.entries(row);
        const courseCell = vals.find(([k]) => /课程|course/i.test(k))?.[1] || currentCourse;
        const code = extractCourseCode(courseCell);
        if (!code) continue;
        const course = ensureCourse(courseMap, code);

        const nbUrlCell = vals.find(([k, v]) => /notebook|链接|url/i.test(k) || /notebook(?:lm)?\.google\.com/i.test(v))?.[1];
        if (nbUrlCell) {
          const uMatch = nbUrlCell.match(/https:\/\/[^\s)>\]"']+/);
          if (uMatch) {
            course.notebook.url = uMatch[0];
            course.notebook.status = 'ready';
          }
        }
        const nbName = vals.find(([k]) => /笔记本|notebook.*名/i.test(k))?.[1];
        if (nbName) course.notebook.name = nbName;
        const srcCount = vals.find(([k]) => /来源|source/i.test(k))?.[1];
        if (srcCount && /\d+/.test(srcCount)) course.notebook.sourceCount = Number(srcCount.match(/\d+/)[0]);

        const examTime = vals.find(([k]) => /考试时间/i.test(k))?.[1];
        const examScope = vals.find(([k]) => /考试范围|重点/i.test(k))?.[1];
        const examLoc = vals.find(([k]) => /地点|venue|location/i.test(k))?.[1];
        if (examTime || examScope || examLoc) {
          const unpublished = /暂未公布|未公布|暂无|待公布|待定/.test(examTime || '') || (!examTime && /暂未公布|未公布|暂无/.test(examScope || ''));
          if (course.exam.status !== 'published' || !unpublished) {
            course.exam.status = unpublished ? 'unpublished' : 'published';
          }
          if (examTime) course.exam.time = examTime;
          if (examLoc) course.exam.location = examLoc;
          if (examScope) course.exam.scope = examScope;
        }

        const hwTitle = vals.find(([k]) => /作业|任务|assignment|title/i.test(k))?.[1];
        const dueCell = vals.find(([k]) => /截止|due|deadline/i.test(k))?.[1];
        const subCell = vals.find(([k]) => /提交|submitted/i.test(k))?.[1];
        const doneCell = vals.find(([k]) => /完成|completed/i.test(k))?.[1];
        const noteCell = vals.find(([k]) => /备注|成绩|grade|note/i.test(k))?.[1];
        if (hwTitle && !/^(总计|合计|—|-)$/.test(hwTitle)) {
          let submitted = null;
          if (subCell) {
            if (/已提交|是|yes|true|✓|✅|graded/i.test(subCell)) submitted = true;
            else if (/未提交|否|no|false|upcoming/i.test(subCell)) submitted = false;
          }
          const completedHint = doneCell ? /已完成|是|yes|true|✓|✅/i.test(doneCell) : null;
          upsertAssignment({
            id: `summary:${code}:${normalizeTitleKey(hwTitle)}`,
            source: 'summary_md',
            courseCode: code,
            courseTitle: course.fullTitle,
            title: hwTitle,
            category: inferCategory(hwTitle),
            dueAt: parseIsoOrBjt(dueCell),
            dueDisplay: dueCell || '',
            submitted,
            grade: noteCell && /\d+(?:\.\d+)?\/\d+/.test(noteCell) ? noteCell : '',
            bbNote: noteCell || '',
            completedHint,
            url: course.blackboardUrl,
          });
        }
      }
    }
  }
  flushNote();
  return true;
}

function parseDueFromMetaText(text) {
  const m = String(text || '').match(/Due Date\s+(?:[A-Za-z]+,\s+)?([A-Za-z]+\s+\d{1,2},\s*\d{4})\s+(\d{1,2}):(\d{2})\s*(AM|PM)/i);
  if (!m) return { dueAt: '', dueDisplay: '' };
  let hh = Number(m[2]);
  const mm = Number(m[3]);
  if (/PM/i.test(m[4]) && hh < 12) hh += 12;
  if (/AM/i.test(m[4]) && hh === 12) hh = 0;
  const parsed = Date.parse(`${m[1]} ${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00 GMT+0800`);
  if (!Number.isFinite(parsed)) return { dueAt: '', dueDisplay: '' };
  const d = new Date(parsed);
  return { dueAt: d.toISOString(), dueDisplay: formatBjt(d) };
}

function parseAnnouncementPostedMs(details) {
  const m = String(details || '').match(/Posted on:\s*[A-Za-z]+,\s*([A-Za-z]+\s+\d{1,2},\s*\d{4}\s+\d{1,2}:\d{2}:\d{2}\s*(?:AM|PM))/i);
  if (!m) return NaN;
  return Date.parse(`${m[1]} GMT+0800`);
}

/** 从 #1768 产出目录同步解析真实课程、作业、考试、课件与 NotebookLM 数据，同时保留用户本地勾选状态。 */
export function syncStudyFromSource({ sourceDir = studySourceDir(), filePath = studyFilePath(), now = new Date() } = {}) {
  const nowMs = now instanceof Date ? now.getTime() : Date.now();
  const existing = readJsonSafe(filePath) || {};
  const existingAssignments = Array.isArray(existing.assignments) ? existing.assignments : [];
  const prevById = new Map();
  const prevByKey = new Map();
  for (const a of existingAssignments) {
    if (a?.id) prevById.set(a.id, a);
    if (a?.courseCode && a?.title) prevByKey.set(`${a.courseCode}:${normalizeTitleKey(a.title)}`, a);
  }

  const courseMap = new Map();
  const courseAnnouncements = new Map();
  const assignmentMap = new Map();
  const assignmentKeyIndex = new Map();
  const sourcesFound = [];

  const mergeAnnouncements = (code, list) => {
    if (!code || !Array.isArray(list) || !list.length) return;
    const arr = courseAnnouncements.get(code) || [];
    const seenTitle = new Set(arr.map((x) => String(x?.title || '').trim()));
    for (const a of list) {
      const t = String(a?.title || '').trim();
      if (!t || seenTitle.has(t)) continue;
      seenTitle.add(t);
      arr.push(a);
    }
    courseAnnouncements.set(code, arr);
  };

  const upsertAssignment = (incoming) => {
    const code = extractCourseCode(incoming.courseCode || incoming.courseTitle) || incoming.courseCode || '';
    const title = String(incoming.title || '').trim();
    if (!code || !title) return;
    const matchKey = `${code}:${normalizeTitleKey(title)}`;
    const existingId = assignmentKeyIndex.get(matchKey);
    const id = existingId || incoming.id || `study:${matchKey}`;
    const cur = assignmentMap.get(id) || {
      id,
      source: incoming.source || 'blackboard',
      courseCode: code,
      courseTitle: incoming.courseTitle || code,
      title,
      category: incoming.category || inferCategory(title),
      dueAt: '',
      dueDisplay: '',
      submitted: null,
      submittedAt: '',
      grade: '',
      completed: false,
      completedAt: '',
      staleHistorical: false,
      archivedReason: '',
      restoredFromArchive: false,
      manualArchived: false,
      userNote: '',
      bbNote: '',
      url: incoming.url || '',
    };
    if (incoming.courseTitle && cur.courseTitle === cur.courseCode) cur.courseTitle = incoming.courseTitle;
    if (incoming.category && cur.category === 'Assignment') cur.category = incoming.category;
    if (incoming.dueAt) cur.dueAt = incoming.dueAt;
    if (incoming.dueDisplay) cur.dueDisplay = incoming.dueDisplay;
    if (incoming.submitted === true) {
      cur.submitted = true;
    } else if (incoming.submitted === false && cur.submitted !== true) {
      cur.submitted = false;
    } else if (incoming.submitted === null && cur.submitted === undefined) {
      cur.submitted = null;
    }
    if (incoming.submittedAt) cur.submittedAt = incoming.submittedAt;
    if (incoming.grade) cur.grade = incoming.grade;
    if (incoming.bbNote && (cur.submitted !== true || incoming.submitted === true)) cur.bbNote = incoming.bbNote;
    if (incoming.url) cur.url = incoming.url;
    if (incoming.source) cur.source = incoming.source;

    const prev = prevById.get(id) || prevByKey.get(matchKey);
    if (prev) {
      cur.completed = !!prev.completed;
      cur.completedAt = prev.completedAt || '';
      cur.userNote = prev.userNote || '';
      cur.restoredFromArchive = !!prev.restoredFromArchive;
      cur.manualArchived = !!prev.manualArchived;
    } else if (incoming.completedHint === true) {
      cur.completed = true;
    }

    assignmentMap.set(id, cur);
    assignmentKeyIndex.set(matchKey, id);
  };

  const sourceExists = fs.existsSync(sourceDir);
  let hasSummaryMd = false;
  let hasStructuredData = false;

  if (sourceExists) {
    const inspectData = readJsonSafe(path.join(sourceDir, 'inspect_result.json'));
    if (inspectData?.blackboard?.courseLinks) {
      sourcesFound.push('inspect_result.json');
      for (const link of inspectData.blackboard.courseLinks) {
        const code = extractCourseCode(link.text);
        if (!code) continue;
        const cidMatch = String(link.href || '').match(/[?&]id=([^&]+)/);
        ensureCourse(courseMap, code, {
          cid: cidMatch ? cidMatch[1] : '',
          title: cleanCourseDisplayTitle(link.text, code),
          fullTitle: link.text,
          blackboardUrl: link.href,
        });
      }
    }

    const bbStruct = readJsonSafe(path.join(sourceDir, 'bb_structure.json'));
    if (bbStruct) {
      sourcesFound.push('bb_structure.json');
      for (const c of bbStruct.courses || []) {
        const code = extractCourseCode(c.code || c.title);
        if (!code) continue;
        ensureCourse(courseMap, code, {
          cid: c.cid || '',
          title: cleanCourseDisplayTitle(c.title, code),
          fullTitle: c.title || code,
          blackboardUrl: c.finalUrl || `https://bb.cuhk.edu.cn/webapps/blackboard/execute/launcher?type=Course&id=${c.cid}&url=`,
          menuLinks: Array.isArray(c.menuLinks) ? c.menuLinks : [],
        });
      }
      const events = Array.isArray(bbStruct.calendar?.events) ? bbStruct.calendar.events : [];
      for (const ev of events) {
        const code = extractCourseCode(ev.calendarName || ev.calendarId);
        if (!code) continue;
        const course = ensureCourse(courseMap, code);
        const dueAt = parseIsoOrBjt(ev.endDate || ev.startDate || ev.end || ev.start);
        const dueDisplay = ev.end ? formatBjt(parseIsoOrBjt(ev.end)) : (dueAt ? formatBjt(dueAt) : '');
        upsertAssignment({
          id: ev.itemSourceId ? `bb:${ev.itemSourceId}` : `bb:${code}:${normalizeTitleKey(ev.title)}`,
          source: 'blackboard_calendar',
          courseCode: code,
          courseTitle: course?.fullTitle || ev.calendarName || code,
          title: ev.title,
          category: inferCategory(ev.title, ev.eventType),
          dueAt,
          dueDisplay,
          url: course?.blackboardUrl || '',
        });
      }
    }

    const bbFull = readJsonSafe(path.join(sourceDir, 'bb_full.json'));
    if (bbFull && Array.isArray(bbFull.courses)) {
      sourcesFound.push('bb_full.json');
      for (const c of bbFull.courses) {
        const code = extractCourseCode(c.code || c.title);
        if (!code) continue;
        const course = ensureCourse(courseMap, code, {
          cid: c.cid || '',
          title: cleanCourseDisplayTitle(c.title, code),
          fullTitle: c.title || code,
          blackboardUrl: `https://bb.cuhk.edu.cn/webapps/blackboard/execute/launcher?type=Course&id=${c.cid}&url=`,
          gradesUrl: c.cid ? `https://bb.cuhk.edu.cn/webapps/bb-mygrades-BBLEARN/myGrades?course_id=${c.cid}&stream_name=mygrades` : '',
        });
        for (const row of c.gradeRows || []) {
          const rawTitle = String(row.title || '').trim();
          if (!rawTitle || /^(Total|Weighted Total)$/i.test(rawTitle)) {
            if (/^Total$/i.test(rawTitle) && row.grade && row.grade !== '-') course.totalGrade = row.grade;
            continue;
          }
          const parsedStatus = parseGradeStatus(row);
          const cleanTitle = cleanGradeRowTitle(rawTitle);
          const parsedDue = parseDueFromGradeTitle(rawTitle);
          const detailMatch = (c.assignmentDetails || []).find((d) => normalizeTitleKey(d.itemTitle) === normalizeTitleKey(cleanTitle));
          upsertAssignment({
            id: `bbgrade:${code}:${normalizeTitleKey(cleanTitle)}`,
            source: 'blackboard_grades',
            courseCode: code,
            courseTitle: course.fullTitle,
            title: cleanTitle,
            category: inferCategory(cleanTitle),
            dueAt: parsedDue.dueAt,
            dueDisplay: parsedDue.dueDisplay,
            submitted: parsedStatus.submitted,
            submittedAt: parsedStatus.submittedAt,
            grade: parsedStatus.grade,
            bbNote: parsedStatus.bbNote,
            url: row.linkHref || detailMatch?.href || course.gradesUrl || course.blackboardUrl,
          });
        }
        mergeAnnouncements(code, c.announcements);
        const examInfo = extractExamFromAnnouncements(courseAnnouncements.get(code) || c.announcements);
        if (examInfo) {
          course.exam = { ...course.exam, ...examInfo };
        }
      }
    }

    const bbAnnFull = readJsonSafe(path.join(sourceDir, 'bb_announcements_full.json'));
    if (bbAnnFull && typeof bbAnnFull === 'object') {
      sourcesFound.push('bb_announcements_full.json');
      for (const [rawCode, list] of Object.entries(bbAnnFull)) {
        const code = extractCourseCode(rawCode);
        if (!code) continue;
        const course = ensureCourse(courseMap, code);
        mergeAnnouncements(code, list);
        const examInfo = extractExamFromAnnouncements(courseAnnouncements.get(code));
        if (examInfo) {
          course.exam = { ...course.exam, ...examInfo };
        }
      }
    }

    const bbMetaClean = readJsonSafe(path.join(sourceDir, 'bb_meta_clean.json'));
    if (bbMetaClean && Array.isArray(bbMetaClean.courseClean)) {
      sourcesFound.push('bb_meta_clean.json');
      for (const cc of bbMetaClean.courseClean) {
        const code = extractCourseCode(cc.code);
        if (!code) continue;
        const course = ensureCourse(courseMap, code);
        for (const asg of cc.asgs || []) {
          const title = String(asg?.itemTitle || '').trim();
          if (!title) continue;
          const text = String(asg?.text || '');
          const isSubmitted = /^Review Submission History:/i.test(text);
          const parsedDue = parseDueFromMetaText(text);
          upsertAssignment({
            id: `bbmeta:${code}:${normalizeTitleKey(title)}`,
            source: 'blackboard_meta',
            courseCode: code,
            courseTitle: course.fullTitle,
            title,
            category: inferCategory(title),
            dueAt: parsedDue.dueAt,
            dueDisplay: parsedDue.dueDisplay,
            submitted: isSubmitted ? true : null,
            bbNote: isSubmitted ? '已有提交记录（Review Submission History）' : '',
            url: asg.href || course.blackboardUrl,
          });
        }
      }
    }

    const cecTurnitin = readJsonSafe(path.join(sourceDir, 'cec_turnitin.json'));
    if (Array.isArray(cecTurnitin) && cecTurnitin.length) {
      sourcesFound.push('cec_turnitin.json');
      for (const item of cecTurnitin) {
        const code = extractCourseCode(item.code || item.label);
        if (!code) continue;
        const course = ensureCourse(courseMap, code);
        const anns = courseAnnouncements.get(code) || [];
        const paperAnn = anns.find((a) => /期末论文/.test(`${a.title} ${a.details}`));
        const dueIso = paperAnn ? parseMonthDayToIso(paperAnn.details, 23, 59) : '';
        const frameUrl = item.frames?.[0]?.url || course.blackboardUrl;
        upsertAssignment({
          id: `turnitin:${code}:finalpaper`,
          source: 'blackboard_turnitin',
          courseCode: code,
          courseTitle: course.fullTitle,
          title: `${code} 期末论文（电子查重 + 纸质提交）`,
          category: 'Project',
          dueAt: dueIso,
          dueDisplay: dueIso ? formatBjt(dueIso) : '第13周课堂提交',
          submitted: null,
          bbNote: 'Turnitin 查重入口（需交电子版+纸质版）',
          url: frameUrl,
        });
      }
    }

    scanCourseDirectories(sourceDir, courseMap);

    for (const jsonName of ['study_hub_export.json', 'study_data.json', 'study-data.json', 'study_summary.json']) {
      const sj = readJsonSafe(path.join(sourceDir, jsonName));
      if (!sj || typeof sj !== 'object') continue;
      hasStructuredData = true;
      sourcesFound.push(jsonName);
      for (const sc of sj.courses || []) {
        const code = extractCourseCode(sc.code || sc.title);
        if (!code) continue;
        const course = ensureCourse(courseMap, code, sc);
        mergeStructuredCourse(course, sc);
      }
      for (const sa of sj.assignments || []) {
        const code = extractCourseCode(sa.courseCode || sa.course || sa.courseTitle);
        if (!code) continue;
        const course = ensureCourse(courseMap, code);
        upsertAssignment({
          ...sa,
          courseCode: code,
          courseTitle: sa.courseTitle || course.fullTitle,
          dueAt: parseIsoOrBjt(sa.dueAt || sa.due || sa.deadline),
          dueDisplay: sa.dueDisplay || sa.due || sa.deadline || '',
          source: jsonName,
        });
      }
    }

    const summaryMd = readTextSafe(path.join(sourceDir, 'SUMMARY.md'));
    if (summaryMd) {
      hasSummaryMd = true;
      sourcesFound.push('SUMMARY.md');
      parseSummaryMarkdown(summaryMd, courseMap, upsertAssignment);
    }
  }

  for (const prev of existingAssignments) {
    if (prev?.source === 'manual' && !assignmentMap.has(prev.id)) {
      assignmentMap.set(prev.id, prev);
    }
  }

  // 智能归档旧学期模板项（>90天未交）及已出分的期中考试重复占位行，避免拉虚本学期未交计数
  const staleThresholdMs = STALE_OVERDUE_DAYS * 86400 * 1000;
  const recentAnnWindowMs = RECENT_ACTIVE_ANN_DAYS * 86400 * 1000;
  const allAssignmentsList = [...assignmentMap.values()];
  const gradedMidtermCourses = new Set(
    allAssignmentsList
      .filter((a) => /mid-?term/i.test(a.title) && (a.submitted === true || !!a.grade))
      .map((a) => a.courseCode)
  );
  for (const a of allAssignmentsList) {
    if (a.manualArchived) {
      a.staleHistorical = true;
      a.archivedReason = a.archivedReason || '手动归档';
      continue;
    }
    if (a.restoredFromArchive) {
      a.staleHistorical = false;
      a.archivedReason = '';
      continue;
    }
    if (a.category === 'Exam' && a.submitted === false && !a.dueAt && gradedMidtermCourses.has(a.courseCode)) {
      a.staleHistorical = true;
      a.archivedReason = '已有出分记录的期中考试占位项';
      continue;
    }
    const dueMs = a.dueAt ? Date.parse(a.dueAt) : NaN;
    if (Number.isFinite(dueMs) && nowMs - dueMs > staleThresholdMs && a.submitted !== true && !a.completed) {
      // 若近期课程公告明确布置该项目为本学期末任务（如 CSC5010 11-26 公告重启 NLP 项目），则保留为活跃待办
      const anns = courseAnnouncements.get(a.courseCode) || [];
      const activeByRecentAnn = /nlp\s*project/i.test(a.title) && anns.some((ann) => {
        const postedMs = parseAnnouncementPostedMs(ann.details);
        return Number.isFinite(postedMs) && nowMs - postedMs <= recentAnnWindowMs
          && /nlp\s*(?:model\s*)?projects?/i.test(`${ann.title} ${ann.details}`);
      });
      if (activeByRecentAnn) {
        a.staleHistorical = false;
        a.archivedReason = '';
        a.dueAt = ''; // BB 沿用旧学期 May 17 日期，清空以免误报逾期 199 天
        a.dueDisplay = '本学期末（11/26 公告，BB 沿用旧日期）';
        a.bbNote = a.bbNote || '课程公告确认本学期末提交';
      } else {
        a.staleHistorical = true;
        a.archivedReason = `旧学期模板项（逾期 ${Math.floor((nowMs - dueMs) / 86400000)} 天且无提交记录）`;
      }
    } else {
      a.staleHistorical = false;
      a.archivedReason = '';
    }
  }

  const courses = [...courseMap.values()].sort((a, b) => a.code.localeCompare(b.code));
  for (const c of courses) {
    c.materials.sort((a, b) => a.relPath.localeCompare(b.relPath));
  }
  const assignments = [...assignmentMap.values()].sort((a, b) => {
    const ta = a.dueAt ? Date.parse(a.dueAt) : Infinity;
    const tb = b.dueAt ? Date.parse(b.dueAt) : Infinity;
    return ta - tb || a.courseCode.localeCompare(b.courseCode) || a.title.localeCompare(b.title);
  });

  const syncedAt = now.toISOString();
  const data = {
    version: 1,
    updatedAt: syncedAt,
    lastSyncAt: syncedAt,
    syncStatus: {
      sourceDir,
      sourceExists,
      sourcesFound: [...new Set(sourcesFound)],
      hasSummaryMd,
      hasStructuredData,
      coursesCount: courses.length,
      assignmentsCount: assignments.length,
      materialsCount: courses.reduce((s, c) => s + c.materials.length, 0),
      message: !sourceExists
        ? '同步目录尚未创建，等待 #1768 抓取结果'
        : (hasSummaryMd || hasStructuredData)
          ? '已导入 #1768 完整学业数据'
          : courses.length
            ? '已导入 Blackboard 课程与作业状态；考试汇总与 NotebookLM 笔记待 #1768 落盘后一键刷新'
            : '同步目录为空，等待 #1768 写入数据',
    },
    courses,
    assignments,
  };

  writeJsonAtomic(filePath, data);
  return data;
}

/** 读取学业中心持久化数据；若尚无本地缓存且 #1768 目录已存在则首次自动导入。 */
export function loadStudyHub({ autoSync = true, filePath = studyFilePath(), sourceDir = studySourceDir() } = {}) {
  const existing = readJsonSafe(filePath);
  if (existing && Array.isArray(existing.courses) && Array.isArray(existing.assignments)) {
    return existing;
  }
  if (autoSync && fs.existsSync(sourceDir)) {
    return syncStudyFromSource({ sourceDir, filePath });
  }
  return {
    version: 1,
    updatedAt: '',
    lastSyncAt: '',
    syncStatus: {
      sourceDir,
      sourceExists: fs.existsSync(sourceDir),
      sourcesFound: [],
      hasSummaryMd: false,
      hasStructuredData: false,
      coursesCount: 0,
      assignmentsCount: 0,
      materialsCount: 0,
      message: '尚未同步学业数据，请点击「同步 #1768 数据」',
    },
    courses: [],
    assignments: [],
  };
}

/** 计算顶部汇总统计卡片所需的实时指标（主计数仅统计本学期活跃项，剥离已归档旧模板项）。 */
export function buildStudySummary(data, nowMs = Date.now()) {
  const allAssignments = data?.assignments || [];
  const activeAssignments = allAssignments.filter((a) => !a.staleHistorical);
  const archivedCount = allAssignments.length - activeAssignments.length;
  const courses = data?.courses || [];
  const soonWindowMs = 72 * 3600 * 1000; // 来源：用户原话高亮即将截止作业，采用 72 小时（3 天）窗口
  let completed = 0;
  let submitted = 0;
  let unsubmitted = 0;
  let overdue = 0;
  let dueSoon = 0;
  for (const a of activeAssignments) {
    if (a.completed) completed += 1;
    if (a.submitted === true) submitted += 1;
    else if (a.submitted === false || a.submitted === null) unsubmitted += 1;
    const dueMs = a.dueAt ? Date.parse(a.dueAt) : NaN;
    if (Number.isFinite(dueMs)) {
      const unfinished = !a.completed && a.submitted !== true;
      if (dueMs < nowMs && unfinished) overdue += 1;
      else if (dueMs >= nowMs && dueMs - nowMs <= soonWindowMs && unfinished) dueSoon += 1;
    }
  }
  const examCourses = courses.filter((c) => c.exam?.hasExam !== false && c.exam?.status !== 'no_exam');
  return {
    coursesTotal: courses.length,
    examCoursesTotal: examCourses.length,
    assignmentsTotal: activeAssignments.length,
    allAssignmentsTotal: allAssignments.length,
    archivedCount,
    completedCount: completed,
    submittedCount: submitted,
    unsubmittedCount: unsubmitted,
    overdueCount: overdue,
    dueSoonCount: dueSoon,
    examsPublishedCount: examCourses.filter((c) => c.exam?.status === 'published').length,
    notebooksReadyCount: examCourses.filter((c) => c.notebook?.url || c.notebook?.noteContent).length,
    materialsTotal: courses.reduce((s, c) => s + (c.materials?.length || 0), 0),
    examMaterialsTotal: examCourses.reduce((s, c) => s + (c.materials?.length || 0), 0),
  };
}

/** 切换作业完成状态、归档恢复状态或更新个人备注，并持久化到 study-hub.json。 */
export function updateAssignment(patch, { filePath = studyFilePath(), sourceDir = studySourceDir() } = {}) {
  const data = loadStudyHub({ autoSync: true, filePath, sourceDir });
  const id = String(patch?.id || '').trim();
  if (!id) throw new Error('缺少作业 id');
  const item = data.assignments.find((a) => a.id === id);
  if (!item) throw new Error('找不到对应作业');
  if (typeof patch.completed === 'boolean') {
    item.completed = patch.completed;
    item.completedAt = patch.completed ? new Date().toISOString() : '';
  }
  if (typeof patch.userNote === 'string') {
    item.userNote = patch.userNote.trim();
  }
  if (patch.submitted === true || patch.submitted === false || patch.submitted === null) {
    item.submitted = patch.submitted;
  }
  if (typeof patch.staleHistorical === 'boolean') {
    item.staleHistorical = patch.staleHistorical;
    item.restoredFromArchive = !patch.staleHistorical;
    item.manualArchived = patch.staleHistorical;
    item.archivedReason = patch.staleHistorical ? (patch.archivedReason || '手动归档') : '';
  }
  data.updatedAt = new Date().toISOString();
  writeJsonAtomic(filePath, data);
  return item;
}

/** 手动新增一条学业作业/截止事项并持久化。 */
export function addManualAssignment(input, { filePath = studyFilePath(), sourceDir = studySourceDir() } = {}) {
  const data = loadStudyHub({ autoSync: true, filePath, sourceDir });
  const title = String(input?.title || '').trim();
  const courseCode = extractCourseCode(input?.courseCode) || String(input?.courseCode || '').trim().toUpperCase();
  if (!courseCode || !title) throw new Error('课程代码和作业名称不能为空');
  const dueAt = parseIsoOrBjt(input?.dueAt || '');
  const item = {
    id: `manual:${courseCode}:${Date.now()}`,
    source: 'manual',
    courseCode,
    courseTitle: data.courses.find((c) => c.code === courseCode)?.fullTitle || courseCode,
    title,
    category: input?.category || inferCategory(title),
    dueAt,
    dueDisplay: dueAt ? formatBjt(dueAt) : String(input?.dueDisplay || ''),
    submitted: false,
    submittedAt: '',
    grade: '',
    completed: false,
    completedAt: '',
    userNote: String(input?.userNote || '').trim(),
    bbNote: '手动添加',
    url: data.courses.find((c) => c.code === courseCode)?.blackboardUrl || '',
  };
  data.assignments.push(item);
  data.updatedAt = new Date().toISOString();
  writeJsonAtomic(filePath, data);
  return item;
}

/** 安全解析本地课件文件路径，禁止越出 #1768 学业目录。 */
export function resolveStudyMaterialPath(relPath, { sourceDir = studySourceDir() } = {}) {
  const cleanRel = String(relPath || '').trim();
  if (!cleanRel || cleanRel.includes('\0')) return null;
  const base = path.resolve(sourceDir);
  const full = path.resolve(base, cleanRel);
  if (full !== base && !full.startsWith(base + path.sep)) return null;
  if (!fs.existsSync(full) || !fs.statSync(full).isFile()) return null;
  return full;
}
