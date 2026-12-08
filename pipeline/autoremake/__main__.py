"""自动复刻流水线 CLI。

  python -m autoremake run <project.json> [--until <环>]   从断点续跑：已完成且上游没变的环跳过，过期的重跑
  python -m autoremake status <project.json>               看各环状态（completed 但上游变了显示 stale）
"""
from __future__ import annotations

import argparse
import sys
import traceback

from . import breakdown, edit, feedback, plan, produce, publish, qa, source
from .core import DELIVERY_MODES, STAGES, Project, fingerprint
from .preflight import run_preflight
from .registry import sync_to_hub

RUNNERS = {'source': source.run_stage, 'breakdown': breakdown.run_stage, 'plan': plan.run_stage,
           'produce': produce.run_stage, 'qa': qa.run_stage, 'edit': edit.run_stage,
           'publish': publish.run_stage, 'feedback': feedback.run_stage}
STAGE_CN = {'source': '选源', 'breakdown': '拆解', 'plan': '规划', 'produce': '生产',
            'qa': '质检', 'edit': '剪辑', 'publish': '发布', 'feedback': '回流'}


def stage_view(p: Project) -> list[tuple[str, str, str]]:
    st = p.state()['stages']
    rows = []
    for s in STAGES:
        cur = st.get(s, {})
        status = cur.get('status', 'pending')
        if status == 'completed' and cur.get('fingerprint') != fingerprint(p, s):
            status = 'stale'
        rows.append((s, status, cur.get('note', '')))
    return rows


def cmd_run(p: Project, until: str | None, *, sync_opts: dict | None = None) -> int:
    sopts = sync_opts or {}
    mode_cn = '初版预览' if p.delivery_mode == 'preview' else '终版精修'
    p.event('run.start', mode=p.delivery_mode, until=until)
    # 开跑即登记进 z家 复刻页（含来源频道、自动分组与运行态）
    sync_to_hub(p, state='running', detail=f'命令行流水线已启动（{mode_cn}），准备预检', **sopts)
    pf = run_preflight(p)
    p.event('preflight', overall=pf['overall'], blocked=[k for k, v in pf['checks'].items() if v['status'] == 'blocked'])
    if pf['overall'] == 'blocked':
        blocked = [k for k, v in pf['checks'].items() if v['status'] == 'blocked']
        sync_to_hub(p, state='failed', detail=f"开跑前预检没过：{', '.join(blocked) or 'blocked'}", **sopts)
        return 2
    for s in STAGES:
        cur = p.state()['stages'].get(s, {})
        if cur.get('status') in ('completed', 'stopped') and cur.get('fingerprint') == fingerprint(p, s):
            p.event('skip', stage=s, why='已完成且上游没变')
            if s == until:
                break
            continue
        p.set_stage(s, 'running', note='')
        sync_to_hub(p, state='running', detail=f"流水线在跑：{STAGE_CN.get(s, s)}", **sopts)
        try:
            res = RUNNERS[s](p)
        except Exception as e:
            p.set_stage(s, 'failed', retryable=True, note=f'{type(e).__name__}: {e}', trace=traceback.format_exc()[-2000:])
            sync_to_hub(p, state='failed', detail=f"有一环失败了：{STAGE_CN.get(s, s)}——{type(e).__name__}: {e}", **sopts)
            return 1
        status, _, note = res.partition(':')
        p.set_stage(s, status, note=note, fingerprint=fingerprint(p, s))
        if status == 'awaiting_human':
            sync_to_hub(p, **sopts)
            return 0   # 停下等人确认不是失败：状态已写进 state.json，调用方读 state 判「等你」
        if status == 'failed':
            sync_to_hub(p, **sopts)
            return 1
        sync_to_hub(p, state='running' if (s != STAGES[-1] and s != until) else None, **sopts)
        if s == until:
            break
    sync_to_hub(p, **sopts)
    return 0


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog='autoremake')
    ap.add_argument('cmd', choices=['run', 'status'])
    ap.add_argument('project')
    ap.add_argument('--mode', choices=DELIVERY_MODES, default=None,
                    help='运行模式：preview（初版方向预览：免重抽、放行标红、单镜超时回退）或 final（终版精修：启用定向重抽与 needs_human 硬门禁）')
    ap.add_argument('--until', choices=STAGES)
    ap.add_argument('--redo', choices=STAGES, help='从这一环重做（这一环及下游都重跑；生产、质检只给变了的镜出新候选）')
    ap.add_argument('--channel', default='', help='来源频道（如 #擦边），用于自动归入对应发布账号分组')
    ap.add_argument('--session', default='', help='来源会话 ID（如 discord:1575406014088347759）')
    ap.add_argument('--group', default='', help='显式指定目标发布账号分组')
    ap.add_argument('--title', default='', help='展示标题（可选）')
    ap.add_argument('--version', default='', help='版本标签（如 v2 · 换脸水手服，可选）')
    a = ap.parse_args(argv)
    p = Project(a.project, mode=a.mode)
    if a.redo:
        for s in STAGES[STAGES.index(a.redo):]:
            if s in p.state()['stages']:
                p.set_stage(s, 'pending', note='人工点了重做', fingerprint=None)
    if a.cmd == 'status':
        for s, status, note in stage_view(p):
            print(f'{s:10s} {status:15s} {note}')
        return 0
    sync_opts = {k: v for k, v in {
        'channel': a.channel,
        'session': a.session,
        'group': a.group,
        'title': a.title,
        'version': a.version,
    }.items() if v}
    return cmd_run(p, a.until, sync_opts=sync_opts)


if __name__ == '__main__':
    sys.exit(main())
