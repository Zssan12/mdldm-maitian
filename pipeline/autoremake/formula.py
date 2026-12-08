"""黑猫爆点公式方向检查：切点对齐、纯色底贴脸直视 0.5 秒定格、前 2 秒强造型钩子。

这三项是整片方向尺，不改单镜 verdict、不触发重抽：preview 里不合格只写进 qa_report、质检表和逐镜对照图标红。
主观画面判断用流水线已有的 muse-chat 看图；静止时长先用帧差做可复算的硬筛选，避免把「在动的近景」误当定格。
"""
from __future__ import annotations

import json
import re
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import cv2
import numpy as np

from . import analyze as A
from . import breakdown as B
from . import produce
from .core import Project, ffprobe

FORMULA_VER = 'blackcat-formula-v1'
# 用户 2026-12-03 原话「停顿约0.5秒」
FREEZE_MIN_S = 0.5
# 用户 2026-12-03 原话「前2秒强造型钩子」
HOOK_WINDOW_S = 2.0
# 来源：黑猫原片 s02 贴脸直视段按 10fps 实测帧差（p90=6.43），白猫复刻同镜在 8 以下连续 0.6 秒；动作镜中位帧差多数 >12
STATIC_SAMPLE_FPS = 10
STATIC_DIFF_MAX = 8.0
# 来源：实测脚本按 1/4 分辨率计算帧差；未显式缩小尺寸时用 SCAN_STRIDE 降到同量级
SCAN_STRIDE = 4
# 来源：沿用 edit.py SHEET_POS 的起、中、止三个观察位置
TRIPLE_POS = (0.15, 0.5, 0.85)


def _parse_json(txt: str):
    """Muse 偶尔在 JSON 前后带解释；优先取对象，数组也接受。"""
    for pat in (r'\{.*\}', r'\[.*\]'):
        m = re.search(pat, txt, re.S)
        if m:
            try:
                return json.loads(m.group(0))
            except json.JSONDecodeError:
                pass
    raise ValueError(f'视觉判定没返回 JSON：{txt[:200]}')


def _ask_json(prompt: str, images: list[Path], vision_fn=None):
    fn = vision_fn or B.ask_muse
    return _parse_json(fn(prompt, images))


def _sheet_size(bd: dict) -> tuple[int, int]:
    h = B.FRAME_H
    w = max(1, round(h * bd['source']['width'] / bd['source']['height']))
    return w, h


def _scan_size(bd: dict) -> tuple[int, int]:
    return (max(1, round(bd['source']['width'] / SCAN_STRIDE)), max(1, round(bd['source']['height'] / SCAN_STRIDE)))


class FrameSampler:
    """按需解码小尺寸帧；同一个文件只解一遍，边界四格和静止窗都从这里取。"""

    def __init__(self, size: tuple[int, int]):
        self.size = size
        self.cache: dict[str, tuple[np.ndarray, float]] = {}

    def frames(self, video: Path) -> tuple[np.ndarray, float]:
        key = str(video)
        if key not in self.cache:
            meta = ffprobe(video)
            self.cache[key] = (A.frames(video, 0, meta['duration'], self.size, fps=meta['fps']), meta['fps'])
        return self.cache[key]

    def at(self, video: Path, t: float, *, before: bool = False) -> np.ndarray | None:
        fr, fps = self.frames(video)
        if not len(fr):
            return None
        idx = int(round(t * fps)) - (1 if before else 0)
        idx = min(max(0, idx), len(fr) - 1)
        return fr[idx]


def _label(img: np.ndarray, text: str, color=(0, 0, 210)) -> np.ndarray:
    out = img.copy()
    cv2.putText(out, text, (3, 16), cv2.FONT_HERSHEY_SIMPLEX, 0.42, color, 1, cv2.LINE_AA)
    return out


def _write_rows(rows: list[np.ndarray], out: Path) -> Path:
    out.parent.mkdir(parents=True, exist_ok=True)
    img = np.vstack(rows)
    cv2.imwrite(str(out), cv2.cvtColor(img, cv2.COLOR_RGB2BGR), [cv2.IMWRITE_JPEG_QUALITY, 88])
    return out


def _hard_boundaries(bd: dict) -> list[dict]:
    shots = bd.get('shots') or []
    out = []
    for a, b in zip(shots, shots[1:]):
        marked = 'is_hard_cut_end' in a or 'is_hard_cut_start' in b
        if marked and not (a.get('is_hard_cut_end') and b.get('is_hard_cut_start')):
            continue
        out.append({'time': round(float(a['end']), 3), 'prev': a['id'], 'next': b['id']})
    return out


def _adopted_clips(p: Project, plan: dict, report: dict) -> dict[str, Path]:
    clips = {}
    for sid in plan.get('shots') or {}:
        rec = (report.get('shots') or {}).get(sid) or {}
        cand = produce.get_candidate(p, plan, sid, rec.get('adopted'))
        if cand and cand.get('clip') and Path(cand['clip']).is_file():
            clips[sid] = Path(cand['clip'])
    return clips


def _boundary_sheets(p: Project, bd: dict, clips: dict[str, Path]) -> tuple[list[Path], list[dict], list[dict]]:
    """每个硬切一行四格：原片切点前、复刻前镜尾、原片切点后、复刻后镜首。"""
    size = _sheet_size(bd)
    sampler = FrameSampler(size)
    src = Path(bd['source']['video'])
    rows = []
    missing = []
    for bdry in _hard_boundaries(bd):
        prev_clip = clips.get(bdry['prev'])
        next_clip = clips.get(bdry['next'])
        if not prev_clip or not next_clip:
            missing.append({**bdry, 'issue': '缺少采用候选，无法取边界帧'})
            continue
        prev_dur = ffprobe(prev_clip)['duration']
        cells = [
            sampler.at(src, bdry['time'], before=True),
            sampler.at(prev_clip, prev_dur, before=True),
            sampler.at(src, bdry['time']),
            sampler.at(next_clip, 0.0),
        ]
        if any(c is None for c in cells):
            missing.append({**bdry, 'issue': '边界帧解码失败'})
            continue
        labels = [f"{bdry['time']:.2f}s O-end", 'R-end', 'O-start', 'R-start']
        row = np.hstack([_label(c, x) for c, x in zip(cells, labels)])
        head = np.full((24, row.shape[1], 3), 28, np.uint8)
        cv2.putText(head, f"{bdry['time']:.2f}s {bdry['prev']}>{bdry['next']}", (4, 17),
                    cv2.FONT_HERSHEY_SIMPLEX, 0.5, (0, 230, 255), 1)
        rows.append((bdry, np.vstack([head, row])))
    sheets = []
    outdir = p.root / 'work' / 'formula_audit'
    for k in range(0, len(rows), B.PER_SHEET):
        part = rows[k:k + B.PER_SHEET]
        sheets.append((_write_rows([r for _, r in part], outdir / f'cuts_{k // B.PER_SHEET + 1}.jpg'),
                       [b for b, _ in part]))
    return sheets, [b for b, _ in rows], missing


def _vision_batches(prompts: list[tuple[str, list[Path]]], workers: int, vision_fn=None) -> list[dict]:
    def one(x):
        prompt, images = x
        try:
            return {'ok': True, 'data': _ask_json(prompt, images, vision_fn)}
        except Exception as e:
            return {'ok': False, 'error': f'{type(e).__name__}: {str(e)[:300]}'}
    if not prompts:
        return []
    with ThreadPoolExecutor(max_workers=max(1, workers)) as ex:
        return list(ex.map(one, prompts))


def _items(data, *keys) -> list[dict]:
    if isinstance(data, list):
        return [x for x in data if isinstance(x, dict)]
    if isinstance(data, dict):
        for k in keys:
            if isinstance(data.get(k), list):
                return [x for x in data[k] if isinstance(x, dict)]
    return []


def audit_cut_alignment(p: Project, bd: dict, clips: dict[str, Path], vision_fn=None) -> dict:
    sheets, boundaries, missing = _boundary_sheets(p, bd, clips)
    if not boundaries and not missing:
        return {'pass': True, 'status': 'not_applicable', 'total': 0, 'aligned': 0, 'failed': [], 'evidence': []}
    prompts = []
    for sheet, part in sheets:
        rows_txt = '；'.join(f"第{i + 1}行={b['time']:.2f}s {b['prev']}→{b['next']}" for i, b in enumerate(part))
        prompts.append((f"""你是短视频复刻质检员，只判断切点前后动作节拍是否对齐。
这张图每行四格，顺序固定：原片切点前最后一帧、复刻片前一镜尾帧、原片切点后第一帧、复刻片后一镜首帧。行序：{rows_txt}。
逐行比较「前一镜收尾姿态/画面元素」和「后一镜开场姿态/画面元素」是否分别与原片处于同一节拍；忽略人物长相、服装颜色、动物毛色和账号差异，只看动作阶段、构图、遮挡/出现/消失状态。
只输出 JSON：{{"cuts":[{{"time":数字,"prev":"s01","next":"s02","pass":true,"issue":"不对齐时一句话写差在哪"}}]}}，必须覆盖每一行。""", [sheet]))
    workers = int((p.cfg.get('muse') or {}).get('concurrency') or 1)
    results = _vision_batches(prompts, workers, vision_fn)
    got = {}
    errors = []
    for (_, part), res in zip(sheets, results):
        if not res['ok']:
            errors.append({'rows': part, 'error': res['error']})
            continue
        for item in _items(res['data'], 'cuts'):
            key = (str(item.get('prev')), str(item.get('next')))
            got[key] = item
    rows = []
    for b in boundaries:
        item = got.get((b['prev'], b['next']))
        ok = bool(item and item.get('pass') is True)
        rows.append({**b, 'pass': ok, 'issue': (item or {}).get('issue') or ('视觉判定漏了这一行' if not errors else '视觉判定失败')})
    rows += [{**m, 'pass': False} for m in missing]
    failed = [r for r in rows if not r['pass']]
    return {'pass': not failed and not errors, 'status': 'checked', 'total': len(rows), 'aligned': len(rows) - len(failed),
            'failed': failed, 'errors': errors, 'evidence': [str(s) for s, _ in sheets]}


def _static_windows(video: Path, size: tuple[int, int] | None = None) -> list[dict]:
    meta = ffprobe(video)
    fr = A.frames(video, 0, meta['duration'], size, fps=STATIC_SAMPLE_FPS)
    if len(fr) < 2:
        return []
    small = (fr if size is not None else fr[:, ::SCAN_STRIDE, ::SCAN_STRIDE, :]).astype(np.float32)
    diff = np.mean(np.abs(small[1:] - small[:-1]), axis=(1, 2, 3))
    good = diff <= STATIC_DIFF_MAX
    out = []
    start = None
    for i, ok in enumerate(np.append(good, False)):
        if ok and start is None:
            start = i
        elif not ok and start is not None:
            end_i = i - 1
            dur = (end_i + 2 - start) / STATIC_SAMPLE_FPS
            out.append({'start': round(start / STATIC_SAMPLE_FPS, 3),
                        'end': round(min(meta['duration'], (end_i + 2) / STATIC_SAMPLE_FPS), 3),
                        'dur': round(dur, 3),
                        'max_diff': round(float(diff[start:end_i + 1].max()), 2)})
            start = None
    return out


def _freeze_candidates(clips: dict[str, Path], size: tuple[int, int] | None = None) -> tuple[dict[str, dict], list[dict]]:
    longest = {}
    usable = []
    for sid, video in clips.items():
        wins = _static_windows(video, size)
        best = max(wins, key=lambda x: x['dur'], default=None)
        if best:
            longest[sid] = best
            if best['dur'] >= FREEZE_MIN_S:
                usable.append({'shot': sid, 'video': video, **best})
    return longest, sorted(usable, key=lambda x: -x['dur'])


def _freeze_sheets(p: Project, bd: dict, cands: list[dict]) -> list[tuple[Path, list[dict]]]:
    size = _sheet_size(bd)
    sampler = FrameSampler(size)
    rows = []
    for c in cands:
        cells = []
        for k in TRIPLE_POS:
            fr = sampler.at(c['video'], c['start'] + c['dur'] * k)
            cells.append(_label(fr, f"{c['shot']} {c['start'] + c['dur'] * k:.2f}s") if fr is not None
                         else np.full((size[1], size[0], 3), 255, np.uint8))
        row = np.hstack(cells)
        head = np.full((24, row.shape[1], 3), 28, np.uint8)
        cv2.putText(head, f"{c['shot']} still {c['dur']:.2f}s", (4, 17), cv2.FONT_HERSHEY_SIMPLEX, 0.5, (0, 230, 255), 1)
        rows.append((c, np.vstack([head, row])))
    outdir = p.root / 'work' / 'formula_audit'
    sheets = []
    for k in range(0, len(rows), B.PER_SHEET):
        part = rows[k:k + B.PER_SHEET]
        sheets.append((_write_rows([r for _, r in part], outdir / f'freeze_{k // B.PER_SHEET + 1}.jpg'),
                       [c for c, _ in part]))
    return sheets


def audit_highlight_freeze(p: Project, bd: dict, clips: dict[str, Path], vision_fn=None) -> dict:
    longest, cands = _freeze_candidates(clips, _scan_size(bd))
    if not cands:
        return {'pass': False, 'status': 'checked', 'shot': None, 'issue': f'没有连续 {FREEZE_MIN_S:.1f} 秒低动作窗口',
                'longest': longest, 'evidence': []}
    sheets = _freeze_sheets(p, bd, cands)
    prompts = []
    for sheet, part in sheets:
        rows_txt = '；'.join(f"第{i + 1}行={c['shot']}（低动作 {c['dur']:.2f}s）" for i, c in enumerate(part))
        prompts.append((f"""你是短视频爆点质检员。图中每行三格是同一个低动作窗口的起、中、止帧。行序：{rows_txt}。
逐行判断四个条件：①背景是不是纯色或接近纯色的极简底（允许宠物/人物道具压在前面）；②人物脸是否贴近镜头、占比明显大；③眼睛是否直视镜头；④画面里有没有可见文字、字幕、贴纸字。字段含义：pure_bg=底色纯净，close_face=贴脸，direct_gaze=直视，no_text=没有文字（有文字必须为 false）。
只输出 JSON：{{"shots":[{{"shot":"s01","pure_bg":true,"close_face":true,"direct_gaze":true,"no_text":true,"issue":"不满足时一句话"}}]}}，必须覆盖每一行。""", [sheet]))
    workers = int((p.cfg.get('muse') or {}).get('concurrency') or 1)
    results = _vision_batches(prompts, workers, vision_fn)
    got = {}
    errors = []
    for (_, part), res in zip(sheets, results):
        if not res['ok']:
            errors.append({'rows': [{k: c[k] for k in ('shot', 'start', 'end', 'dur', 'max_diff')} for c in part], 'error': res['error']})
            continue
        for item in _items(res['data'], 'shots'):
            got[str(item.get('shot'))] = item
    judged = []
    for c in cands:
        item = got.get(c['shot'])
        ok = bool(item and item.get('pure_bg') is True and item.get('close_face') is True
                  and item.get('direct_gaze') is True and item.get('no_text') is True)
        judged.append({**{k: c[k] for k in ('shot', 'start', 'end', 'dur', 'max_diff')}, 'pass': ok,
                       'vision': item or {}, 'issue': (item or {}).get('issue') or ('视觉判定漏了这一行' if not errors else '视觉判定失败')})
    good = next((x for x in judged if x['pass']), None)
    return {'pass': good is not None and not errors, 'status': 'checked', 'shot': (good or {}).get('shot'),
            'window': good, 'candidates': judged, 'longest': longest, 'errors': errors,
            'issue': '' if good else '低动作窗口里没有同时满足纯色底、贴脸直视、无字的镜头',
            'evidence': [str(s) for s, _ in sheets]}


def audit_hook(p: Project, bd: dict, clips: dict[str, Path], vision_fn=None) -> dict:
    first = (bd.get('shots') or [{}])[0]
    sid = first.get('id')
    video = clips.get(sid)
    if not video:
        return {'pass': False, 'status': 'checked', 'shot': sid, 'issue': '第一镜没有采用候选，无法检查前 2 秒', 'evidence': []}
    size = _sheet_size(bd)
    sampler = FrameSampler(size)
    span = min(HOOK_WINDOW_S, ffprobe(video)['duration'])
    cells = []
    for k in TRIPLE_POS:
        t = span * k
        fr = sampler.at(video, t)
        cells.append(_label(fr, f'{t:.2f}s') if fr is not None else np.full((size[1], size[0], 3), 255, np.uint8))
    row = np.hstack(cells)
    head = np.full((24, row.shape[1], 3), 28, np.uint8)
    cv2.putText(head, f'first {span:.2f}s hook', (4, 17), cv2.FONT_HERSHEY_SIMPLEX, 0.5, (0, 230, 255), 1)
    sheet = _write_rows([np.vstack([head, row])], p.root / 'work' / 'formula_audit' / 'hook_first2s.jpg')
    prompt = f"""你是短视频爆点质检员。图中三格是复刻成片前 {span:.2f} 秒的起、中、止画面。
只判断一件事：前 {HOOK_WINDOW_S:.0f} 秒有没有强造型钩子——例如高反差动物拟人/猫耳或特殊服装、贴脸或非常规俯拍构图、第一眼就能认出系列人设；普通站姿、日常画面、慢热铺垫都算不通过。
只输出 JSON：{{"pass":true,"reason":"一句话依据"}}。"""
    try:
        data = _ask_json(prompt, [sheet], vision_fn)
        ok = bool(isinstance(data, dict) and data.get('pass') is True)
        return {'pass': ok, 'status': 'checked', 'shot': sid, 'reason': str((data or {}).get('reason') or ''),
                'raw': data, 'evidence': [str(sheet)]}
    except Exception as e:
        return {'pass': False, 'status': 'checked', 'shot': sid, 'issue': f'视觉判定失败：{type(e).__name__}: {str(e)[:300]}',
                'evidence': [str(sheet)]}


def audit_formula(p: Project, bd: dict, plan: dict, report: dict, vision_fn=None) -> dict:
    """对当前采用候选做整片爆点公式检查；任何一项失败都不改单镜结论，只供 preview 标红。"""
    clips = _adopted_clips(p, plan, report)
    checks = {}
    for name, fn in (('cut_alignment', audit_cut_alignment), ('highlight_freeze', audit_highlight_freeze), ('hook_first_2s', audit_hook)):
        try:
            checks[name] = fn(p, bd, clips, vision_fn)
        except Exception as e:
            checks[name] = {'pass': False, 'status': 'error', 'issue': f'{type(e).__name__}: {str(e)[:300]}'}
    return {'schema': 'autoremake.formula_checks.v1', 'ver': FORMULA_VER, 'checks': checks,
            'overall_pass': all(c.get('pass') for c in checks.values())}


def summary_lines(report: dict) -> list[tuple[str, bool | None]]:
    """质检表顶部三行摘要；bool 用来决定红绿，None 是说明行。"""
    fc = (report or {}).get('formula_checks') or {}
    checks = fc.get('checks') or {}
    if not checks:
        return []
    cut = checks.get('cut_alignment') or {}
    freeze = checks.get('highlight_freeze') or {}
    hook = checks.get('hook_first_2s') or {}
    cut_tail = f"{cut.get('aligned', 0)}/{cut.get('total', 0)}"
    if cut.get('failed'):
        first_fail = cut['failed'][0]
        cut_tail += '，首例 ' + f"{first_fail.get('time')}s {first_fail.get('prev')}→{first_fail.get('next')}"
    freeze_tail = f"{freeze.get('shot')} {((freeze.get('window') or {}).get('dur'))}s" if freeze.get('shot') else (freeze.get('issue') or '未找到')
    hook_tail = hook.get('reason') or hook.get('issue') or ''
    return [
        ('爆点公式·切点对齐：' + ('通过' if cut.get('pass') else '不通过') + f'（{cut_tail}）', bool(cut.get('pass'))),
        ('爆点公式·纯色底贴脸直视定格：' + ('通过' if freeze.get('pass') else '不通过') + f'（{freeze_tail}）', bool(freeze.get('pass'))),
        ('爆点公式·前2秒强造型钩子：' + ('通过' if hook.get('pass') else '不通过') + (f'（{hook_tail}）' if hook_tail else ''), bool(hook.get('pass'))),
    ]


def compact_marks(report: dict) -> dict[str, str]:
    """逐镜对照图顶部 ASCII 标记（OpenCV 写不了中文）。"""
    checks = (((report or {}).get('formula_checks') or {}).get('checks') or {})
    if not checks:
        return {}
    cut = checks.get('cut_alignment') or {}
    freeze = checks.get('highlight_freeze') or {}
    hook = checks.get('hook_first_2s') or {}
    return {
        'cuts': f"cuts {'OK' if cut.get('pass') else 'BAD'} {cut.get('aligned', 0)}/{cut.get('total', 0)}",
        'freeze': f"freeze {'OK ' + str(freeze.get('shot')) if freeze.get('pass') else 'BAD'}",
        'hook': f"hook {'OK' if hook.get('pass') else 'BAD'}",
        'overall': 'PASS' if all((c or {}).get('pass') for c in checks.values()) and checks else 'FAIL',
    }
