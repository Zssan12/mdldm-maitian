"""环 1 拆解：原片 → breakdown.json（整片叙事逻辑、细粒度拍点、制作方式、逐拍动作与衔接预测表、表情系数、拍点）+ breakdown.md。

做法照拆解技能 video-remake-breakdown 第 0–2 步（无论人工还是 z家 一键复刻强制执行）：
1. 先按 ffmpeg 场景分找硬切点，并对长镜头与转场前后抽加密连续帧条；
2. 先让 Muse 理清整个视频在讲什么（整片叙事/视觉逻辑/核心反转机制），并把长镜头按动作、运镜与转场节拍拆碎；
3. 再为每个细粒度拍点抽连续帧条，结合 MediaPipe 表情量化与 rea-video 制作方式，填写「逐拍详细拆解+衔接预测表」。
"""
from __future__ import annotations

import json
import math
import re
import sys
from pathlib import Path

import cv2
import numpy as np

from . import analyze as A
from .core import MUSE_DIR, REA, Project, copy, ffprobe, read_json, run, write_json

# 来源：一次交 Muse 的图片数沿用 z家 拆解每张拼图 4 镜（src/breakdown.mjs PER_SHEET）× 2 张，免得单次请求过大
REVIEW_BATCH = 8
REVIEW_SOURCES = ('cutout_composite', 'ai_image', 'photo', 'graphic', 'screenshot', 'unknown')

# 来源：拆解技能第 1 步、maitian-hub/src/breakdown.mjs SCENE/CUT_MERGE（11-29 黑猫原片实测 0.08 切出 17 镜和人工对得上）
SCENE, CUT_MERGE = 0.08, 0.2
# 来源：拆解技能第 1 步帧条密度：<1 秒 4 帧，1–3 秒 6fps，>3 秒 4fps，单拍帧条最多 12 帧（同 breakdown.mjs）
STRIP_SHORT, FPS_MID, FPS_LONG, STRIP_MAX = 4, 6, 4, 12
# 来源：breakdown.mjs FRAME_H/PER_SHEET（11-29 黑猫实测帧高 320 时 Muse 读得出表情和手势，一张拼图 4 条）
FRAME_H, PER_SHEET = 320, 4
# 来源：breakdown.mjs ASK_TIMEOUT_MS=600000（Muse 回答等 10 分钟量级）
ASK_TIMEOUT_S = 600
# 来源：composite_shot.py 实测原片最小一只猫贴纸约占画面 0.3%，小于 0.2% 的是碎块
MIN_BLOB = 0.002
# 来源：SPEC video-remake-breakdown 第 1 步「凡超过 2 秒的长镜头必须加密抽帧并按动作/转场节拍拆碎」
LONG_SHOT_S = 2.0
# 来源：SPEC video-remake-breakdown 第 1 步「单拍通常 0.5–2.0s」，超 2.5s 未拆细的段强制兜底拆分
MAX_BEAT_S = 2.5
# 来源：沿用 CUT_MERGE=0.2s 并保证 24fps 下至少 6 帧，防止碎片拍过短
MIN_BEAT_S = 0.25
# 来源：SPEC video-remake-breakdown 第 1 步「硬切点前后 ±0.3s 抽转场边界帧」
TRANSITION_PAD_S = 0.3
# 来源：沿用 STRIP_MAX=12 缩窄为每行最多 8 帧，避免长镜头加密帧条单行过宽导致缩略看不清细节
OVERVIEW_ROW_FRAMES = 8
# 来源：remake-10 实测（6.0s 长镜含 4 个动作与推镜节拍，约 1.5s/拍），用于兜底拆长镜
BEAT_TARGET_S = 1.5

VALID_ROUTES = ('flow_first_last', 'flow_i2v', 'muse_full', 'muse_cutout_composite', 'graphics')

COLS = [
    'beat_role', 'camera', 'camera_motion', 'start_pose', 'process', 'end_pose',
    'next_prediction', 'handoff_to_next', 'continuity_anchor', 'recommended_route', 'route_reason',
    'expression', 'gaze', 'speed', 'elements', 'sound', 'why', 'keep',
]
COL_ZH = {
    'beat_role': '本拍作用',
    'camera': '景别·机位·镜头',
    'camera_motion': '镜头推拉·运镜',
    'start_pose': '起始姿态',
    'process': '动作过程',
    'end_pose': '结束姿态→下一镜',
    'next_prediction': '下一步预测',
    'handoff_to_next': '与下一镜无缝衔接',
    'continuity_anchor': '跨镜视觉锚点',
    'recommended_route': '推荐路由',
    'route_reason': '路由依据',
    'expression': '表情变化(强度1-5)',
    'gaze': '眼神',
    'speed': '速度·力度',
    'elements': '画面元素',
    'sound': '声音',
    'why': '为什么有效',
    'keep': '复刻要点',
}


def cuts_of(video: Path, duration: float) -> list[float]:
    out = run(['ffmpeg', '-i', video, '-vf', "select='gte(scene,0)',metadata=print:key=lavfi.scene_score",
               '-an', '-f', 'null', '-']).stderr
    ts = [float(x) for x in re.findall(r'pts_time:([\d.]+)', out)]
    sc = [float(x) for x in re.findall(r'scene_score=([\d.]+)', out)]
    cuts, cl = [], []
    for t, s in zip(ts, sc):
        if s < SCENE:
            continue
        if cl and t - cl[-1][0] > CUT_MERGE:
            cuts.append(max(cl, key=lambda x: x[1])[0])
            cl = []
        cl.append((t, s))
    if cl:
        cuts.append(max(cl, key=lambda x: x[1])[0])
    return [round(c, 3) for c in cuts if 0 < c < duration]


def strip_frames(d: float) -> int:
    if d < 1:
        return STRIP_SHORT
    return min(STRIP_MAX, max(STRIP_SHORT, round(d * (FPS_MID if d <= 3 else FPS_LONG))))


def dense_frame_count(d: float) -> int:
    """长镜头加密抽帧（不做 12 帧封顶），让转场与多阶段动作每一拍都看得清。"""
    if d < 1:
        return STRIP_SHORT
    return max(STRIP_SHORT, round(d * (FPS_MID if d <= 3 else FPS_LONG)))


def make_strip(video: Path, s: dict, meta: dict, out: Path) -> Path:
    n = strip_frames(s['dur'])
    w = int(meta['width'] * FRAME_H / meta['height'])
    cells = []
    for i in range(n):
        t = s['start'] + (i + 0.5) * s['dur'] / n
        fr = A.frames(video, t, 1 / meta['fps'], (w, FRAME_H), fps=meta['fps'])[:1]
        img = cv2.cvtColor(fr[0], cv2.COLOR_RGB2BGR) if len(fr) else np.full((FRAME_H, w, 3), 255, np.uint8)
        cv2.putText(img, f'{t:.2f}', (4, 18), cv2.FONT_HERSHEY_SIMPLEX, 0.5, (0, 0, 200), 1)
        cells.append(img)
    strip = np.hstack(cells)
    head = np.full((24, strip.shape[1], 3), 30, np.uint8)
    cv2.putText(head, f"{s['id']} {s['start']:.2f}-{s['end']:.2f}s", (4, 17), cv2.FONT_HERSHEY_SIMPLEX, 0.5, (0, 230, 255), 1)
    img = np.vstack([head, strip])
    out.parent.mkdir(parents=True, exist_ok=True)
    cv2.imwrite(str(out), img, [cv2.IMWRITE_JPEG_QUALITY, 90])
    return out


def make_overview_strip(video: Path, coarse: dict, meta: dict, cuts: list[float], out: Path) -> Path:
    """为硬切粗段生成加密多行连续帧条（保留转场前后 ±0.3s 密集采样），供先理清整片逻辑与拆碎拍点。"""
    n = dense_frame_count(coarse['dur'])
    w = int(meta['width'] * FRAME_H / meta['height'])
    cells = []
    for i in range(n):
        t = coarse['start'] + (i + 0.5) * coarse['dur'] / n
        fr = A.frames(video, t, 1 / meta['fps'], (w, FRAME_H), fps=meta['fps'])[:1]
        img = cv2.cvtColor(fr[0], cv2.COLOR_RGB2BGR) if len(fr) else np.full((FRAME_H, w, 3), 255, np.uint8)
        near_cut = any(abs(t - c) <= TRANSITION_PAD_S for c in cuts)
        color = (0, 220, 255) if near_cut else (0, 0, 200)
        label = f'{t:.2f}*' if near_cut else f'{t:.2f}'
        cv2.putText(img, label, (4, 18), cv2.FONT_HERSHEY_SIMPLEX, 0.5, color, 1)
        cells.append(img)
    cols = min(OVERVIEW_ROW_FRAMES, max(1, len(cells)))
    rows = []
    blank = np.full((FRAME_H, w, 3), 24, np.uint8)
    for k in range(0, len(cells), cols):
        part = cells[k:k + cols]
        if len(part) < cols:
            part = part + [blank] * (cols - len(part))
        rows.append(np.hstack(part))
    body = np.vstack(rows)
    head = np.full((24, body.shape[1], 3), 30, np.uint8)
    cv2.putText(head, f"{coarse['id']} {coarse['start']:.2f}-{coarse['end']:.2f}s ({n}f)", (4, 17),
                cv2.FONT_HERSHEY_SIMPLEX, 0.5, (0, 230, 255), 1)
    img = np.vstack([head, body])
    out.parent.mkdir(parents=True, exist_ok=True)
    cv2.imwrite(str(out), img, [cv2.IMWRITE_JPEG_QUALITY, 90])
    return out


def sheets_of(strips: list[Path], out_dir: Path) -> list[Path]:
    res = []
    for k in range(0, len(strips), PER_SHEET):
        imgs = [cv2.imread(str(p)) for p in strips[k:k + PER_SHEET]]
        wmax = max(i.shape[1] for i in imgs)
        rows = [np.hstack([i, np.full((i.shape[0], wmax - i.shape[1], 3), 20, np.uint8)]) for i in imgs]
        p = out_dir / f'sheet_{k // PER_SHEET + 1}.jpg'
        cv2.imwrite(str(p), np.vstack(rows), [cv2.IMWRITE_JPEG_QUALITY, 88])
        res.append(p)
    return res


LAYOUT_VER = 2  # 版本号：v2 人物按含皮肤最多的块选（v1 取最大块，会把大黑猫当人物）


def layout_of(video: Path, s: dict, meta: dict) -> dict:
    """原片逐帧图层：人物框（含皮肤最多的前景块）+ 其余前景块（贴纸）的框。只给抠像拼贴镜用。"""
    fr = A.frames(video, s['start'], s['dur'], (meta['width'], meta['height']), fps=meta['fps'])
    res = []
    area = meta['width'] * meta['height']
    for rgb in fr:
        pm, others = A.components(rgb)
        ys, xs = np.where(pm)
        person = [int(xs.min()), int(ys.min()), int(xs.max() - xs.min() + 1), int(ys.max() - ys.min() + 1)] if len(ys) else None
        stickers = [c[:4] for c in sorted(others, key=lambda b: -b[4]) if c[4] > MIN_BLOB * area]  # 前 4 项 x,y,w,h，第 5 项面积
        res.append({'person': person, 'stickers': stickers})
    return {'ver': LAYOUT_VER, 'frames': res}


def rea_methods(p: Project, video: Path) -> tuple[list[dict], dict, list[float]]:
    out = p.root / 'work' / 'rea'
    if not (out / 'breakdown.json').is_file():
        run([REA, 'decompose', video, '-o', out, '--no-vlm', '--no-asr', '--no-stems', '--no-moments', '--no-ocr', '--lang', 'zh'])
    rb = read_json(out / 'breakdown.json')
    ans_src = (p.cfg.get('breakdown') or {}).get('rea_review_answers')
    if ans_src and Path(ans_src).is_file():
        ans = read_json(Path(ans_src))
        copy(Path(ans_src), out / 'review_answers.json')
    else:
        # 没有人工复核的答案就让 Muse 看图答（z家 一键复刻要自动跑到待发，不能停在这里等人）
        if not (out / 'review_tasks.json').is_file():
            run([REA, 'review', out])
        # rea-video review 会先写一份空答案模板（by 为空、image_source 没填），有人或 Muse 答过的才算数
        prev = read_json(out / 'review_answers.json', {}) or {}
        if not any(a.get('image_source') not in (None, '', 'unknown') for a in prev.get('shots', [])):
            write_json(out / 'review_answers.json', auto_review(out))
            p.decide('breakdown', 'auto_review', '没有人工复核答案，Muse 看每镜关键帧判制作方式', answers=str(out / 'review_answers.json'))
        ans = read_json(out / 'review_answers.json')
    by_id = {a['id']: a for a in ans.get('shots', [])}
    shots = [{'start': s['start'], 'end': s['end'], 'image_source': by_id.get(s['id'], {}).get('image_source', ''),
              'description': by_id.get(s['id'], {}).get('description', ''), 'rea_id': s['id']} for s in rb['shots']]
    beats = (rb.get('audio') or {}).get('music', {}).get('beats') or []
    return shots, {}, beats


def auto_review(out: Path) -> dict:
    """rea-video 的制作方式复核交给 Muse 看图答：每镜只要 image_source 和 description（环 2 选路线只用这两项）。"""
    tasks = read_json(out / 'review_tasks.json')
    shots = tasks['shots']
    answers = []
    for i in range(0, len(shots), REVIEW_BATCH):
        batch = shots[i:i + REVIEW_BATCH]
        imgs = [out / s['images']['sheet'] for s in batch]
        lines = '\n'.join(f"图{k + 1} = {s['id']}（{s['start']:.2f}–{s['end']:.2f}s，工具初判 {s['tool']['label_zh']}）" for k, s in enumerate(batch))
        prompt = (f"下面每张图是一条短视频里一个镜头的关键帧拼图。逐镜判断底层画面是怎么做出来的。\n{lines}\n"
                  f"image_source 只能选一个：cutout_composite（人物抠像贴在纯色底上、再叠贴纸或其他图层的拼贴，人物和贴纸各自缩放移动）、"
                  f"ai_image（AI 生成画面）、photo（实拍一整个镜头，人和背景在同一个空间里）、graphic（文字图形动效）、screenshot（屏幕截图录屏）、unknown（看不出）。\n"
                  f"description 一句话写主体、动作、场景、机位。只输出 JSON 数组，不要别的字："
                  f'[{{"id":"shot_001","image_source":"...","description":"..."}}]')
        txt = ask_muse(prompt, imgs)
        m = re.search(r'\[.*\]', txt, re.S)
        if not m:
            raise RuntimeError(f'Muse 复核没回 JSON：{txt[:200]}')
        got = {a['id']: a for a in json.loads(m.group(0)) if isinstance(a, dict) and a.get('id')}
        for s in batch:
            a = got.get(s['id'], {})
            src = a.get('image_source') if a.get('image_source') in REVIEW_SOURCES else 'unknown'
            answers.append({'id': s['id'], 'time': f"{s['start']:.2f}-{s['end']:.2f}", 'image_source': src,
                            'description': str(a.get('description') or '')})
    return {'by': 'muse-chat（自动）', 'shots': answers}


def ask_muse(text: str, images: list[Path]) -> str:
    import base64
    sys.path.insert(0, MUSE_DIR)
    import muse_local_client as mlc
    content = [{'type': 'text', 'text': text}] + [
        {'type': 'image_url', 'image_url': {'url': 'data:image/jpeg;base64,' + base64.b64encode(p.read_bytes()).decode()}}
        for p in images]
    c = mlc.LocalMuseClient()
    try:
        r = c.request_json('POST', '/v1/chat/completions', timeout=ASK_TIMEOUT_S,
                           json={'model': 'muse-chat', 'messages': [{'role': 'user', 'content': content}],
                                 'session_key': 'autoremake-breakdown', 'new_thread': True})
    finally:
        c.close()
    return ((r.get('choices') or [{}])[0].get('message') or {}).get('content') or ''


def parse_json_obj(txt: str) -> dict:
    m = re.search(r'\{.*\}', txt, re.S)
    if not m:
        raise ValueError('Muse 没返回 JSON')
    return json.loads(m.group(0))


def parse_table(txt: str) -> dict:
    return parse_json_obj(txt)


def _ask_json(prompt: str, images: list[Path], raw_path: Path) -> dict:
    raw = ask_muse(prompt, images)
    raw_path.parent.mkdir(parents=True, exist_ok=True)
    raw_path.write_text(raw, encoding='utf-8')
    try:
        return parse_json_obj(raw)
    except Exception:
        raw = ask_muse(prompt + '\n上次你没按有效 JSON 输出，这次只输出一个合法 JSON 对象，不要任何额外解释。', images)
        raw_path.write_text(raw, encoding='utf-8')
        return parse_json_obj(raw)


def narrative_and_beats_prompt(coarse: list[dict], meta: dict, src: dict, beats: list[float], tone_hint: str) -> str:
    segs = '\n'.join(
        f"{c['id']} {c['start']:.2f}–{c['end']:.2f}s（时长 {c['dur']:.2f}s，第 {i // PER_SHEET + 1} 张总览图第 {i % PER_SHEET + 1} 块，带 * 标为硬切点前后帧）"
        for i, c in enumerate(coarse)
    )
    beat_txt = ', '.join(f'{b:.2f}s' for b in beats) if beats else '无明显音乐节拍'
    title = src.get('title') or ''
    why = src.get('why') or ''
    return f"""你是短视频复刻导演。在拆镜头和写提示词之前，必须先看完整条视频的加密连续帧条，理清「整个视频在讲什么」，再把长镜头和转场前后拆碎成连贯的逐拍节拍。
视频总长 {meta['duration']:.2f}s，标题「{title}」，来源说明「{why}」。
ffmpeg 检测到的硬切分段如下（标 * 时间戳为硬切转场前后 ±{TRANSITION_PAD_S}s 帧）：
{segs}
音乐重拍参考：{beat_txt}
{('参考基调：' + tone_hint) if tone_hint else ''}

第一步：先理清整个视频在讲什么（整片叙事与视觉逻辑总述）：
- 人物/主体是谁、做了什么、核心反转或视觉巧思是什么、前后道具/场景怎么形成闭环；
- 镜头和转场之间靠什么机制无缝衔接（例如「近景推进物体遮挡全黑转场→反视角内部揭示」）。

第二步：按「动作阶段、道具状态变化、镜头推拉/运镜变化、转场准备/遮挡/揭示」拆碎长镜头：
- 所有硬切边界必须保留，不许跨硬切点合并；
- 任何超过 {LONG_SHOT_S:.1f}s 的硬切段，只要内部有明显动作阶段转换（如连续吸走多件道具、抬手/举物逼近、推拉变焦、孔洞扩大→裂开照亮），必须拆成多个 0.5–2.0s 的细粒度拍点，绝不许把 4–6 秒的多阶段连续动作揉成单一镜；
- 每个拍点标注 start、end（保留到小数点后两位，紧接上一拍结束）、beat_role（本拍作用：起势/推进/转场准备/遮挡过渡/反转揭示/收尾定格）、beat_goal（本拍单一清晰目标）、transition_from_prev（承接上一拍什么画面/动作）、transition_to_next（收尾给下一拍什么状态）。

只输出一个 JSON 对象，不要别的字：
{{
  "tone": "搞怪卖萌/甜美/搞笑/冷酷/挑衅/燃/治愈 中选一个",
  "narrative": {{
    "story_summary": "1-3句话讲清整片在讲什么（主体、起因、动作推进、核心反转、结局）",
    "visual_logic": "整条片子的镜头推进与转场衔接逻辑",
    "twist_mechanism": "核心反转或视觉欺骗/转场机制",
    "hook": "开头抓手",
    "continuity_anchors": ["必须跨镜统一的视觉锚点1", "锚点2"]
  }},
  "beats": [
    {{
      "start": 0.0,
      "end": 1.5,
      "beat_role": "起势",
      "beat_goal": "本拍唯一核心动作或状态变化",
      "transition_from_prev": "片头开场 / 接上一拍某状态",
      "transition_to_next": "如何无缝接入下一拍"
    }}
  ]
}}"""


def _subdivide_span(a: float, b: float, audio_beats: list[float]) -> list[tuple[float, float]]:
    """当某一拍仍超过 MAX_BEAT_S 时按音乐拍点或目标拍长做确定性兜底拆碎。"""
    dur = b - a
    if dur <= MAX_BEAT_S:
        return [(round(a, 3), round(b, 3))]
    k = max(2, math.ceil(dur / BEAT_TARGET_S))
    pts = [a]
    for i in range(1, k):
        ideal = a + dur * i / k
        cand = min(audio_beats, key=lambda x: abs(x - ideal)) if audio_beats else None
        if cand is not None and abs(cand - ideal) <= CUT_MERGE and (cand - pts[-1]) >= MIN_BEAT_S and (b - cand) >= MIN_BEAT_S:
            pts.append(round(cand, 3))
        else:
            pts.append(round(ideal, 3))
    pts.append(round(b, 3))
    return [(pts[i], pts[i + 1]) for i in range(len(pts) - 1)]


def normalize_beats(raw_beats: list[dict], coarse: list[dict], duration: float,
                    audio_beats: list[float] | None = None) -> list[dict]:
    """把模型给出的细粒度拍点规整为严密覆盖 [0, duration] 的连续镜头表，绝不丢失硬切边界或遗留超长合并镜。"""
    ab = sorted(float(x) for x in (audio_beats or []))
    valid_raw = []
    for rb in raw_beats or []:
        try:
            st = float(rb.get('start'))
            en = float(rb.get('end'))
        except (TypeError, ValueError):
            continue
        if en > st:
            valid_raw.append({**rb, 'start': st, 'end': en})

    def match_meta(a: float, b: float) -> dict:
        mid = (a + b) / 2
        best, best_ov = {}, -1.0
        for rb in valid_raw:
            ov = max(0.0, min(b, rb['end']) - max(a, rb['start']))
            if rb['start'] <= mid <= rb['end']:
                ov += 1.0
            if ov > best_ov:
                best, best_ov = rb, ov
        return best

    out = []
    for c_idx, c in enumerate(coarse):
        c0, c1 = round(float(c['start']), 3), round(float(c['end']), 3)
        splits = []
        for rb in valid_raw:
            for t in (rb['start'], rb['end']):
                if c0 + MIN_BEAT_S <= t <= c1 - MIN_BEAT_S:
                    splits.append(round(t, 3))
        pts = [c0]
        for t in sorted(set(splits)):
            if t - pts[-1] >= MIN_BEAT_S and c1 - t >= MIN_BEAT_S:
                pts.append(t)
        pts.append(c1)

        spans = []
        for a, b in zip(pts, pts[1:]):
            spans.extend(_subdivide_span(a, b, ab))

        for s_idx, (a, b) in enumerate(spans):
            meta_rb = match_meta(a, b)
            out.append({
                'id': f's{len(out) + 1:02d}',
                'index': len(out) + 1,
                'start': a,
                'end': b,
                'dur': round(b - a, 3),
                'parent_cut': c['id'],
                'is_hard_cut_start': (c_idx > 0 and s_idx == 0),
                'is_hard_cut_end': (c_idx < len(coarse) - 1 and s_idx == len(spans) - 1),
                'beat_role': str(meta_rb.get('beat_role') or '').strip(),
                'beat_goal': str(meta_rb.get('beat_goal') or '').strip(),
                'transition_from_prev': str(meta_rb.get('transition_from_prev') or '').strip(),
                'transition_to_next': str(meta_rb.get('transition_to_next') or '').strip(),
            })
    return out


def table_prompt(shots: list[dict], tone_hint: str = '', narrative: dict | None = None) -> str:
    nar = narrative or {}
    anchors = '、'.join(nar.get('continuity_anchors') or []) or '未单独列出，按画面保持全片服装道具光线一致'
    nar_block = (
        f"【全片叙事与视觉逻辑（填每一拍时必须服从这条主线，保证前后连贯）】\n"
        f"- 整片在讲什么：{nar.get('story_summary') or '请先从帧条总结整片故事'}\n"
        f"- 视觉衔接逻辑：{nar.get('visual_logic') or '前后镜动作与转场连续'}\n"
        f"- 核心反转机制：{nar.get('twist_mechanism') or '无'}\n"
        f"- 跨镜视觉锚点：{anchors}\n"
    )
    where = '\n'.join(
        f"{s['id']} {s['start']:.2f}–{s['end']:.2f}s（第 {i // PER_SHEET + 1} 张图第 {i % PER_SHEET + 1} 行；"
        f"作用={s.get('beat_role') or '待定'}；目标={s.get('beat_goal') or '待定'}；"
        f"承上={s.get('transition_from_prev') or '无'}；启下={s.get('transition_to_next') or '无'}；"
        f"{'硬切起镜；' if s.get('is_hard_cut_start') else ''}{'硬切收镜；' if s.get('is_hard_cut_end') else ''}"
        f"表情系数峰值 {s['expr_peaks'] or '检不到脸'}）"
        for i, s in enumerate(shots)
    )
    return f"""你是短视频复刻导演，要把一条爆款按已拆细的拍点填成「逐拍详细拆解 + 衔接预测表」，给我们逐拍复刻出无缝连贯的成片。
{nar_block}
附图每行是一个细粒度拍点的连续帧（左到右是时间顺序），每张图从上到下 {PER_SHEET} 个拍点：
{where}
表情系数是 MediaPipe 测的（0–1，smile 笑、pucker 嘟嘴、jaw 张嘴），写表情时以它为准：smile 低于 0.4 就不许写笑。
{('参考基调：' + tone_hint) if tone_hint else ''}
填表要求：
1. 不要只看单帧，顺着帧条看这一拍从上一拍结尾接过来后，动作从哪到哪、镜头怎么推拉、最后停在哪一帧、紧接着下一拍要发生什么；
2. 机位只能从 正顶/俯拍/平视/仰拍/低角度 里选，按人物透视判：头大腿短是俯拍；脚和鞋比头大、看到下巴和鞋底是仰拍；camera_motion 写清固定/前推/拉远/跟拍/俯仰摇/遮挡逼近；
3. next_prediction 必须预测「紧接着这一拍之后，在时间线上要发生什么动作或状态变化」；handoff_to_next 写清「怎么和下一镜无缝衔接」（如：尾帧共享给下一镜作首帧动作接 / 物体遮挡全黑转场接入下一镜 / 匹配剪辑）；
4. recommended_route 从 flow_first_last / flow_i2v / muse_full / muse_cutout_composite / graphics 中选一个：涉及镜头推拉转场、物理道具交互、状态揭示或需要首尾帧精准到达下一镜起始态的拍点优先选 flow_first_last；纯人物锁定/抠像拼贴分别选 muse_full / muse_cutout_composite；
5. 表情只写五官动作（嘴、眉、眼、头），起→变→止，带强度 1–5（动作幅度），不许用冷淡、挑衅、凶、可爱这类形容词。
只输出一个 JSON 对象，不要别的字：
{{"tone": "全片基调，从 搞怪卖萌/甜美/搞笑/冷酷/挑衅/燃/治愈 里选", "shots": [{{"id": "s01", {', '.join(f'"{c}": "{COL_ZH[c]}"' for c in COLS)}, "has_person": true}}]}}
每个拍点一项，共 {len(shots)} 项，id 照上面写；看不出的写「看不出」。"""


def write_md(path: Path, bd: dict) -> None:
    nar = bd.get('narrative') or {}
    anchors = '；'.join(nar.get('continuity_anchors') or []) or '无'
    lines = [
        f"# 逐拍详细拆解与衔接预测表（自动拆解）\n\n原片：{bd['source']['video']}\n\n全片基调：{bd['tone']}\n",
        "## 整片叙事与视觉逻辑总述",
        f"- **整片在讲什么**：{nar.get('story_summary') or '待补充'}",
        f"- **视觉衔接逻辑**：{nar.get('visual_logic') or '待补充'}",
        f"- **核心反转机制**：{nar.get('twist_mechanism') or '无'}",
        f"- **开头钩子**：{nar.get('hook') or '无'}",
        f"- **跨镜视觉锚点**：{anchors}\n",
        "## 逐拍详细拆解与衔接预测表",
        '| 镜号/时间 | 制作方式·图层 | ' + ' | '.join(COL_ZH[c] for c in COLS) + ' |',
        '|' + '---|' * (len(COLS) + 2),
    ]
    for s in bd['shots']:
        t = s.get('table') or {}
        cells = [str(t.get(c, '看不出')).replace('|', '/').replace('\n', ' ') for c in COLS]
        lines.append(f"| {s['id']} {s['start']:.2f}–{s['end']:.2f}s | {s['method']} | " + ' | '.join(cells) + ' |')
    coarse_n = len(bd.get('coarse_cuts') or []) + 1 if bd.get('coarse_cuts') is not None else len(bd['shots'])
    lines.append(
        f"\n## 全片节奏\n硬切段数 {coarse_n} → 细拆拍数 {len(bd['shots'])}，平均拍长 {bd['avg_shot']:.2f} 秒，拍速 {bd.get('bpm')} BPM。"
    )
    path.write_text('\n'.join(lines) + '\n', encoding='utf-8')


def run_stage(p: Project) -> str:
    src = read_json(p.a('research_brief.json'))
    video = Path(src['video'])
    meta = ffprobe(video)
    cuts = cuts_of(video, meta['duration'])
    edges = [0.0] + cuts + [round(meta['duration'], 3)]
    coarse = [{'id': f'c{i + 1:02d}', 'index': i + 1, 'start': a, 'end': b, 'dur': round(b - a, 3)}
              for i, (a, b) in enumerate(zip(edges, edges[1:]))]
    p.event('breakdown.cuts', n=len(coarse), cuts=cuts)

    methods, gate, beats = rea_methods(p, video)
    if gate:
        return 'awaiting_human:' + gate['awaiting']

    strips_dir = p.root / 'work' / 'strips'
    overview_dir = strips_dir / 'overview'
    overview_strips = [make_overview_strip(video, c, meta, cuts, overview_dir / f"{c['id']}.jpg") for c in coarse]
    overview_sheets = sheets_of(overview_strips, overview_dir)

    tone_hint = p.cfg.get('tone_override') or ''
    stage1 = _ask_json(
        narrative_and_beats_prompt(coarse, meta, src, beats, tone_hint),
        overview_sheets,
        p.root / 'work' / 'muse_narrative_raw.txt',
    )
    narrative = stage1.get('narrative') if isinstance(stage1.get('narrative'), dict) else {}
    shots = normalize_beats(stage1.get('beats') or [], coarse, meta['duration'], beats)
    p.event('breakdown.beats', coarse=len(coarse), fine=len(shots), story=narrative.get('story_summary', ''))
    p.decide('breakdown', 'fine_beats', f'先梳理整片叙事，再将 {len(coarse)} 段硬切拆细为 {len(shots)} 个连贯拍点',
             coarse=len(coarse), fine=len(shots), story=narrative.get('story_summary', ''))

    for s in shots:
        mid = (s['start'] + s['end']) / 2
        m = next((x for x in methods if x['start'] <= mid < x['end']), methods[-1] if methods else {})
        s['method'] = m.get('image_source') or 'unknown'
        s['method_note'] = m.get('description', '')
        s['strip'] = str(make_strip(video, s, meta, strips_dir / f"{s['id']}.jpg"))
        ser = A.expr_series(A.frames(video, s['start'], s['dur']))
        s['expr_peaks'] = A.peaks(ser)
        s['face_ratio'] = round(sum(1 for x in ser if x) / max(1, len(ser)), 3)
        if beats:
            b = min(beats, key=lambda x: abs(x - s['start']))
            s['beat_lock'] = {'time': b, 'offset_ms': round((s['start'] - b) * 1000, 1)}
        if s['method'] == 'cutout_composite':
            lay = layout_of(video, s, meta)
            lp = p.root / 'work' / 'layout' / f"{s['id']}.json"
            write_json(lp, lay)
            s['layout'] = str(lp)
            s['has_person'] = any(f['person'] for f in lay['frames'])
    sheets = sheets_of([Path(s['strip']) for s in shots], strips_dir)

    tab = _ask_json(
        table_prompt(shots, tone_hint, narrative),
        sheets,
        p.root / 'work' / 'muse_table_raw.txt',
    )
    rows = {r.get('id'): r for r in tab.get('shots', []) if isinstance(r, dict)}
    for s in shots:
        row = rows.get(s['id'], {})
        table = {c: row.get(c, '看不出') for c in COLS}
        if (not table.get('beat_role') or table.get('beat_role') == '看不出') and s.get('beat_role'):
            table['beat_role'] = s['beat_role']
        if (not table.get('handoff_to_next') or table.get('handoff_to_next') == '看不出') and s.get('transition_to_next'):
            table['handoff_to_next'] = s['transition_to_next']
        if table.get('recommended_route') not in VALID_ROUTES:
            table['recommended_route'] = 'muse_cutout_composite' if s['method'] == 'cutout_composite' else 'muse_full'
        s['table'] = table
        if 'has_person' not in s:
            s['has_person'] = bool(row.get('has_person', s['face_ratio'] > 0))
    bd = {'schema': 'autoremake.breakdown.v1', 'source': {'video': str(video), 'url': src.get('url'), **meta},
          'tone': tone_hint or tab.get('tone') or stage1.get('tone', ''),
          'narrative': narrative, 'coarse_cuts': cuts,
          'bpm': None, 'beats': beats,
          'avg_shot': round(meta['duration'] / len(shots), 3), 'shots': shots,
          'overview_sheets': [str(x) for x in overview_sheets],
          'sheets': [str(x) for x in sheets], 'rea_dir': str(p.root / 'work' / 'rea')}
    if beats and len(beats) > 1:
        bd['bpm'] = round(60 / float(np.median(np.diff(beats))), 1)
    write_json(p.a('breakdown.json'), bd)
    write_md(p.a('breakdown.md'), bd)
    return 'completed'
