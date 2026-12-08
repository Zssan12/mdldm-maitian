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
from . import qa as Q
from .compile_timeline import build_command
from .core import Project, ffprobe, read_json, write_json
from .formula import compact_marks
from .qa import CELL

# 来源：沿用 breakdown.py 帧条头部高度 24 像素
FORMULA_BANNER_H = 24


def timeline(p: Project, allow_needs_human: bool | None = None) -> dict:
    bd = read_json(p.a('breakdown.json'))
    plan = read_json(p.a('production_plan.json'))
    qa = read_json(p.a('qa_report.json'))
    allow = (p.delivery_mode == 'preview') if allow_needs_human is None else allow_needs_human
    shots = []
    for s in bd['shots']:
        rec = qa['shots'][s['id']]
        adopted = rec.get('adopted')
        if not adopted:
            raise ValueError(f"{s['id']} 没有可用候选（adopted=None），无法剪辑")
        if not allow and (rec.get('verdict') != 'pass' or rec.get('fallback')):
            raise ValueError(f"{s['id']} verdict={rec.get('verdict')} fallback={bool(rec.get('fallback'))}，终版门禁禁止合入")
        cand = produce.get_candidate(p, plan, s['id'], adopted)
        if not cand:
            raise ValueError(f"{s['id']} 找不到候选 {adopted}")
        rate = (p.cfg.get('edit') or {}).get('playback_rate', 1.0)
        # 变速整镜要用未裁切的 Muse 原片：clip 已按原速裁成目标时长，再加速会少出 rate 倍素材
        use_raw = rate != 1.0 and cand.get('route') not in ('muse_cutout_composite', 'graphics') and cand.get('raw')
        reasons = ((rec.get('scores') or {}).get(adopted, {}) or {}).get('reasons', [])
        shots.append({'id': s['id'], 'start': s['start'], 'end': s['end'],
                      'source': {'kind': 'video', 'path': cand['raw'] if use_raw else cand['clip'],
                                 'in': (cand.get('window') or 0.0) if use_raw else 0.0,
                                 'playback_rate': rate,
                                 'asset_id': f"{s['id']}/{cand['id']}"},
                      'transition_in': {'kind': 'cut'}, 'beat_lock': s.get('beat_lock'),
                      'qa': {'verdict': rec.get('verdict'), 'route': cand['route'],
                             'fallback': bool(rec.get('fallback')), 'reasons': reasons}})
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


def compare_sheet(p: Project, bd: dict, final: Path, qa_report: dict | None = None) -> Path:
    """原片 vs 成片逐镜对照：每镜一行，左三格原片（起中止）、右三格成片同一时刻；preview 放行的 needs_human/回退镜整格标红。"""
    w = CELL // 2
    h = int(w * bd['source']['height'] / bd['source']['width'])
    qa = qa_report if qa_report is not None else (read_json(p.a('qa_report.json'), {}) or {})
    qa_shots = qa.get('shots') or {}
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
        r = qa_shots.get(s['id'], {})
        flagged = bool(r) and (r.get('verdict') != 'pass' or bool(r.get('fallback')))
        if flagged:
            right_x0 = w * 3 + 18
            cv2.rectangle(row, (right_x0, 0), (row.shape[1] - 1, row.shape[0] - 1), (0, 0, 220), 3)
            parts = []
            if r.get('fallback'):
                parts.append('FALLBACK')
            if r.get('verdict') != 'pass':
                sc = (r.get('scores') or {}).get(r.get('adopted'), {}) or {}
                rs = ','.join(sc.get('reasons') or [str(r.get('verdict') or 'needs_human')])
                parts.append(f'NEEDS_HUMAN:{rs}')
            cv2.rectangle(row, (right_x0, 0), (row.shape[1] - 1, 18), (0, 0, 200), -1)
            cv2.putText(row, ' '.join(parts)[:38], (right_x0 + 4, 13), cv2.FONT_HERSHEY_SIMPLEX, 0.4, (255, 255, 255), 1)
            cv2.putText(row, f"{s['id']} {s['start']:.2f}s !", (3, 14), cv2.FONT_HERSHEY_SIMPLEX, 0.45, (0, 0, 220), 2)
        else:
            cv2.putText(row, f"{s['id']} {s['start']:.2f}s", (3, 14), cv2.FONT_HERSHEY_SIMPLEX, 0.45, (0, 140, 0), 1)
        rows.append(row)
    cols = [np.vstack(rows[i:i + 6] + [np.full_like(rows[0], 255)] * (6 - len(rows[i:i + 6]))) for i in range(0, len(rows), 6)]
    gap = np.full((cols[0].shape[0], 12, 3), 255, np.uint8)
    img = np.hstack(sum([[c, gap] for c in cols], [])[:-1])
    marks = compact_marks(qa)
    if marks:
        failed = marks['overall'] == 'FAIL'
        banner = np.full((FORMULA_BANNER_H, img.shape[1], 3), (0, 0, 200) if failed else (0, 120, 0), np.uint8)
        txt = 'FORMULA ' + ' | '.join([marks['cuts'], marks['freeze'], marks['hook']])
        cv2.putText(banner, txt, (6, 16), cv2.FONT_HERSHEY_SIMPLEX, 0.48, (255, 255, 255), 1, cv2.LINE_AA)
        img = np.vstack([banner, img])
    out = p.a('compare_sheet.jpg')
    cv2.imwrite(str(out), img, [cv2.IMWRITE_JPEG_QUALITY, 88])
    return out


def run_stage(p: Project, *, mode: str | None = None) -> str:
    eff_mode = mode or p.delivery_mode
    bd = read_json(p.a('breakdown.json'))
    qa = read_json(p.a('qa_report.json'))
    missing = [s['id'] for s in bd['shots'] if not (qa.get('shots') or {}).get(s['id'], {}).get('adopted')]
    if missing:
        return f"awaiting_human:以下镜头没有可用候选，没法剪：{','.join(missing)}"
    flagged = Q.gate_failures(p, qa)
    if eff_mode == 'final' and flagged:
        p.decide('edit', 'gate_blocked', f'终版门禁拦停 {len(flagged)} 镜未过质检', shots=flagged)
        return f"awaiting_human:终版门禁拦停，以下镜头未过质检（needs_human/fallback），请精修后再合终版：{','.join(flagged)}"
    tl = timeline(p, allow_needs_human=(eff_mode == 'preview'))
    write_json(p.a('edit_decisions.json'), tl)
    out = p.assets / 'render' / 'final.mp4'
    out.parent.mkdir(parents=True, exist_ok=True)
    cmd = build_command(p.a('edit_decisions.json'), out)
    lock = shutil.which('render-lock')
    subprocess.run(([lock] if lock else []) + cmd, check=True)
    dec = subprocess.run(['ffmpeg', '-v', 'error', '-i', str(out), '-f', 'null', '-'], capture_output=True, text=True)
    needs_human_shots = [s['id'] for s in bd['shots'] if (qa.get('shots') or {}).get(s['id'], {}).get('verdict') != 'pass']
    fallback_shots = [s['id'] for s in bd['shots'] if (qa.get('shots') or {}).get(s['id'], {}).get('fallback')]
    cs = compare_sheet(p, bd, out, qa_report=qa)
    write_json(p.a('render_report.json'), {
        'final': str(out),
        'mode': eff_mode,
        'needs_human_allowed': eff_mode == 'preview',
        'needs_human_shots': needs_human_shots,
        'fallback_shots': fallback_shots,
        'flagged_shots': flagged,
        'formula_checks': qa.get('formula_checks'),
        'formula_failed': (qa.get('summary') or {}).get('formula_failed') or [],
        'probe': ffprobe(out),
        'decode_errors': dec.stderr.strip(),
        'compare_sheet': str(cs),
    })
    return 'completed'
