"""自动复刻流水线 CLI。

  python -m autoremake run <project.json> [--until <环>]   从断点续跑：已完成且上游没变的环跳过，过期的重跑
  python -m autoremake status <project.json>               看各环状态（completed 但上游变了显示 stale）
"""
from __future__ import annotations

import argparse
import sys
import traceback

from . import breakdown, edit, plan, produce, qa, stubs
from .core import STAGES, Project, fingerprint
from .preflight import run_preflight

RUNNERS = {'source': stubs.source, 'breakdown': breakdown.run_stage, 'plan': plan.run_stage,
           'produce': produce.run_stage, 'qa': qa.run_stage, 'edit': edit.run_stage,
           'publish': stubs.publish, 'feedback': stubs.feedback}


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


def cmd_run(p: Project, until: str | None) -> int:
    pf = run_preflight(p)
    p.event('preflight', overall=pf['overall'], blocked=[k for k, v in pf['checks'].items() if v['status'] == 'blocked'])
    if pf['overall'] == 'blocked':
        return 2
    for s in STAGES:
        cur = p.state()['stages'].get(s, {})
        if cur.get('status') in ('completed', 'stopped') and cur.get('fingerprint') == fingerprint(p, s):
            p.event('skip', stage=s, why='已完成且上游没变')
            if s == until:
                break
            continue
        p.set_stage(s, 'running', note='')
        try:
            res = RUNNERS[s](p)
        except Exception as e:
            p.set_stage(s, 'failed', retryable=True, note=f'{type(e).__name__}: {e}', trace=traceback.format_exc()[-2000:])
            return 1
        status, _, note = res.partition(':')
        p.set_stage(s, status, note=note, fingerprint=fingerprint(p, s))
        if status == 'awaiting_human':
            return 3
        if s == until:
            break
    return 0


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog='autoremake')
    ap.add_argument('cmd', choices=['run', 'status'])
    ap.add_argument('project')
    ap.add_argument('--until', choices=STAGES)
    a = ap.parse_args(argv)
    p = Project(a.project)
    if a.cmd == 'status':
        for s, status, note in stage_view(p):
            print(f'{s:10s} {status:15s} {note}')
        return 0
    return cmd_run(p, a.until)


if __name__ == '__main__':
    sys.exit(main())
