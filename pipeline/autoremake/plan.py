"""环 2 规划：breakdown.json（含整片叙事逻辑与逐拍衔接预测表）+ 项目人物设定 → production_plan.json（逐拍连贯生产单）。

每拍按拆解出的制作方式与衔接预测表选路线（video-remake-breakdown 第 2–3 步）：
- muse_cutout_composite：原片是真人抠像贴白底加贴纸 → Muse 只出纯白底单人，抠像后按原片图层位置合成
- graphics：原片这镜没有人物且是纯贴纸抠像层 → 不调视频模型，只按原片位置摆贴纸
- flow_first_last：需要首尾帧强约束、镜头推拉/遮挡转场、物理道具交互或精准到达下一拍起始态 → Flow 首尾帧控制（omni-1.2-flash）
- flow_i2v：长连续动作或复杂叙事推进（无需强尾帧锁定）→ Flow 单帧图生视频（omni-1.2-flash）
- muse_full：其余常规镜头（如锁脸单拍表现）→ Muse 出整镜
提示词直接吃进「整片叙事与视觉逻辑 + 上一拍收尾 + 本拍起始→过程→结束 + 下一拍预测与无缝衔接 + 跨镜视觉锚点」，
不再孤立生成单镜，也不截断「结束姿态→下一镜」的衔接目标。
"""
from __future__ import annotations

import math
from pathlib import Path

import numpy as np

from . import analyze as A
from . import lockface
from .core import Project, read_json, sha, write_json

# 来源：r3-qa.md §五 表情三项峰值差门槛 0.4；原片峰值低于它就当「不做这个表情」写进提示词
EXPR_ON = 0.4
# 来源：拆解表 face_ratio（MediaPipe 在原片这镜逐帧检到脸的比例）过半才算「这镜该有正脸」，人脸和表情两把尺只量这些镜
NEED_FACE = 0.5
# 来源：量原片人物框取这镜 1/4、1/2、3/4 三个时刻（拆解技能第 1 步「看起止和中间」）
PROBE = (0.25, 0.5, 0.75)
# 来源：SPEC video-remake-breakdown 第 1 步「凡超过 2 秒的长镜头/复杂动作优先精细运镜与衔接控制」
LONG_FLOW_S = 2.0

BACK_WORDS = ('背对', '背面', '背影', '背向', '转身背')
FLF_WORDS = ('首尾帧', '尾帧接', '遮挡', '黑场', '变黑', '逼近镜头', '贴近镜头', '贴镜', '推近', '拉远', '揭示', '打开', '吸入', '消失', '第一视角')
CHAIN_WORDS = ('尾帧', '动作接', '同一画面', '连续', '紧接', '顺接', '无缝')
MOTION_WORDS = ('推', '拉', '移', '跟', '转', '逼近', '放大', '缩小', '打开', '吸')


def clean(text: str, forbidden: list[str]) -> str:
    t = str(text or '').replace('\n', ' ').strip()
    for w in forbidden:
        t = t.replace(w, '')
    return t


def _valid_text(val: str) -> str:
    t = str(val or '').strip()
    return '' if not t or t in ('看不出', '无', '待补充', '待定') else t


def _split_end_pose(raw_end: str) -> tuple[str, str]:
    txt = str(raw_end or '').strip()
    if '→' in txt:
        a, b = txt.split('→', 1)
        return a.strip(), b.strip()
    return txt, ''


def _narrative_context(nar: dict) -> str:
    if not isinstance(nar, dict):
        return ''
    parts = []
    if _valid_text(nar.get('story_summary')):
        parts.append(f"整片在讲什么：{nar['story_summary'].strip()}")
    if _valid_text(nar.get('visual_logic')):
        parts.append(f"全片视觉衔接逻辑：{nar['visual_logic'].strip()}")
    if _valid_text(nar.get('twist_mechanism')):
        parts.append(f"核心反转机制：{nar['twist_mechanism'].strip()}")
    return '；'.join(parts) + '。' if parts else ''


def _choose_route(s: dict, t: dict, has_person: bool, end_pose: str, handoff: str, next_pred: str) -> tuple[str, str]:
    if s.get('method') == 'cutout_composite':
        return ('muse_cutout_composite', '人物抠像白底合成') if has_person else ('graphics', '无人物纯贴纸图层')
    rec = str(t.get('recommended_route') or '').strip()
    reason = _valid_text(t.get('route_reason'))
    cam_motion = str(t.get('camera_motion') or '')
    process = str(t.get('process') or '')
    dur = float(s.get('dur') or 0.0)
    signal_txt = ' '.join((rec, handoff, next_pred, cam_motion, process, end_pose))
    if rec == 'flow_first_last' or '首尾' in rec:
        return 'flow_first_last', reason or '衔接预测表指定首尾帧衔接控制'
    if rec == 'flow_i2v' or rec.lower() == 'flow':
        return 'flow_i2v', reason or '衔接预测表指定 Flow 连续运动生成'
    if any(w in signal_txt for w in FLF_WORDS):
        return 'flow_first_last', reason or '涉及推拉逼近/遮挡转场/道具状态变化，需首尾帧精准对齐下一拍'
    if dur >= LONG_FLOW_S and any(w in cam_motion + process for w in MOTION_WORDS):
        return 'flow_i2v', reason or f'拍长 {dur:.2f}s 且含连续运镜或物理动作，走 Flow 保证连贯'
    return 'muse_full', reason or '常规单拍表现，走 Muse 整镜生成'


def framing(video: Path, shot: dict, W: int, H: int) -> dict:
    """量原片这镜人物在画面里多大、在哪、被哪条边裁掉（写进 Muse 提示词对齐景别）。"""
    boxes = []
    for k in PROBE:
        fr = A.frames(video, shot['start'] + shot['dur'] * k, 0.04, (W, H))
        if not len(fr):
            continue
        reg = A.orig_person_region(fr[0], 1)
        ys, xs = np.where(reg)
        if len(ys):
            boxes.append((xs.min(), ys.min(), xs.max(), ys.max()))
    if not boxes:
        return {}
    x0, y0, x1, y1 = np.median(np.array(boxes), axis=0)
    cx, cy = (x0 + x1) / 2 / W, (y0 + y1) / 2 / H
    cut = [n for n, hit in (('上', y0 <= 2), ('下', y1 >= H - 3), ('左', x0 <= 2), ('右', x1 >= W - 3)) if bool(hit)]
    return {'h': round(float(y1 - y0) / H, 2), 'w': round(float(x1 - x0) / W, 2),
            'pos': ('左' if cx < 0.4 else '右' if cx > 0.6 else '中') + ('上' if cy < 0.4 else '下' if cy > 0.6 else '中'),
            'cut': cut}


BACK_WORDS = ('背对', '背面', '背影', '背向', '转身背')


def framing_text(camera: str, pose: str, f: dict, need_face: bool = True, has_person: bool = True) -> str:
    """景别机位写在提示词最前面：Muse 默认出平视半身，只写「特写·俯拍」它会忽略（第一期 17 镜实测）。

    特写又没有正脸的镜（鞋底怼镜头这类身体局部特写），原片量到的「人物框」其实是那块局部：
    不能写成「人物占画面…整体在画面内」，Muse 会照字面出一个站着的全身人（第一期 s08 鞋底镜出成全身站姿）。
    """
    if not has_person:
        if '特写' in camera:
            lens = '镜头贴得很近的特写镜头'
        elif any(w in camera for w in ('仰', '低角度')):
            lens = '超广角低角度仰拍镜头'
        elif any(w in camera for w in ('俯', '正顶')):
            lens = '超广角俯拍镜头'
        else:
            lens = '广角镜头'
        return f'景别和机位（必须照做）：{camera}；{lens}。画面主体：{pose}，画面里没有人物。'
    part = '特写' in camera and not need_face
    low_close_body = any(w in (camera + pose) for w in ('鞋底', '脚下', '脚掌', '脚部', '鞋和腿', '腿部特写'))
    if part:
        lens = '镜头贴得很近，只拍她身体的这一个局部'
    elif any(w in camera for w in ('仰', '低角度')):
        lens = ('超广角鱼眼镜头贴近地面从脚下往上拍，鞋和腿离镜头近显得很大、头很小，强烈透视变形' if low_close_body
                else '低角度仰拍镜头，人物和背景巨型物体保持自然比例，镜头略低向上看，不要用鱼眼夸张变形，不要把脚或腿贴近镜头放大')
    elif any(w in camera for w in ('正顶', '鱼眼', '头顶正上方')):
        lens = '超广角鱼眼镜头从头顶正上方贴近往下拍，头离镜头近显得很大、身体往下迅速变细变小，强烈透视变形'
    elif '俯' in camera:
        lens = '略微俯拍的柔和镜头，保持人物自然比例与常规透视，不要用鱼眼夸张变形，领口严密不露肤'
    else:
        lens = '广角镜头'
    # 复杂机甲/爆炸实景里人像分割常把整帧误判成人物；全景/中景若量到“人物占满全帧”，宁可不写比例也不能误导成贴脸大脚
    if f and any(w in camera for w in ('全景', '中景')) and f.get('h', 0) >= 0.9 and f.get('w', 0) >= 0.9:
        f = {}
    t = f'景别和机位（必须照做）：{camera}；{lens}。'
    if part:
        t += f"画面主体是这个局部：{pose}"
        if f:
            t += f"，占画面高约{int(f['h'] * 100)}%、宽约{int(f['w'] * 100)}%，在画面{f['pos']}部"
        t += '；她的脸、头和身体其余部分都在画面外，不是全身或半身人像。'
    elif f:
        t += f"人物占画面高约{int(f['h'] * 100)}%、宽约{int(f['w'] * 100)}%，在画面{f['pos']}部"
        t += f"，{'、'.join(f['cut'])}边被画面裁掉。" if f['cut'] else '，人物整体在画面内、四周留白。'
    # 只认「背对/背面/背影/背向」：单字「背」会误中「手背贴脸」（s12 正脸托腮被写成背对镜头，Muse 出成后脑）
    if any(w in pose for w in BACK_WORDS):
        t += '人物背对镜头，看不到脸，镜头里只看到头顶、后脑和后背。'
    return t


def expr_guard(peaks: dict | None) -> str:
    if not peaks:
        return ''
    parts = []
    if peaks['smile'] < EXPR_ON:
        parts.append('全程不笑：嘴角放松不上扬、不露齿')
    if peaks['pucker'] >= EXPR_ON:
        parts.append('要明显嘟嘴')
    if peaks['jaw'] >= EXPR_ON:
        parts.append('嘴要张开')
    return '；'.join(parts)


def _build_shot_prompts(
    *, ft: str, cam_motion: str, bg: str, nar_ctx: str, anchor: str,
    tone: str, keep: str, guard: str, t: dict, end_pose: str, handoff: str,
    next_pred: str, prev_ctx: str, has_person: bool, face_anchor: str, wardrobe: str,
    char_block: str, want_end_kf: bool, scene_line: str = '', state_line: str = '',
    is_landscape: bool = False,
) -> tuple[str, str | None, str]:
    cam_line = f'运镜与推拉：{cam_motion}。' if cam_motion else ''
    bg = bg + '。' + scene_line.rstrip('。') if scene_line else bg
    orient = '横屏' if is_landscape else '竖屏'
    anchor_line = f'跨镜视觉锚点（全程保持一致）：{anchor}。' if anchor else ''
    prev_line = f'承接上一拍：{prev_ctx}。' if prev_ctx else ''
    next_parts = []
    if handoff:
        next_parts.append(f'衔接下一拍目标：{handoff}')
    if next_pred:
        next_parts.append(f'紧接下一步趋势：{next_pred}')
    next_line = ('；'.join(next_parts) + '。') if next_parts else ''

    if has_person:
        anchor_kf = f'画面里必须是同一个人：{face_anchor}。' if face_anchor else '画面里必须是图1和图2中的同一个人。'
        anchor_vid = f'图2只用于锁定同一人物的脸：{face_anchor}，不采用图2的服装和背景。' if face_anchor else '图2只用于锁定同一人物的脸，不采用图2的服装和背景。'
        kf_prompt = (
            f"{ft}{cam_line}{orient}写实人像摄影，视频首帧。图1是定稿人物的脸，图2只用于锁定同一个人的身材比例和服装，"
            f"不采用图2的站姿、背景、地面、阴影或光线，{anchor_kf}"
            f"{char_block}服装版型和露肤程度严格照参考图，不加深领口、不增加露肤。{bg}。{anchor_line}{prev_line}"
            f"姿态：{t.get('start_pose', '')}。表情只看五官动作：{t.get('expression', '')}。{guard + '。' if guard else ''}"
            f"全片基调：{tone}。柔和均匀的影棚光，背景上不留投影，画面清透，发丝和面料细节清楚。")
        end_kf_prompt = (
            f"{ft}{cam_line}{orient}写实人像摄影，同一镜头的尾帧。图1是首帧，图2是定稿人物的脸，"
            f"图3只用于锁定同一个人的身材比例和服装；保持图1的服装、背景、构图、光线和视角连续性，脸必须是图2的同一个人。{anchor_kf}"
            f"{char_block}{bg}。{anchor_line}"
            f"尾帧定格姿态：{end_pose or t.get('process', '')}。{next_line}"
            f"表情只看五官动作：{t.get('expression', '')}。{guard + '。' if guard else ''}"
            f"全片基调：{tone}。画面清透稳定，用于与下一拍无缝衔接。"
        ) if want_end_kf else None
        video_prompt = (
            f"{ft}{cam_line}图1是首帧，从它开始，保持图1的服装、背景、构图和镜头透视。{anchor_vid}"
            f"{char_block}{nar_ctx}{prev_line}{bg}。{anchor_line}"
            f"动作：{t.get('start_pose', '')} → {t.get('process', '')} → {end_pose}。{next_line}{'必须做到：' + keep + '。' if keep else ''}"
            f"表情只看五官动作：{t.get('expression', '')}。{guard + '。' if guard else ''}眼神：{t.get('gaze', '')}。速度：{t.get('speed', '')}。"
            f"{state_line}全片基调：{tone}。动作连贯自然，镜头里只有她一个人。")
    else:
        kf_prompt = (
            f"{ft}{cam_line}{orient}写实摄影，视频首帧。{bg}。{anchor_line}{prev_line}"
            f"画面内容与构图：{t.get('start_pose', '')}。"
            f"全片基调：{tone}。画面里没有人物，主体细节、光影与材质清楚。")
        end_kf_prompt = (
            f"{ft}{cam_line}{orient}写实摄影，同一镜头的尾帧（保持首帧同一物体、材质、光线和镜头运动终点）。{bg}。{anchor_line}"
            f"尾帧定格画面：{end_pose or t.get('process', '')}。{next_line}"
            f"全片基调：{tone}。画面里没有人物，用于与下一拍无缝衔接。"
        ) if want_end_kf else None
        video_prompt = (
            f"{ft}{cam_line}图1是首帧，从它开始，保持图1的场景、物体、构图和镜头透视。{nar_ctx}{prev_line}{bg}。{anchor_line}"
            f"动作：{t.get('start_pose', '')} → {t.get('process', '')} → {end_pose}。{next_line}{'必须做到：' + keep + '。' if keep else ''}"
            f"速度：{t.get('speed', '')}。"
            f"{state_line}全片基调：{tone}。运动连贯自然，画面里没有人物。")
    return kf_prompt, end_kf_prompt, video_prompt


def _scene_lock(street: str, has_person: bool) -> dict:
    """场景底账：Muse 提交单闸门（muse_order.py REQUIRED_SCENE_KEYS）要求每镜继承天气、街景、行人、车辆、道具五项，
    同一场景的每条提示词都原样写这五句，续写和重抽不许偷改。"""
    return {
        'weather': '天气光线同本场景不变，无雨无雪',
        'street': street or '背景同本场景首镜不变',
        'pedestrians': '除她以外没有其他人' if has_person else '画面里没有人物',
        'vehicles': '没有车辆',
        'props': '道具只保留本场景已有的，不新增',
    }


def _scene_line(lock: dict) -> str:
    return ('场景底账（本场景每镜一致）：' + '；'.join(lock[k] for k in ('weather', 'street', 'pedestrians', 'vehicles', 'props')) + '。')


def _shot_state(t: dict, end_pose: str, has_person: bool) -> dict:
    """视频镜起止状态、持物、在场者（muse_order.check_state_prompt），提示词里原样写一遍。"""
    return {
        'start': [_valid_text(t.get('start_pose')) or '保持首帧姿态'],
        'end': [end_pose or _valid_text(t.get('process')) or '动作自然收住'],
        'holding': ['持物与首帧一致，不新增不丢失'],
        'people': '只有她一个人' if has_person else '画面里没有人物',
    }


def _state_line(st: dict) -> str:
    return (f"起始状态：{st['start'][0]}。结束状态：{st['end'][0]}。{st['holding'][0]}。在场：{st['people']}。")


def _segment_route(s: dict, forbidden: list[str]) -> str:
    t = {k: clean(v, forbidden) for k, v in (s.get('table') or {}).items()}
    end_pose, end_arrow = _split_end_pose(t.get('end_pose', ''))
    handoff = _valid_text(t.get('handoff_to_next')) or _valid_text(end_arrow) or _valid_text(s.get('transition_to_next'))
    next_pred = _valid_text(t.get('next_prediction'))
    route, _ = _choose_route(s, t, bool(s.get('has_person')), end_pose, handoff, next_pred)
    return route


def _normalize_segments(raw_shots: list[dict], forbidden: list[str]) -> list[dict]:
    """规则⑤：单段控制在 4 秒左右——超长段拆成约 4 秒一段，同地点连续碎拍（muse_full/flow_i2v）并成约 4 秒一段。"""
    if not raw_shots:
        return []
    split_shots: list[dict] = []
    changed = False
    for s in raw_shots:
        dur = float(s.get('dur') or 0.0)
        route = _segment_route(s, forbidden)
        if route != 'graphics' and dur > lockface.SEG_MAX_S:
            changed = True
            k = max(2, math.ceil(dur / lockface.SEG_TARGET_S))
            st0, en0 = float(s['start']), float(s['end'])
            for i in range(k):
                a = round(st0 + dur * i / k, 3)
                b = round(en0 if i == k - 1 else st0 + dur * (i + 1) / k, 3)
                part = dict(s)
                part['start'] = a
                part['end'] = b
                part['dur'] = round(b - a, 3)
                part['is_hard_cut_start'] = bool(s.get('is_hard_cut_start')) if i == 0 else False
                part['is_hard_cut_end'] = bool(s.get('is_hard_cut_end')) if i == k - 1 else False
                split_shots.append(part)
        else:
            split_shots.append(dict(s))

    merged: list[dict] = []
    for s in split_shots:
        route = _segment_route(s, forbidden)
        if merged:
            prev = merged[-1]
            prev_route = _segment_route(prev, forbidden)
            can_merge = (
                not s.get('is_hard_cut_start')
                and bool(prev.get('has_person')) == bool(s.get('has_person'))
                and route == prev_route
                and route in ('muse_full', 'flow_i2v')
                and (float(prev.get('dur') or 0) + float(s.get('dur') or 0)) <= lockface.SEG_TARGET_S
            )
            if can_merge:
                changed = True
                prev['end'] = s['end']
                prev['dur'] = round(float(prev['end']) - float(prev['start']), 3)
                prev['is_hard_cut_end'] = bool(s.get('is_hard_cut_end'))
                prev['face_ratio'] = max(float(prev.get('face_ratio') or 0), float(s.get('face_ratio') or 0))
                pt = dict(prev.get('table') or {})
                ct = dict(s.get('table') or {})
                procs = [x for x in (pt.get('process'), ct.get('process')) if _valid_text(x)]
                if procs:
                    pt['process'] = '；'.join(dict.fromkeys(procs))
                for key in ('end_pose', 'next_prediction', 'handoff_to_next'):
                    if _valid_text(ct.get(key)):
                        pt[key] = ct[key]
                prev['table'] = pt
                continue
        merged.append(s)

    if changed:
        for i, s in enumerate(merged):
            s['id'] = f's{i + 1:02d}'
    return merged


def build(p: Project) -> dict:
    bd = read_json(p.a('breakdown.json'))
    ch = p.cfg.get('character') or {}
    face_anchor = str(ch.get('face_anchor') or '').strip()
    wardrobe = str(ch.get('wardrobe') or '').strip() or lockface.DEFAULT_WARDROBE
    char_block = lockface.character_block(ch)
    forbidden = list(p.cfg.get('forbidden_words') or []) + ['禁止美颜磨皮']
    tone = clean(bd.get('tone') or '', forbidden)
    nar = bd.get('narrative') if isinstance(bd.get('narrative'), dict) else {}
    nar_ctx = clean(_narrative_context(nar), forbidden)
    global_anchors = clean('、'.join(nar.get('continuity_anchors') or []), forbidden)
    src_w = int((bd.get('source') or {}).get('width') or 0)
    src_h = int((bd.get('source') or {}).get('height') or 0)
    is_landscape = src_w > src_h > 0
    aspect_ratio = '16:9' if is_landscape else str((p.cfg.get('muse') or {}).get('aspect_ratio') or '9:16')
    raw_shots = _normalize_segments(bd.get('shots') or [], forbidden)
    shots = {}
    scenes: dict[str, dict] = {}
    scene_key = ''
    prev_built = None

    for idx, s in enumerate(raw_shots):
        t = {k: clean(v, forbidden) for k, v in (s.get('table') or {}).items()}
        end_pose, end_arrow = _split_end_pose(t.get('end_pose', ''))
        handoff = _valid_text(t.get('handoff_to_next')) or _valid_text(end_arrow) or _valid_text(s.get('transition_to_next'))
        next_pred = _valid_text(t.get('next_prediction'))
        cam_motion = _valid_text(t.get('camera_motion'))
        anchor = _valid_text(t.get('continuity_anchor')) or global_anchors
        beat_role = _valid_text(t.get('beat_role')) or _valid_text(s.get('beat_role'))
        keep = (t.get('keep') or '').removeprefix('复刻要点：').strip()

        has_person = bool(s.get('has_person'))
        route, route_reason = _choose_route(s, t, has_person, end_pose, handoff, next_pred)
        need_face = has_person and (s.get('face_ratio') or 0) >= NEED_FACE
        guard = expr_guard(s.get('expr_peaks')) if need_face else ''
        fr = framing(Path(bd['source']['video']), s, bd['source']['width'], bd['source']['height']) if has_person else {}
        ft = framing_text(t.get('camera', ''), t.get('start_pose', ''), fr, need_face, has_person=has_person)

        if route == 'muse_cutout_composite':
            bg = '纯白无缝背景（#FFFFFF），没有地面、没有阴影，画面里只有她一个人，没有猫、没有贴纸、没有文字和道具，人物和背景之间边缘清楚'
        else:
            bg = f"画面元素：{t.get('elements', '')}"

        # 场景：硬切、纯白抠像底或人物在场变化时换一份底账，连续同场景镜头继承上一份
        if route == 'muse_cutout_composite':
            new_key = 'white_bg'
            street = '纯白无缝背景'
        else:
            same_person_presence = prev_built is not None and bool(prev_built.get('has_person')) == has_person
            can_inherit = bool(scene_key and scene_key != 'white_bg' and not s.get('is_hard_cut_start') and same_person_presence)
            new_key = scene_key if can_inherit else f"scene_{s['id']}"
            street = _valid_text(t.get('elements'))
        if new_key not in scenes:
            scenes[new_key] = _scene_lock(street, has_person)
        scene_key = new_key
        state = _shot_state(t, end_pose, has_person)

        prev_ctx = ''
        chain_prev = 'opening'
        shared_prev_kf_from = None
        kf_from_prev_tail = None
        if prev_built is not None:
            from_prev = _valid_text(s.get('transition_from_prev'))
            prev_end = prev_built.get('end_pose') or ''
            prev_ho = prev_built.get('handoff_to_next') or ''
            prev_parts = [x for x in (
                f"上一拍（{prev_built['id']}）收尾「{prev_end}」" if prev_end else '',
                prev_ho,
                from_prev,
            ) if x]
            prev_ctx = '，'.join(prev_parts)
            same_scene_cont = (
                new_key == prev_built.get('scene')
                and route not in ('muse_cutout_composite', 'graphics')
                and prev_built.get('route') not in ('muse_cutout_composite', 'graphics')
            )
            if same_scene_cont:
                chain_prev = 'shared_boundary'
                kf_from_prev_tail = prev_built['id']
                if prev_built.get('end_kf_prompt'):
                    shared_prev_kf_from = prev_built['id']
            else:
                chain_prev = 'matched_cut'

        want_end_kf = (route == 'flow_first_last')
        kf_prompt, end_kf_prompt, video_prompt = _build_shot_prompts(
            scene_line=_scene_line(scenes[scene_key]), state_line=_state_line(state),
            is_landscape=is_landscape,
            ft=ft, cam_motion=cam_motion, bg=bg, nar_ctx=nar_ctx, anchor=anchor,
            tone=tone, keep=keep, guard=guard, t=t, end_pose=end_pose, handoff=handoff,
            next_pred=next_pred, prev_ctx=prev_ctx, has_person=has_person,
            face_anchor=face_anchor, wardrobe=wardrobe, char_block=char_block, want_end_kf=want_end_kf,
        )
        engine = 'graphics' if route == 'graphics' else ('flow' if route.startswith('flow') else 'muse')
        built = {
            'id': s['id'], 'orig_shot': f"{s['id']} {s['start']:.2f}-{s['end']:.2f}s",
            'start': s['start'], 'end': s['end'], 'dur': s['dur'],
            'route': route, 'engine': engine, 'route_reason': route_reason,
            'beat_role': beat_role, 'camera_motion': cam_motion,
            'end_pose': end_pose, 'next_prediction': next_pred, 'handoff_to_next': handoff,
            'continuity_anchor': anchor, 'chain_prev': chain_prev,
            'shared_prev_kf_from': shared_prev_kf_from,
            'kf_from_prev_tail': kf_from_prev_tail,
            'has_person': has_person, 'need_face': need_face,
            'expr_target': s.get('expr_peaks') if need_face else None, 'framing': fr,
            'layout': s.get('layout'),
            'camera': t.get('camera') or '看不出', 'expression': t.get('expression') or '看不出',
            'action': t.get('process') or '看不出',
            'kf_prompt': kf_prompt if route != 'graphics' else None,
            'end_kf_prompt': end_kf_prompt if route != 'graphics' else None,
            'video_prompt': video_prompt if route != 'graphics' else None,
            'scene': scene_key, 'state': state,
            # 台词后期配（AGENTS.md 生图生视频条），生成镜一律不对口型
            'lip_sync': {'expected': False, 'speaker_visible': False},
        }
        shots[s['id']] = built
        prev_built = built

    plan_doc = {
        'schema': 'autoremake.production_plan.v1', 'tone': tone,
        'narrative': nar,
        'character': {**{k: str(ch.get(k) or '').strip() for k in ('face_ref', 'turnaround', 'face_anchor')},
                      'wardrobe': wardrobe, 'description': char_block},
        'source_video': bd['source']['video'], 'forbidden_words': forbidden[:-1],
        'aspect_ratio': aspect_ratio,
        'output': {'width': bd['source']['width'], 'height': bd['source']['height'], 'fps': bd['source']['fps']},
        'scene_locks': scenes, 'shots': shots,
    }
    probs = lockface.check_plan(plan_doc, ch)
    if probs:
        raise lockface.LockRuleError('; '.join(probs))
    return plan_doc


def run_stage(p: Project) -> str:
    plan = build(p)
    write_json(p.a('production_plan.json'), plan)
    p.decide('plan', 'routes', '按整片叙事与逐拍衔接预测表选路线',
             routes={k: v['route'] for k, v in plan['shots'].items()})
    return 'completed'


def shot_spec_hash(plan: dict, sid: str) -> str:
    """一镜的生产规格指纹：这一镜的生产单 + 全片共用的人物和输出设定。"""
    return sha({'shot': plan['shots'][sid], 'character': plan['character'], 'output': plan['output'],
                'narrative': plan.get('narrative'), 'source_video': plan.get('source_video')})
