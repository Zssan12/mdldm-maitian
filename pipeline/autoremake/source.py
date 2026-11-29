"""环 0 选源：原片和选它的理由 → research_brief.json。

两种来源：
- 人给原片（project.json 的 source.video 已经是本机文件，第一期黑猫就是这样）；
- z家 对标页点「自动复刻」：source 里只有作品链接和对标数据（平台、作者、涨势、为什么选），这里用 watchvid 把原片下到项目目录。
"""
from __future__ import annotations

import json
import os
from pathlib import Path

from .core import Project, read_json, run, write_json

# 来源：z家 对标拆解用的同一个 watchvid（src/breakdown.mjs 的 WATCHVID、UV）
WATCHVID = Path.home() / '.cc-connect-maomao/data/tools/watchvid.py'
UV = '/opt/homebrew/bin/uv'
# 来源：沿用 src/breakdown.mjs 的 WATCHVID_TIMEOUT_MS = 900000（15 分钟）
WATCHVID_TIMEOUT_S = 900


def download(p: Project, url: str) -> tuple[Path, dict]:
    out = p.root / 'source'
    out.mkdir(parents=True, exist_ok=True)
    r = run([UV, 'run', '-q', '--script', os.environ.get('AUTOREMAKE_WATCHVID', str(WATCHVID)), url, '--out', out, '--keep-video'],
            timeout=WATCHVID_TIMEOUT_S)
    index = Path(r.stdout.strip().splitlines()[-1])
    d = index.parent
    video = d / 'video.mp4'
    if not video.is_file():
        raise RuntimeError(f'watchvid 没下到视频（图文作品没法复刻）：{d}')
    return video, read_json(d / 'meta.json', {})


def run_stage(p: Project) -> str:
    src = p.cfg['source']
    video = Path(src['video']) if src.get('video') else None
    meta = {}
    if not (video and video.is_file()):
        if not src.get('url'):
            return 'awaiting_human:project.json 的 source 既没有本机原片也没有作品链接'
        video, meta = download(p, src['url'])
        p.decide('source', 'download', 'source 只有链接，用 watchvid 下原片', url=src['url'], video=str(video))
    write_json(p.a('research_brief.json'), {
        'schema': 'autoremake.research_brief.v1', 'picked_by': src.get('picked_by', 'human'),
        'url': src.get('url'), 'video': str(video), 'why': src.get('why', ''),
        'title': src.get('title') or meta.get('title') or '', 'owner': src.get('owner') or meta.get('owner') or '',
        'platform': src.get('platform'), 'post_id': src.get('post_id'),
        'stats': src.get('stats') or meta.get('stat') or {}})
    return 'completed'
