// z家「看板」（/kanban）后端路由：读任务板四栏、首页今日数字、新建待办、拖动换栏（写操作走桥的 board / ws-handoff 命令，见 kanban.mjs）
import { config } from './feishu.mjs';
import { bridgeConfigOf } from './bridge-client.mjs';
import { kanbanConfig, loadKanban, createTodo, moveCard, assignCard } from './kanban.mjs';
import { send, readJson, requireMethod, requireJsonContentType, sameOriginOk } from './http-utils.mjs';

const cfg = () => kanbanConfig(config, bridgeConfigOf(config).boardFile);

async function writeBody(req, res) {
  if (!requireMethod(req, res, 'POST')) return null;
  if (!sameOriginOk(req)) { send(res, 403, { error: '不接受其他网站发起的操作' }); return null; }
  if (!requireJsonContentType(req, res)) return null;
  try { return await readJson(req, { strict: true }); } catch (e) { send(res, 400, { error: e.message }); return null; }
}

export async function handleKanbanRoutes(req, res, u) {
  if (u.pathname === '/api/kanban') {
    if (!requireMethod(req, res, 'GET')) return true;
    const data = loadKanban(cfg());
    send(res, data.error ? 500 : 200, data);
    return true;
  }
  if (u.pathname === '/api/kanban/summary') {
    if (!requireMethod(req, res, 'GET')) return true;
    const data = loadKanban(cfg());
    send(res, data.error ? 500 : 200, data.error ? data : data.summary);
    return true;
  }
  if (u.pathname === '/api/kanban/todo') {
    const body = await writeBody(req, res); if (!body) return true;
    const r = await createTodo(cfg(), body);
    send(res, r.ok ? 200 : 400, r);
    return true;
  }
  if (u.pathname === '/api/kanban/move') {
    const body = await writeBody(req, res); if (!body) return true;
    const r = await moveCard(cfg(), body);
    send(res, r.ok ? 200 : 400, r);
    return true;
  }
  if (u.pathname === '/api/kanban/assign') {
    const body = await writeBody(req, res); if (!body) return true;
    const r = await assignCard(cfg(), body);
    send(res, r.ok ? 200 : 400, r);
    return true;
  }
  return false;
}
