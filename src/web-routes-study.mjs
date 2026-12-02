// z家学业管理界面（/study）后端路由：读取聚合数据、作业勾选持久化、同步 #1768 与触发隔离浏览器抓取
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  studySourceDir,
  loadStudyHub,
  syncStudyFromSource,
  buildStudySummary,
  updateAssignment,
  addManualAssignment,
  resolveStudyMaterialPath,
} from './study-hub.mjs';
import { send, readJson, requireMethod, requireJsonContentType, sameOriginOk } from './http-utils.mjs';
import { ROOT_DIR } from './web-views.mjs';

const execFileAsync = promisify(execFile);
const BB_SYNC_SCRIPT = path.join(ROOT_DIR, 'scripts', 'sync_study_bb.py');
const BB_SYNC_ENDPOINT = process.env.MAITIAN_STUDY_CDP || 'http://127.0.0.1:9335';
const BB_SYNC_TIMEOUT_MS = 120_000;
const MIME_BY_EXT = {
  '.pdf': 'application/pdf',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.json': 'application/json; charset=utf-8',
};

let bbSyncInFlight = false;

function buildStudyPayload(data) {
  return {
    ...data,
    summary: buildStudySummary(data),
    bbSync: {
      inFlight: bbSyncInFlight,
      endpoint: BB_SYNC_ENDPOINT,
      scriptCommand: `python3 ${BB_SYNC_SCRIPT} --cdp ${BB_SYNC_ENDPOINT} --out ${studySourceDir()}`,
    },
  };
}

export async function handleStudyRoutes(req, res, u) {
  if (u.pathname === '/api/study') {
    if (!requireMethod(req, res, 'GET')) return true;
    const data = loadStudyHub({ autoSync: true });
    send(res, 200, buildStudyPayload(data));
    return true;
  }

  if (u.pathname === '/api/study/sync') {
    if (!requireMethod(req, res, 'POST')) return true;
    if (!sameOriginOk(req)) { send(res, 403, { error: '不接受其他网站发起的操作' }); return true; }
    if (!requireJsonContentType(req, res)) return true;
    let body;
    try { body = await readJson(req, { strict: true }); }
    catch { send(res, 400, { error: '请求格式不对' }); return true; }
    const mode = body?.mode === 'blackboard' ? 'blackboard' : 'source';

    if (mode === 'blackboard') {
      if (bbSyncInFlight) { send(res, 409, { error: 'Blackboard 同步正在跑，请稍候' }); return true; }
      bbSyncInFlight = true;
      try {
        await execFileAsync('python3', [BB_SYNC_SCRIPT, '--cdp', BB_SYNC_ENDPOINT, '--out', studySourceDir()], {
          timeout: BB_SYNC_TIMEOUT_MS,
        });
      } catch (e) {
        bbSyncInFlight = false;
        send(res, 502, { error: `Blackboard 浏览器同步失败：${(e.stderr || e.message || '').trim().slice(0, 240)}` });
        return true;
      }
      bbSyncInFlight = false;
    }

    const data = syncStudyFromSource();
    send(res, 200, buildStudyPayload(data));
    return true;
  }

  if (u.pathname === '/api/study/assignment') {
    if (!requireMethod(req, res, ['PATCH', 'POST'])) return true;
    if (!sameOriginOk(req)) { send(res, 403, { error: '不接受其他网站发起的操作' }); return true; }
    if (!requireJsonContentType(req, res)) return true;
    let body;
    try { body = await readJson(req, { strict: true }); }
    catch { send(res, 400, { error: '请求格式不对' }); return true; }

    try {
      const item = req.method === 'POST' && body?.action === 'add'
        ? addManualAssignment(body)
        : updateAssignment(body);
      const data = loadStudyHub({ autoSync: false });
      send(res, 200, { ok: true, item, summary: buildStudySummary(data) });
    } catch (e) {
      send(res, 400, { error: e.message || '更新作业状态失败' });
    }
    return true;
  }

  if (u.pathname === '/api/study/file') {
    if (!requireMethod(req, res, 'GET')) return true;
    const rel = u.searchParams.get('path') || '';
    const full = resolveStudyMaterialPath(rel);
    if (!full) { send(res, 404, { error: '找不到对应课件文件' }); return true; }
    const ext = path.extname(full).toLowerCase();
    const mime = MIME_BY_EXT[ext] || 'application/octet-stream';
    const disposition = ext === '.pdf' || ext === '.md' || ext === '.txt'
      ? `inline; filename*=UTF-8''${encodeURIComponent(path.basename(full))}`
      : `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(full))}`;
    send(res, 200, fs.readFileSync(full), mime, { 'content-disposition': disposition });
    return true;
  }

  return false;
}
