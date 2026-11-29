"""环 2 规划：breakdown.json + 项目人物设定 → production_plan.json（逐镜生产单）。

每镜按拆解出的制作方式选路线（design.md 环 2）：
- muse_cutout_composite：原片是真人抠像贴白底加贴纸 → Muse 只出纯白底单人，抠像后按原片图层位置合成（拆解技能第 4 步）
- graphics：原片这镜没有人物 → 不调 Muse，只按原片位置摆贴纸
- muse_full：其余 → Muse 出整镜
提示词照拆解技能第 3 步「起始姿态 → 动作过程 → 结束姿态」写，锁脸照 muse-neutral-face-lock 的图1/图2 分工。
生产单可以人手改；改了哪一镜，环 3/4 只重做那一镜（core.UPSTREAM + produce 里的逐镜 spec_hash）。
"""
from __future__ import annotations

from pathlib import Path

import numpy as np

from . import analyze as A
from .core import Project, read_json, sha, write_json

# 来源：r3-qa.md §五 表情三项峰值差门槛 0.4；原片峰值低于它就当「不做这个表情」写进提示词
EXPR_ON = 0.4


def clean(text: str, forbidden: list[str]) -> str:
    t = str(text or '').replace('\n', ' ').strip()
    for w in forbidden:
        t = t.replace(w, '')
    return t


# 来源：拆解表 face_ratio（MediaPipe 在原片这镜逐帧检到脸的比例）过半才算「这镜该有正脸」，人脸和表情两把尺只量这些镜
NEED_FACE = 0.5
# 来源：量原片人物框取这镜 1/4、1/2、3/4 三个时刻（拆解技能第 1 步「看起止和中间」）
PROBE = (0.25, 0.5, 0.75)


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


def framing_text(camera: str, pose: str, f: dict, need_face: bool = True) -> str:
    """景别机位写在提示词最前面：Muse 默认出平视半身，只写「特写·俯拍」它会忽略（第一期 17 镜实测）。

    特写又没有正脸的镜（鞋底怼镜头这类身体局部特写），原片量到的「人物框」其实是那块局部：
    不能写成「人物占画面…整体在画面内」，Muse 会照字面出一个站着的全身人（第一期 s08 鞋底镜出成全身站姿）。
    """
    part = '特写' in camera and not need_face
    if part:
        lens = '镜头贴得很近，只拍她身体的这一个局部'
    elif any(w in camera for w in ('仰', '低角度')):
        lens = '超广角鱼眼镜头贴近地面从脚下往上拍，鞋和腿离镜头近显得很大、头很小，强烈透视变形'
    elif any(w in camera for w in ('俯', '正顶')):
        lens = '超广角鱼眼镜头从头顶正上方贴近往下拍，头离镜头近显得很大、身体往下迅速变细变小，强烈透视变形'
    else:
        lens = '广角镜头'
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


def build(p: Project) -> dict:
    bd = read_json(p.a('breakdown.json'))
    ch = p.cfg['character']
    forbidden = list(p.cfg.get('forbidden_words') or []) + ['禁止美颜磨皮']
    tone = bd.get('tone') or ''
    shots = {}
    for s in bd['shots']:
        t = {k: clean(v, forbidden) for k, v in (s.get('table') or {}).items()}
        # 「结束姿态→下一镜」只取这一镜的结束姿态：后半句写的是下一镜的内容，写进提示词 Muse 会照着做
        # （s10 结束写「→切s11侧坐托腮」，Muse 就让她托腮，和原片 s10 手不在脸上对不上）
        end_pose = (t.get('end_pose') or '').split('→')[0].strip()
        keep = (t.get('keep') or '').removeprefix('复刻要点：').strip()
        if s['method'] == 'cutout_composite':
            route = 'muse_cutout_composite' if s.get('has_person') else 'graphics'
        else:
            route = 'muse_full'
        need_face = (s.get('face_ratio') or 0) >= NEED_FACE
        guard = expr_guard(s.get('expr_peaks')) if need_face else ''
        fr = framing(Path(bd['source']['video']), s, bd['source']['width'], bd['source']['height']) if s.get('has_person') else {}
        ft = framing_text(t.get('camera', ''), t.get('start_pose', ''), fr, need_face)
        if route == 'muse_cutout_composite':
            bg = '纯白无缝背景（#FFFFFF），没有地面、没有阴影，画面里只有她一个人，没有猫、没有贴纸、没有文字和道具，人物和背景之间边缘清楚'
        else:
            bg = f"画面元素：{t.get('elements', '')}"
        kf_prompt = (
            f"{ft}竖屏写实人像摄影，视频首帧。图1是定稿人物的脸，图2是她的三视图，画面里必须是同一个人：{ch['face_anchor']}。"
            f"服装：{ch['wardrobe']}。{bg}。"
            f"姿态：{t.get('start_pose', '')}。表情只看五官动作：{t.get('expression', '')}。{guard + '。' if guard else ''}"
            f"全片基调：{tone}。柔和均匀的影棚光，背景上不留投影，画面清透，发丝和面料细节清楚。")
        video_prompt = (
            f"{ft}图1是首帧，从它开始，保持图1的服装、背景、构图和镜头透视。图2只用于锁定同一人物的脸：{ch['face_anchor']}，不采用图2的服装和背景。"
            f"{bg}。"
            f"动作：{t.get('start_pose', '')} → {t.get('process', '')} → {end_pose}。{'必须做到：' + keep + '。' if keep else ''}"
            f"表情只看五官动作：{t.get('expression', '')}。{guard + '。' if guard else ''}眼神：{t.get('gaze', '')}。速度：{t.get('speed', '')}。"
            f"全片基调：{tone}。动作连贯自然，镜头里只有她一个人。")
        shots[s['id']] = {
            'id': s['id'], 'orig_shot': f"{s['id']} {s['start']:.2f}-{s['end']:.2f}s",
            'start': s['start'], 'end': s['end'], 'dur': s['dur'], 'route': route,
            'has_person': bool(s.get('has_person')), 'need_face': need_face,
            'expr_target': s.get('expr_peaks') if need_face else None, 'framing': fr,
            'layout': s.get('layout'),
            'camera': t.get('camera') or '看不出', 'expression': t.get('expression') or '看不出',
            'action': t.get('process') or '看不出',
            'kf_prompt': kf_prompt if route != 'graphics' else None,
            'video_prompt': video_prompt if route != 'graphics' else None,
        }
    return {'schema': 'autoremake.production_plan.v1', 'tone': tone,
            'character': {k: ch[k] for k in ('face_ref', 'turnaround', 'face_anchor', 'wardrobe')},
            'source_video': bd['source']['video'], 'forbidden_words': forbidden[:-1],
            'output': {'width': bd['source']['width'], 'height': bd['source']['height'], 'fps': bd['source']['fps']},
            'shots': shots}


def run_stage(p: Project) -> str:
    plan = build(p)
    write_json(p.a('production_plan.json'), plan)
    p.decide('plan', 'routes', '按拆解出的制作方式选路线',
             routes={k: v['route'] for k, v in plan['shots'].items()})
    return 'completed'


def shot_spec_hash(plan: dict, sid: str) -> str:
    """一镜的生产规格指纹：这一镜的生产单 + 全片共用的人物和输出设定。"""
    return sha({'shot': plan['shots'][sid], 'character': plan['character'], 'output': plan['output'],
                'source_video': plan.get('source_video')})
