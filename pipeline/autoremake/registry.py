"""自动复刻流水线向 z家 复刻页自动登记与同步状态/成片。

命令行直接跑 `python -m autoremake run <project.json>` 时调用：
- 开跑即登记进 z家（按 project.json 路径区分，同一原片多版本不丢失）；
- 每环状态变化和收尾时同步最新状态与成片路径；
- 自动带上项目或环境变量里的来源频道（CC_SESSION_KEY）与主导 AI（CC_PROJECT），落到对应账号分组；
- 登记失败只记事件告警，不打断流水线生产。
"""
from __future__ import annotations

import json
import os
import subprocess
from pathlib import Path
from typing import Any

from .core import Project

HUB = Path(__file__).resolve().parents[2]
# 来源：沿用 src/hub.mjs remake-adopt 8 秒回环超时并留子进程启动余量
SYNC_TIMEOUT_S = 15


def sync_to_hub(
    p: Project,
    *,
    state: str | None = None,
    detail: str | None = None,
    channel: str | None = None,
    session: str | None = None,
    group: str | None = None,
    title: str | None = None,
    version: str | None = None,
) -> dict[str, Any] | None:
    if os.environ.get('AUTOREMAKE_NO_REGISTER') == '1':
        return None
    hub_script = HUB / 'src' / 'hub.mjs'
    if not hub_script.is_file():
        return None

    cmd = ['node', str(hub_script), 'remake-adopt', str(p.config_path), '--json']
    ch = (channel or p.source_channel or '').strip()
    sess = (session or p.source_session or os.environ.get('CC_SESSION_KEY') or '').strip()
    grp = (group or p.target_group or '').strip()
    topic = p.source_topic
    if ch:
        cmd += ['--channel', ch]
    if sess:
        cmd += ['--session', sess]
    if topic:
        cmd += ['--topic', topic]
    if grp:
        cmd += ['--group', grp]
    if title:
        cmd += ['--title', title]
    if version:
        cmd += ['--version', version]
    if state:
        cmd += ['--state', state]
    if detail:
        cmd += ['--detail', detail]
    # 若调用方只隔离了 MAITIAN_DB 而未设独立 MAITIAN_CONFIG/MAITIAN_URL，强制走本地写库，避免误打线上 8787
    if os.environ.get('MAITIAN_DB') and not os.environ.get('MAITIAN_CONFIG') and not os.environ.get('MAITIAN_URL'):
        cmd.append('--local')

    try:
        r = subprocess.run(cmd, cwd=HUB, capture_output=True, text=True, timeout=SYNC_TIMEOUT_S)
        if r.returncode != 0:
            err = (r.stderr or r.stdout or '').strip()[-400:]
            p.event('hub_sync_warn', ok=False, rc=r.returncode, error=err)
            return None
        out = r.stdout.strip()
        data = json.loads(out) if out.startswith('{') else {'ok': True, 'raw': out}
        p.event('hub_sync', ok=True, task_id=data.get('id'), state=data.get('state'), group=data.get('group'))
        return data
    except Exception as e:
        p.event('hub_sync_warn', ok=False, error=f'{type(e).__name__}: {e}')
        return None
