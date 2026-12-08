"""锁脸硬规则（#2056）：把人记的锁脸与连贯经验做成一键复刻流水线里的强制自动检查。

① 同地点连续段首帧必须取上一段尾帧（plan 标 kf_from_prev_tail，produce 抽尾帧当首帧，换地点才重新出首帧）
② 人物描述每段一字不改：plan 每条带人物的提示词原样写 character_block()，produce 每次提交前再核，被改写就报错不跑
③ 参考图必须是全身定妆照：preflight 与 produce 跑前用姿态模型量，头和双脚踝都看得见才放行
④ 每段出完复用流水线已有看图质检通道 + 本地五官特征比对眼睛颜色、发型刘海和定妆照，不一致自动重抽；同一段失败 3 次换写法并退到中近景小动作
⑤ 单段控制在 4 秒左右：plan 把同地点连续碎拍并成约 4 秒一段，超长的拆成约 4 秒一段，跑前超长拦截
"""
from __future__ import annotations

import hashlib
import json
import re
import subprocess
from pathlib import Path

import cv2
import numpy as np

from . import analyze as A
from . import breakdown as B

# ⑤ 来源：#2056 交接「单段控制在 4 秒左右」
SEG_TARGET_S = 4.0
# ⑤ 来源：同上「4 秒左右」；单段超过目标 1.5 倍才拆（沿用「左右」的宽度，不另设硬上限）
SEG_MAX_S = SEG_TARGET_S * 1.5
# ④ 来源：#2056 交接「同一段失败 3 次换写法或退到中近景小动作」
LOCK_MAX_FAILS = 3
# 来源：沿用 plan.py 缺省服装描述
DEFAULT_WARDROBE = '严格照三视图参考图服装，不改动款式和露肤程度'

# ③ 全身判定：MediaPipe Pose 33 点（SPEC：鼻 0、左右脚踝 27/28）；「看得见」沿用 analyze.HAND_VIS（同一姿态模型的可见度口径）
POSE_NOSE, POSE_ANKLES = 0, (27, 28)
# 来源：定妆三视图一张图里正侧背 3 个人（notes/*turnaround*/三视图 实物）
TURNAROUND_PEOPLE = 3

# ④ FaceLandmarker 478 点（SPEC：MediaPipe face mesh 拓扑）：虹膜中心 468/473、虹膜圈 469–472/474–477；眉毛上缘；额顶 10
_IRIS = ((468, (469, 470, 471, 472)), (473, (474, 475, 476, 477)))
_BROWS = (70, 63, 105, 66, 107, 336, 296, 334, 293, 300)
_FOREHEAD_TOP = 10  # 来源：SPEC MediaPipe face mesh 额顶点号

# ④ 实测校准阈值（blackcat_1129 实测正片 vs greyeye/blackeye 跨角色对照）：
# 来源：blackcat s01/s04/s09 中景 iris_r=4.4–5.7px 混入眼白不可靠，s02/s10/s12/s17 近景 10.7–14.7px，取 8.0 区分能否量瞳色
IRIS_R_MIN = 8.0
# 来源：blackcat 同人近景 eye_de=6.3–14.0，跨角色 greyeye vs blackeye/blackcat=51.6–57.0，取中段 30.0
EYE_DE_MAX = 30.0
# 来源：blackcat 同人各镜 hair_de=1.4–11.2，沿用同 Lab ΔE 尺度取 30.0 拦截明显变色
HAIR_DE_MAX = 30.0
# 来源：blackcat 同人正脸镜 bangs_diff=0.04–0.26，无刘海/全遮挡达 0.47+，取 0.35
BANGS_DIFF_MAX = 0.35
# 来源：沿用 formula.py TRIPLE_POS=(0.15, 0.5, 0.85) 取起、中、止三帧送看图通道
VISION_SAMPLES = 3
# 来源：沿用 breakdown.py FRAME_H=320 拼图帧高
VISION_FRAME_H = 320

TRAIT_REASON_CN = {
    'eye_color': '眼睛颜色与定妆照不一致',
    'hair_style': '发型发色与定妆照不一致',
    'bangs': '刘海与定妆照不一致',
}
_LOCAL_REASON_MAP = {'眼睛颜色': 'eye_color', '头发颜色': 'hair_style', '刘海': 'bangs'}


def character_block(ch: dict | None) -> str:
    """人物描述的唯一写法：每段提示词都原样嵌这一句，produce 提交前逐字核。"""
    c = ch or {}
    face = str(c.get('face_anchor') or '').strip()
    wardrobe = str(c.get('wardrobe') or '').strip() or DEFAULT_WARDROBE
    if face:
        return f'人物设定（每段一字不改）：脸和发型：{face}；服装：{wardrobe}。'
    return f'人物设定（每段一字不改）：服装：{wardrobe}。'


class LockRuleError(RuntimeError):
    """锁脸硬规则不满足：报错不跑，不当成生成失败去重抽。"""


def check_prompt(prompt: str, block: str, tag: str) -> None:
    if block not in (prompt or ''):
        raise LockRuleError(f'{tag} 提示词里的人物描述被改写或缺失，应原样包含「{block[:40]}…」')


def check_plan(plan: dict, cfg_character: dict | None) -> list[str]:
    """跑前强制比对：
    ① 同地点连续段必须取上一段尾帧（kf_from_prev_tail），换地点才重新出首帧；
    ② 人物描述每段一字不改（与项目人物设定一致且每条带人物的提示词原样包含）；
    ⑤ 单段控制在 4 秒左右（非纯贴纸镜不超过 SEG_MAX_S）。"""
    probs: list[str] = []
    shots = plan.get('shots') or {}
    has_any_person = any(bool(s.get('has_person')) for s in shots.values())
    want = character_block(cfg_character)
    if has_any_person:
        got = (plan.get('character') or {}).get('description')
        if got != want:
            probs.append(f'生产单人物描述和项目人物设定不一致：生产单「{str(got)[:40]}」≠ 设定「{want[:40]}」')
        for sid, s in shots.items():
            if not s.get('has_person'):
                continue
            for k in ('kf_prompt', 'end_kf_prompt', 'video_prompt'):
                if s.get(k) and want not in s[k]:
                    probs.append(f'{sid}.{k} 人物描述被改写或缺失')

    prev_sid = None
    prev_s = None
    for sid, s in shots.items():
        route = s.get('route')
        if route != 'graphics' and float(s.get('dur') or 0) > SEG_MAX_S:
            probs.append(f'{sid} 单段时长 {float(s.get("dur")):.2f}s 超过 {SEG_MAX_S:.1f}s（应控制在 {SEG_TARGET_S:.0f}s 左右）')
        if prev_s is not None and route not in ('muse_cutout_composite', 'graphics') and prev_s.get('route') not in ('muse_cutout_composite', 'graphics'):
            cur_scene = s.get('scene')
            prev_scene = prev_s.get('scene')
            same_scene = bool(cur_scene and cur_scene == prev_scene)
            if same_scene and s.get('chain_prev') == 'shared_boundary' and s.get('kf_from_prev_tail') != prev_sid:
                probs.append(f'{sid} 同地点连续段未绑定取上一段 {prev_sid} 尾帧当首帧（kf_from_prev_tail）')
            if s.get('kf_from_prev_tail'):
                if cur_scene and prev_scene and not same_scene:
                    probs.append(f'{sid} 已换地点（{prev_scene} → {cur_scene}），不能沿用上一段尾帧，必须重新出首帧')
                elif s.get('kf_from_prev_tail') != prev_sid:
                    probs.append(f'{sid} kf_from_prev_tail={s.get("kf_from_prev_tail")} 应指向紧邻上一段 {prev_sid}')
        prev_sid, prev_s = sid, s
    return probs


# ---------- ③ 全身定妆照 ----------

def fullbody(path: Path) -> dict:
    """量一张参考图里有没有一个头到脚都看得见的人。"""
    img = cv2.imread(str(path))
    if img is None:
        return {'ok': False, 'detail': f'读不出图：{path}'}
    rgb = cv2.cvtColor(img, cv2.COLOR_BGR2RGB)
    mp, _ = A._pose()
    from mediapipe.tasks.python import BaseOptions, vision
    pose = vision.PoseLandmarker.create_from_options(vision.PoseLandmarkerOptions(
        base_options=BaseOptions(model_asset_path=str(A.POSE_MODEL)), num_poses=TURNAROUND_PEOPLE))
    try:
        r = pose.detect(mp.Image(image_format=mp.ImageFormat.SRGB, data=np.ascontiguousarray(rgb)))
    finally:
        pose.close()
    best = None
    for lm in r.pose_landmarks or []:
        pts = (POSE_NOSE, *POSE_ANKLES)
        seen = min(float(lm[i].visibility or 0.0) for i in pts)
        inside = all(0.0 <= lm[i].y <= 1.0 for i in pts)
        cand = {'head_vis': round(float(lm[POSE_NOSE].visibility or 0.0), 2),
                'ankle_vis': round(min(float(lm[i].visibility or 0.0) for i in POSE_ANKLES), 2),
                'inside': inside, '_seen': seen}
        if best is None or seen > best['_seen']:
            best = cand
    if best is None:
        return {'ok': False, 'detail': '图里检不到人'}
    seen = best.pop('_seen')
    ok = best['inside'] and seen >= A.HAND_VIS
    return {'ok': ok, **best, 'detail': '头和双脚都在画面里' if ok else '不是全身定妆照：头或双脚踝看不见/出画'}


# ---------- ① 抽尾帧当首帧 ----------

def tail_frame(video: Path, out: Path) -> Path:
    """抽这段最后一帧当下一段首帧，并记下出处：父视频尾帧可过 muse_order 门禁。"""
    out.parent.mkdir(parents=True, exist_ok=True)
    if out.is_file():
        out.unlink()
    r = subprocess.run(
        ['ffmpeg', '-v', 'error', '-y', '-sseof', '-0.1', '-i', str(video), '-frames:v', '1', '-update', '1', str(out)],
        capture_output=True, text=True,
    )
    if r.returncode != 0 or not out.is_file():
        cap = cv2.VideoCapture(str(video))
        last = None
        try:
            while True:
                ok, fr = cap.read()
                if not ok:
                    break
                last = fr
        finally:
            cap.release()
        if last is None:
            raise RuntimeError(f'抽不出尾帧：{video}')
        cv2.imwrite(str(out), last)
    md5 = hashlib.md5(out.read_bytes()).hexdigest()
    out.with_name(out.name + '.muse.json').write_text(json.dumps(
        {'source': 'MuseBridge-tail', 'parent': str(video), 'md5': md5}, ensure_ascii=False, indent=2), encoding='utf-8')
    return out


# ---------- ④ 眼睛颜色、发型、刘海 ----------

def default_thresholds(qa_cfg: dict | None = None) -> dict:
    q = qa_cfg or {}
    return {
        'iris_r_min': float(q.get('iris_r_min', IRIS_R_MIN)),
        'eye_de': float(q.get('eye_de', EYE_DE_MAX)),
        'hair_de': float(q.get('hair_de', HAIR_DE_MAX)),
        'bangs_diff': float(q.get('bangs_diff', BANGS_DIFF_MAX)),
    }


def _landmarks(rgb: np.ndarray):
    mp, lm = A._landmarker()
    r = lm.detect(mp.Image(image_format=mp.ImageFormat.SRGB, data=np.ascontiguousarray(rgb)))
    if not r.face_landmarks:
        return None
    h, w = rgb.shape[:2]
    return np.array([(p.x * w, p.y * h) for p in r.face_landmarks[0]], dtype=np.float32)


def _hair_prob(rgb: np.ndarray) -> np.ndarray:
    mp, seg = A._segmenter()
    r = seg.segment(mp.Image(image_format=mp.ImageFormat.SRGB, data=np.ascontiguousarray(rgb)))
    m = np.squeeze(r.confidence_masks[1].numpy_view())  # SPEC：selfie_multiclass 第 1 类是头发
    h, w = rgb.shape[:2]
    return cv2.resize(m, (w, h)) if m.shape != (h, w) else m


def traits(rgb: np.ndarray) -> dict | None:
    """一帧里的眼睛颜色（虹膜 Lab 中位数）、头发颜色（头发类 Lab 中位数）、刘海覆盖额头的比例。检不到脸返回 None。"""
    pts = _landmarks(rgb)
    if pts is None:
        return None
    lab = cv2.cvtColor(rgb, cv2.COLOR_RGB2LAB).astype(np.float32)
    h, w = rgb.shape[:2]
    yy, xx = np.mgrid[0:h, 0:w]
    iris_px, radii = [], []
    for c, ring in _IRIS:
        cx, cy = pts[c]
        r = float(np.mean(np.linalg.norm(pts[list(ring)] - pts[c], axis=1)))
        radii.append(r)
        d = np.hypot(xx - cx, yy - cy)
        # 虹膜环：去掉中间瞳孔和外圈眼睑阴影，只取虹膜本色（按 iris 圈半径比例）
        sel = (d <= r * 0.8) & (d >= r * 0.3)
        px = lab[sel]
        px = px[px[:, 0] < 230]  # 去掉镜面高光
        if len(px):
            iris_px.append(px)
    hair = _hair_prob(rgb) > 0.5
    brow_y = float(np.min(pts[list(_BROWS), 1]))
    top_y = float(pts[_FOREHEAD_TOP, 1])
    x0, x1 = float(np.min(pts[list(_BROWS), 0])), float(np.max(pts[list(_BROWS), 0]))
    band = np.zeros((h, w), bool)
    y0i, y1i = int(max(0, top_y)), int(min(h, brow_y))
    if y1i > y0i:
        band[y0i:y1i, int(max(0, x0)):int(min(w, x1))] = True
    return {
        'iris_r': round(float(np.mean(radii)), 1),
        'eye_lab': np.median(np.vstack(iris_px), axis=0).round(1).tolist() if iris_px else None,
        'hair_lab': np.median(lab[hair], axis=0).round(1).tolist() if hair.sum() else None,
        'bangs': round(float(hair[band].mean()), 2) if band.any() else None,
    }


def _de(a, b) -> float:
    return float(np.linalg.norm(np.array(a) - np.array(b)))


def compare(ref: dict, got: dict, th: dict) -> dict:
    """逐项比：眼色 ΔE、发色 ΔE、刘海覆盖差。虹膜太小量不准的帧只比头发。"""
    res, bad = {}, []
    if ref.get('eye_lab') and got.get('eye_lab') and got['iris_r'] >= th['iris_r_min']:
        res['eye_de'] = round(_de(ref['eye_lab'], got['eye_lab']), 1)
        if res['eye_de'] > th['eye_de']:
            bad.append('眼睛颜色')
    if ref.get('hair_lab') and got.get('hair_lab'):
        res['hair_de'] = round(_de(ref['hair_lab'], got['hair_lab']), 1)
        if res['hair_de'] > th['hair_de']:
            bad.append('头发颜色')
    if ref.get('bangs') is not None and got.get('bangs') is not None:
        res['bangs_diff'] = round(abs(ref['bangs'] - got['bangs']), 2)
        if res['bangs_diff'] > th['bangs_diff']:
            bad.append('刘海')
    res['bad'] = bad
    return res


def ref_traits(paths: list[str]) -> dict | None:
    """定妆照的基准：按给的顺序取第一张检得到脸的（脸部特写优先，虹膜大量得准）。"""
    for p in paths:
        img = cv2.imread(str(p)) if p else None
        if img is None:
            continue
        t = traits(cv2.cvtColor(img, cv2.COLOR_BGR2RGB))
        if t:
            return {**t, 'from': str(p)}
    return None


def _clip_traits(fr: np.ndarray) -> dict | None:
    if len(fr) == 0:
        return None
    idxs = sorted({min(len(fr) - 1, int(round((len(fr) - 1) * k))) for k in (0.15, 0.5, 0.85)})
    ts = [t for i in idxs if (t := traits(fr[i])) is not None]
    if not ts:
        return None
    eyes = [t['eye_lab'] for t in ts if t.get('eye_lab')]
    hairs = [t['hair_lab'] for t in ts if t.get('hair_lab')]
    bangs = [t['bangs'] for t in ts if t.get('bangs') is not None]
    return {
        'iris_r': round(float(np.median([t['iris_r'] for t in ts])), 1),
        'eye_lab': np.median(np.array(eyes), axis=0).round(1).tolist() if eyes else None,
        'hair_lab': np.median(np.array(hairs), axis=0).round(1).tolist() if hairs else None,
        'bangs': round(float(np.median(bangs)), 2) if bangs else None,
    }


def _parse_json(txt: str) -> dict:
    m = re.search(r'\{.*\}', txt, re.S)
    if not m:
        raise ValueError(f'看图质检没返回 JSON：{txt[:200]}')
    return json.loads(m.group(0))


def _make_compare_sheet(face_ref: Path, fr: np.ndarray, out_sheet: Path) -> Path:
    ref_bgr = cv2.imread(str(face_ref))
    if ref_bgr is None:
        raise RuntimeError(f'读不出定妆照：{face_ref}')
    h = VISION_FRAME_H
    cells = []
    rw = max(1, int(ref_bgr.shape[1] * h / max(1, ref_bgr.shape[0])))
    ref_cell = cv2.resize(ref_bgr, (rw, h))
    cv2.putText(ref_cell, 'REF', (4, 18), cv2.FONT_HERSHEY_SIMPLEX, 0.55, (0, 220, 0), 2)
    cells.append(ref_cell)
    if len(fr):
        idxs = sorted({min(len(fr) - 1, int(round((len(fr) - 1) * k))) for k in (0.15, 0.5, 0.85)})[:VISION_SAMPLES]
        for j, idx in enumerate(idxs):
            rgb = fr[idx]
            cw = max(1, int(rgb.shape[1] * h / max(1, rgb.shape[0])))
            c = cv2.resize(cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR), (cw, h))
            cv2.putText(c, f'CLIP#{j + 1}', (4, 18), cv2.FONT_HERSHEY_SIMPLEX, 0.5, (0, 200, 255), 1)
            cells.append(c)
    out_sheet.parent.mkdir(parents=True, exist_ok=True)
    cv2.imwrite(str(out_sheet), np.hstack(cells), [cv2.IMWRITE_JPEG_QUALITY, 90])
    return out_sheet


def vision_compare(face_ref: Path, fr: np.ndarray, out_sheet: Path, *, vision_fn=None) -> dict:
    """复用流水线已有看图质检通道（muse-chat），比对眼睛颜色、发型发色和刘海。"""
    sheet = _make_compare_sheet(face_ref, fr, out_sheet)
    fn = vision_fn or B.ask_muse
    prompt = (
        '你是短视频锁脸质检员。附图左第1格（REF）是人物定妆照，后面几格（CLIP#1..）是生成镜头抽帧。'
        '只核对三项特征是否和定妆照一致：\n'
        '1. eye_color_match：眼睛/瞳孔颜色是否与定妆照一致（若镜头里人物背对镜头或闭眼看不见瞳色，face_visible 设为 false、eye_color_match 设为 true）；\n'
        '2. hair_style_match：头发颜色与整体发型（长短/直卷/发量轮廓）是否一致；\n'
        '3. bangs_match：刘海形状、分缝与额头遮盖方式是否与定妆照一致（看不见正脸则设为 true）。\n'
        '只输出一个 JSON 对象，不要别的字：'
        '{"face_visible":true,"eye_color_match":true,"hair_style_match":true,"bangs_match":true,"issue":"不一致时一句话说明差在哪"}'
    )
    data = _parse_json(fn(prompt, [sheet]))
    bad_codes = []
    face_vis = data.get('face_visible', True)
    if face_vis and data.get('eye_color_match') is False:
        bad_codes.append('eye_color')
    if data.get('hair_style_match') is False:
        bad_codes.append('hair_style')
    if data.get('bangs_match') is False:
        bad_codes.append('bangs')
    return {
        'sheet': str(sheet),
        'face_visible': bool(face_vis),
        'eye_color_match': data.get('eye_color_match'),
        'hair_style_match': data.get('hair_style_match'),
        'bangs_match': data.get('bangs_match'),
        'issue': str(data.get('issue') or '').strip(),
        'bad_codes': bad_codes,
    }


def check_clip_traits(p, plan: dict, sid: str, cand: dict, face_ref: Path, fr: np.ndarray, qa_cfg: dict | None = None,
                      *, vision_fn=None) -> dict:
    """综合本地五官量化 + 流水线看图通道，核对每段出片后的眼睛颜色、发型和刘海。"""
    q = qa_cfg or {}
    ch = plan.get('character') or {}
    ref_paths = [str(face_ref)] + ([str(ch.get('turnaround'))] if ch.get('turnaround') else [])
    reasons: list[str] = []
    local_res = None
    rt = ref_traits(ref_paths)
    gt = _clip_traits(fr)
    if rt and gt:
        local_res = compare(rt, gt, default_thresholds(q))
        for cn in local_res.get('bad') or []:
            code = _LOCAL_REASON_MAP.get(cn)
            if code and code not in reasons:
                reasons.append(code)

    vis_res = None
    vis_err = None
    if q.get('lockface_vision', True) and face_ref.is_file() and len(fr):
        sheet_out = p.root / 'work' / 'lockface_qa' / f'{sid}_{cand["id"]}.jpg'
        try:
            vis_res = vision_compare(face_ref, fr, sheet_out, vision_fn=vision_fn)
            for code in vis_res.get('bad_codes') or []:
                if code not in reasons:
                    reasons.append(code)
        except Exception as e:
            vis_err = f'{type(e).__name__}: {str(e)[:200]}'

    return {
        'reasons': reasons,
        'local': local_res,
        'vision': vis_res,
        'vision_error': vis_err,
    }


def degrade_shot(shot: dict, cfg_character: dict | None, reasons: list[str] | None = None) -> dict:
    """同一段失败 3 次后换写法并退到中近景小动作，同时严格保留 character_block。"""
    s = dict(shot)
    block = character_block(cfg_character)
    cam = '中近景·平视·固定镜头'
    motion = '固定镜头，轻微呼吸起伏，不推拉摇移'
    small_act = '人物保持中近景面向镜头，只做轻微微笑、轻眨眼或微点头等小幅度动作，不做大幅转身、跑跳或大动作'
    s['camera'] = cam
    s['camera_motion'] = motion
    s['action'] = small_act
    s['lockface_degraded'] = True
    s['lockface_degrade_reasons'] = list(reasons or [])
    lock_note = '严格保持瞳孔颜色、头发颜色与刘海形状和图1/图2定妆照完全一致，不漂移不换造型。'
    if s.get('kf_prompt'):
        s['kf_prompt'] = f'{cam}，写实人像首帧。{block}{small_act}。{lock_note}'
    if s.get('end_kf_prompt'):
        s['end_kf_prompt'] = f'{cam}，同一镜头尾帧，保持图1构图、光线和人物不变。{block}{small_act}。{lock_note}'
    if s.get('video_prompt'):
        s['video_prompt'] = f'{cam}，{motion}。图1是首帧，从它开始。{block}{small_act}。{lock_note}'
    return s
