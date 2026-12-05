import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';

function makeKanbanFixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-kanban-'));
  const boardDir = path.join(tmp, 'team');
  const notesDir = path.join(tmp, 'notes');
  const binDir = path.join(tmp, 'bin');
  fs.mkdirSync(boardDir, { recursive: true });
  fs.mkdirSync(notesDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  const teamFile = path.join(tmp, 'gate-team.json');
  fs.writeFileSync(teamFile, JSON.stringify({
    lead: { name: 'G哥', aliases: ['g哥', 'gge'], id: '100' },
    subs: {
      cjiang: { name: 'C酱', id: '101' },
      gjiang: { name: '大豆包', id: '102' },
    },
  }));
  fs.writeFileSync(path.join(tmp, 'config.toml'), [
    '[[projects]]',
    'name = "gge"',
    'team_name = "G哥"',
    '[[projects]]',
    'name = "cjiang"',
    'team_name = "C酱"',
    '[[projects]]',
    'name = "gjiang"',
    'team_name = "大豆包"',
  ].join('\n'));

  const logFile = path.join(tmp, 'calls.jsonl');
  const boardBin = path.join(binDir, 'board');
  const handoffBin = path.join(binDir, 'ws-handoff');

  fs.writeFileSync(boardBin, `#!/usr/bin/env python3
import json, os, sys
from pathlib import Path

log_file = Path(${JSON.stringify(logFile)})
board_file = Path(os.environ["BOARD_DIR"]) / "board.jsonl"
argv = sys.argv[1:]
with log_file.open("a", encoding="utf-8") as fh:
    fh.write(json.dumps({"bin": "board", "argv": argv, "env": {
        "CC_SESSION_KEY": os.environ.get("CC_SESSION_KEY", ""),
        "CC_PROJECT": os.environ.get("CC_PROJECT", ""),
        "BOTHOUSE_DATA_DIR": os.environ.get("BOTHOUSE_DATA_DIR", ""),
    }}, ensure_ascii=False) + "\\n")

items = [json.loads(l) for l in board_file.read_text(encoding="utf-8").splitlines() if l.strip()] if board_file.exists() else []
cmd = argv[0] if argv else ""
if cmd == "move" and len(argv) >= 4 and argv[2] == "--to":
    nid, to = int(argv[1]), argv[3]
    if to.startswith("discord:ws-"):
        print("board move: 是工作区，不能当归属频道", file=sys.stderr)
        sys.exit(1)
    for it in items:
        if it["id"] == nid:
            it["chat"] = to
elif cmd == "update" and len(argv) >= 3:
    nid = int(argv[1])
    for it in items:
        if it["id"] == nid:
            it["status"] = argv[2]
            it.pop("backlog", None)
            if len(argv) > 3 and argv[3]:
                it["where"] = argv[3]
            if len(argv) > 4 and argv[4]:
                it["who"] = argv[4]
elif cmd == "backlog" and len(argv) >= 2:
    nid = int(argv[1])
    for it in items:
        if it["id"] == nid:
            it["backlog"] = "12-04 01:50"
            if "--why" in argv:
                it["backlog_why"] = argv[argv.index("--why") + 1]
elif cmd == "pause" and len(argv) >= 2:
    nid = int(argv[1])
    for it in items:
        if it["id"] == nid:
            it["paused"] = "12-04 01:50"
            it.pop("ws", None)
            if len(argv) > 2:
                it["pause_why"] = argv[2]
elif cmd == "done" and len(argv) >= 2:
    nid = int(argv[1])
    items = [it for it in items if it["id"] != nid]
board_file.write_text("".join(json.dumps(it, ensure_ascii=False) + "\\n" for it in items), encoding="utf-8")
print("ok")
`);
  fs.chmodSync(boardBin, 0o755);

  fs.writeFileSync(handoffBin, `#!/usr/bin/env python3
import json, os, sys
from pathlib import Path

log_file = Path(${JSON.stringify(logFile)})
board_file = Path(os.environ["BOARD_DIR"]) / "board.jsonl"
argv = sys.argv[1:]
with log_file.open("a", encoding="utf-8") as fh:
    fh.write(json.dumps({"bin": "ws-handoff", "argv": argv, "env": {
        "CC_SESSION_KEY": os.environ.get("CC_SESSION_KEY", ""),
        "CC_PROJECT": os.environ.get("CC_PROJECT", ""),
        "BOTHOUSE_DATA_DIR": os.environ.get("BOTHOUSE_DATA_DIR", ""),
    }}, ensure_ascii=False) + "\\n")

print("ws-handoff: 回执 /tmp/fake.err；本命令被打断也会在后台交完，没交成会在本频道补一句。看到最后一行「任务板 #N」才算交出", file=sys.stderr)
if os.environ.get("MOCK_HANDOFF_FAIL") == "1":
    print("ws-handoff: 模拟失败", file=sys.stderr)
    sys.exit(1)
nid = int(argv[1])
items = [json.loads(l) for l in board_file.read_text(encoding="utf-8").splitlines() if l.strip()]
it = next((x for x in items if x["id"] == nid), None)
if not it or not it.get("chat") or not os.path.isfile(it.get("where") or ""):
    print(f"ws-handoff: #{nid} 不是 ws-handoff 交的活，没法接回", file=sys.stderr)
    sys.exit(1)
it.pop("backlog", None)
it.pop("paused", None)
it["ws"] = "discord:ws-27"
if "--project" in argv:
    it["dispatcher"] = argv[argv.index("--project") + 1]
board_file.write_text("".join(json.dumps(x, ensure_ascii=False) + "\\n" for x in items), encoding="utf-8")
print(f"ws-handoff: #{nid} 交给 工作区27", file=sys.stderr)
`);
  fs.chmodSync(handoffBin, 0o755);

  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  return {
    tmp,
    boardDir,
    boardPath: path.join(boardDir, 'board.jsonl'),
    notesDir,
    logFile,
    cfg: {
      boardDir,
      boardBin,
      handoffBin,
      teamFile,
      chat: 'discord:1573941731982844045',
      notesDir,
      dataDir: path.join(tmp, 'data'),
    },
  };
}

function readCalls(logFile) {
  if (!fs.existsSync(logFile)) return [];
  return fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
}

test('members() 包含主角色 G哥(gge) 与 subs，projectOf 正确识别', async (t) => {
  const fx = makeKanbanFixture(t);
  const { members, projectOf } = await import('../src/kanban.mjs');
  const list = members(fx.cfg.teamFile);
  assert.deepEqual(list, [
    { project: 'gge', name: 'G哥' },
    { project: 'cjiang', name: 'C酱' },
    { project: 'gjiang', name: '大豆包' },
  ]);
  assert.equal(projectOf('G哥', list), 'gge');
  assert.equal(projectOf('工作区1G哥', list), 'gge');
  assert.equal(projectOf('大豆包', list), 'gjiang');
});

test('缺 chat 字段的旧待办（#767 同型）点开工先补归属再 ws-handoff --resume 成功，且过滤回执横幅', async (t) => {
  const fx = makeKanbanFixture(t);
  const existingNote = path.join(fx.notesDir, 'cron765.md');
  fs.writeFileSync(existingNote, '# #767\n', 'utf8');
  fs.writeFileSync(fx.boardPath, JSON.stringify({
    id: 767,
    what: 'drainOrphanedQueue 死会话队列报错',
    who: 'G哥',
    status: '待排期',
    backlog: '11-14 15:05',
    sk: 'discord:ws-old',
    ch: '1563964848755314753',
    where: existingNote,
    dispatcher: 'gge',
  }) + '\n');

  const { moveCard, loadKanban } = await import('../src/kanban.mjs');
  const r = await moveCard(fx.cfg, { id: 767, to: 'doing' });
  assert.equal(r.ok, true);
  assert.equal(r.message, 'ws-handoff: #767 交给 工作区27');
  assert.ok(!r.message.includes('回执 /tmp/fake.err'));

  const calls = readCalls(fx.logFile);
  assert.deepEqual(calls.map(c => `${c.bin}:${c.argv[0]}`), [
    'board:move', // 尝试 sk（工作区）被拒
    'board:move', // 退回 ch 补齐 chat
    'ws-handoff:--resume',
  ]);
  assert.equal(calls[1].argv[3], 'discord:1563964848755314753');
  assert.ok(calls[2].argv.includes('--project'));
  assert.equal(calls[2].argv[calls[2].argv.indexOf('--project') + 1], 'gge');
  // 在桥外调交活脚本要自己带上桥的数据目录，否则脚本和桥命令行找不到是哪一个桥
  assert.ok(calls.every(c => c.env.BOTHOUSE_DATA_DIR === fx.cfg.dataDir));

  const k = loadKanban(fx.cfg);
  assert.equal(k.columns.todo.length, 0);
  assert.equal(k.columns.doing.length, 1);
  assert.equal(k.columns.doing[0].id, 767);
});

test('缺交接文件的卡片开工自动建交接并更新 where 后交接成功', async (t) => {
  const fx = makeKanbanFixture(t);
  fs.writeFileSync(fx.boardPath, JSON.stringify({
    id: 901,
    what: '没有交接文件的旧待办',
    who: '大豆包',
    status: '待办',
    backlog: '12-04 01:00',
    chat: 'discord:1573941731982844045',
    where: '-',
    dispatcher: 'gjiang',
  }) + '\n');

  const { moveCard, loadKanban } = await import('../src/kanban.mjs');
  const r = await moveCard(fx.cfg, { id: 901, to: 'doing' });
  assert.equal(r.ok, true);
  const k = loadKanban(fx.cfg);
  assert.equal(k.columns.doing.length, 1);
  const item = JSON.parse(fs.readFileSync(fx.boardPath, 'utf8').trim());
  assert.ok(fs.existsSync(item.where));
  assert.match(fs.readFileSync(item.where, 'utf8'), /没有交接文件的旧待办/);
});

test('assignCard 在待办、暂停与在做三栏都能正确指派/改派', async (t) => {
  const fx = makeKanbanFixture(t);
  const note = path.join(fx.notesDir, 'task.md');
  fs.writeFileSync(note, '# 任务\n', 'utf8');
  fs.writeFileSync(fx.boardPath, [
    JSON.stringify({ id: 1, what: '待办项', who: 'G哥', status: '待排期', backlog: '12-04 01:00', ch: '1563964848755314753', where: note, dispatcher: 'gge' }),
    JSON.stringify({ id: 2, what: '暂停项', who: 'C酱', status: '暂停中', paused: '12-04 01:00', pause_why: '等确认', chat: 'discord:1573941731982844045', where: note, dispatcher: 'cjiang' }),
    JSON.stringify({ id: 3, what: '在做项', who: '工作区27大豆包', status: '在做', ws: 'discord:ws-27', chat: 'discord:1573941731982844045', where: note, dispatcher: 'gjiang' }),
  ].join('\n') + '\n');

  const { assignCard, loadKanban } = await import('../src/kanban.mjs');
  const r1 = await assignCard(fx.cfg, { id: 1, who: 'gjiang' });
  assert.equal(r1.ok, true);
  const r2 = await assignCard(fx.cfg, { id: 2, who: 'gge' });
  assert.equal(r2.ok, true);
  const r3 = await assignCard(fx.cfg, { id: 3, who: 'cjiang' });
  assert.equal(r3.ok, true);

  const k = loadKanban(fx.cfg);
  assert.equal(k.columns.todo[0].who, '大豆包');
  assert.equal(k.columns.paused[0].who, 'G哥');
  assert.equal(k.columns.doing[0].id, 3);
  const items = fs.readFileSync(fx.boardPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(items.find(x => x.id === 3).dispatcher, 'cjiang');
});

test('HTTP 接口 /api/kanban 与 /api/kanban/assign 与 /api/kanban/move 端到端正常', async (t) => {
  const fx = makeKanbanFixture(t);
  const note = path.join(fx.notesDir, 'http-note.md');
  fs.writeFileSync(note, '# 测试任务\n', 'utf8');
  fs.writeFileSync(fx.boardPath, JSON.stringify({
    id: 767,
    what: '测试HTTP看板任务',
    who: 'G哥',
    status: '待排期',
    backlog: '11-14 15:05',
    sk: 'discord:1563964848755314753',
    where: note,
    dispatcher: 'gge',
  }) + '\n');

  const cfgPath = path.join(fx.tmp, 'config.json');
  const dbPath = path.join(fx.tmp, 'hub.db');
  fs.writeFileSync(cfgPath, JSON.stringify({
    name: 'z家测试',
    web: { port: 0, key: 'kb-secret' },
    rootPath: path.join(fx.tmp, 'projects'),
    chromeProfile: path.join(fx.tmp, 'chrome-prof'),
    driver: 'direct',
    gateway: {
      win: false,
      management: 'http://127.0.0.1:1',
      boardFile: fx.boardPath,
      colabHomes: [],
      kanban: {
        boardDir: fx.boardDir,
        boardBin: fx.cfg.boardBin,
        handoffBin: fx.cfg.handoffBin,
        teamFile: fx.cfg.teamFile,
        notesDir: fx.notesDir,
      },
    },
    muse: { enabled: false },
  }));

  const prev = {
    cfg: process.env.MAITIAN_CONFIG,
    db: process.env.MAITIAN_DB,
    bdir: process.env.MAITIAN_KANBAN_BOARD_DIR,
    bbin: process.env.MAITIAN_KANBAN_BOARD_BIN,
    hbin: process.env.MAITIAN_KANBAN_HANDOFF_BIN,
    ndir: process.env.MAITIAN_KANBAN_NOTES_DIR,
  };
  process.env.MAITIAN_CONFIG = cfgPath;
  process.env.MAITIAN_DB = dbPath;
  process.env.MAITIAN_KANBAN_BOARD_DIR = fx.boardDir;
  process.env.MAITIAN_KANBAN_BOARD_BIN = fx.cfg.boardBin;
  process.env.MAITIAN_KANBAN_HANDOFF_BIN = fx.cfg.handoffBin;
  process.env.MAITIAN_KANBAN_NOTES_DIR = fx.notesDir;

  const { db } = await import('../src/db.mjs');
  const { startWeb } = await import('../src/web.mjs');
  const srv = startWeb();
  t.after(async () => {
    await new Promise(resolve => srv.close(resolve));
    db.close();
    for (const [k, envKey] of [
      ['cfg', 'MAITIAN_CONFIG'],
      ['db', 'MAITIAN_DB'],
      ['bdir', 'MAITIAN_KANBAN_BOARD_DIR'],
      ['bbin', 'MAITIAN_KANBAN_BOARD_BIN'],
      ['hbin', 'MAITIAN_KANBAN_HANDOFF_BIN'],
      ['ndir', 'MAITIAN_KANBAN_NOTES_DIR'],
    ]) {
      if (prev[k] === undefined) delete process.env[envKey];
      else process.env[envKey] = prev[k];
    }
  });
  await once(srv, 'listening');
  const base = `http://127.0.0.1:${srv.address().port}`;
  const headers = { cookie: 'mt_key=kb-secret', origin: base, 'content-type': 'application/json' };

  const htmlRes = await fetch(`${base}/kanban`, { headers: { cookie: 'mt_key=kb-secret' } });
  assert.equal(htmlRes.status, 200);
  const html = await htmlRes.text();
  assert.ok(!html.includes('if (!confirm('), 'kanban.html 不应再调用浏览器原生 confirm()');
  assert.ok(html.includes('data-assign'), 'kanban.html 应包含指派选择器');

  const listRes = await fetch(`${base}/api/kanban`, { headers: { cookie: 'mt_key=kb-secret' } });
  assert.equal(listRes.status, 200);
  const k = await listRes.json();
  assert.ok(k.members.some(m => m.project === 'gge' && m.name === 'G哥'));

  const assignRes = await fetch(`${base}/api/kanban/assign`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ id: 767, who: 'gjiang' }),
  });
  assert.equal(assignRes.status, 200);
  const assignJson = await assignRes.json();
  assert.equal(assignJson.ok, true);

  const moveRes = await fetch(`${base}/api/kanban/move`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ id: 767, to: 'doing' }),
  });
  assert.equal(moveRes.status, 200);
  const moveJson = await moveRes.json();
  assert.equal(moveJson.ok, true);
});

test('kanbanConfig 由交活脚本目录推出桥的数据目录', async () => {
  const { kanbanConfig } = await import('../src/kanban.mjs');
  const dataDir = path.join(os.tmpdir(), 'mt-kanban-data');
  const cfg = kanbanConfig({ gateway: { kanban: { leadDir: path.join(dataDir, 'collaboration', 'runtime', 'lead') } } }, path.join(dataDir, 'team', 'board.jsonl'));
  assert.equal(cfg.dataDir, dataDir);
});
