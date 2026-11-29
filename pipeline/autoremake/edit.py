"""环 5 剪辑：breakdown.json（切点、拍点）+ qa_report.json（每镜采用的候选）→ edit_decisions.json（时间线）→ 成片。

时间线 schema 照 r2-edit.md §1（auto-remake.timeline.v1）；复刻片切点照原片、不强行吸附拍点（r2 §2），
每镜记 beat_lock 供质检。ffmpeg 负责底层拼接（compile_timeline.py），包装层（字幕贴纸）走 Remotion，
本片用户没要字幕贴纸（post_overlays 为空），所以 packaging 为空。
"""
from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

import cv2
import numpy as np

from . import analyze as A
from . import produce
from .compile_timeline import build_command
from .core import Project, ffprobe, read_json, write_json
from .qa import CELL


def timeline(p: Project) -> dict:
    bd = read_json(p.a('breakdown.json'))
    plan = read_json(p.a('production_plan.json'))
    qa = read_json(p.a('qa_report.json'))
    shots = []
    for s in bd['shots']:
        rec = qa['shots'][s['id']]
        cand = next(c for c in produce.current(p, plan, s['id']) if c['id'] == rec['adopted'])
        shots.append({'id': s['id'], 'start': s['start'], 'end': s['end'],
                      'source': {'kind': 'video', 'path': cand['clip'], 'in': 0.0, 'playback_rate': 1.0,
                                 'asset_id': f"{s['id']}/{cand['id']}"},
                      'transition_in': {'kind': 'cut'}, 'beat_lock': s.get('beat_lock'),
                      'qa': {'verdict': rec['verdict'], 'route': cand['route']}})
    src = bd['source']
    return {'schema': 'auto-remake.timeline.v1',
            'output': {'width': src['width'], 'height': src['height'], 'fps': round(src['fps']),
                       'duration': shots[-1]['end']},
            'beat_grid': {'bpm': bd.get('bpm'), 'beats': bd.get('beats', [])},
            'shots': shots,
            # 配乐用原片音轨（同 r2 黑猫占位片 audio.music）
            'audio': {'music': {'path': src['video'], 'in': 0, 'volume': 1.0, 'role': 'reference_music'}},
            'packaging': {'text_overlays': [], 'sticker_overlays': [], 'sfx': []}}


# 来源：逐镜对照每镜取 3 个时刻（起、中、止），同拆解技能「看起止和中间」
SHEET_POS = (0.15, 0.5, 0.85)


def compare_sheet(p: Project, bd: dict, final: Path) -> Path:
    """原片 vs 成片逐镜对照：每镜一行，左三格原片（起中止）、右三格成片同一时刻，行首写镜号和机位。"""
    w = CELL // 2
    h = int(w * bd['source']['height'] / bd['source']['width'])
    rows = []
    for s in bd['shots']:
        cells = []
        for src in (bd['source']['video'], final):
            for k in SHEET_POS:
                f = A.frames(Path(src), s['start'] + s['dur'] * k, 0.05, (w, h))[:1]
                cells.append(f[0] if len(f) else np.full((h, w, 3), 255, np.uint8))
            cells.append(np.full((h, 6, 3), 0, np.uint8))
        row = np.hstack(cells[:-1])
        row = cv2.cvtColor(row, cv2.COLOR_RGB2BGR)
        cv2.putText(row, f"{s['id']} {s['start']:.2f}s", (3, 14), cv2.FONT_HERSHEY_SIMPLEX, 0.45, (0, 0, 220), 1)
        rows.append(row)
    cols = [np.vstack(rows[i:i + 6] + [np.full_like(rows[0], 255)] * (6 - len(rows[i:i + 6]))) for i in range(0, len(rows), 6)]
    gap = np.full((cols[0].shape[0], 12, 3), 255, np.uint8)
    img = np.hstack(sum([[c, gap] for c in cols], [])[:-1])
    out = p.a('compare_sheet.jpg')
    cv2.imwrite(str(out), img, [cv2.IMWRITE_JPEG_QUALITY, 88])
    return out


def run_stage(p: Project) -> str:
    tl = timeline(p)
    write_json(p.a('edit_decisions.json'), tl)
    out = p.assets / 'render' / 'final.mp4'
    out.parent.mkdir(parents=True, exist_ok=True)
    cmd = build_command(p.a('edit_decisions.json'), out)
    lock = shutil.which('render-lock')
    subprocess.run(([lock] if lock else []) + cmd, check=True)
    dec = subprocess.run(['ffmpeg', '-v', 'error', '-i', str(out), '-f', 'null', '-'], capture_output=True, text=True)
    bd = read_json(p.a('breakdown.json'))
    write_json(p.a('render_report.json'), {'final': str(out), 'probe': ffprobe(out), 'decode_errors': dec.stderr.strip(),
                                           'compare_sheet': str(compare_sheet(p, bd, out))})
    return 'completed'
