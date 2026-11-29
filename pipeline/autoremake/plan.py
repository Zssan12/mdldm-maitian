"""环 2 规划：breakdown.json + 项目人物设定 → production_plan.json（逐镜生产单）。

每镜按拆解出的制作方式选路线（design.md 环 2）：
- muse_cutout_composite：原片是真人抠像贴白底加贴纸 → Muse 只出纯白底单人，抠像后按原片图层位置合成（拆解技能第 4 步）
- graphics：原片这镜没有人物 → 不调 Muse，只按原片位置摆贴纸
- muse_full：其余 → Muse 出整镜
提示词照拆解技能第 3 步「起始姿态 → 动作过程 → 结束姿态」写，锁脸照 muse-neutral-face-lock 的图1/图2 分工。
生产单可以人手改；改了哪一镜，环 3/4 只重做那一镜（core.UPSTREAM + produce 里的逐镜 spec_hash）。
"""
from __future__ import annotations

from .core import Project, read_json, sha, write_json

# 来源：r3-qa.md §五 表情三项峰值差门槛 0.4；原片峰值低于它就当「不做这个表情」写进提示词
EXPR_ON = 0.4


def clean(text: str, forbidden: list[str]) -> str:
    t = str(text or '').replace('\n', ' ').strip()
    for w in forbidden:
        t = t.replace(w, '')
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
        if s['method'] == 'cutout_composite':
            route = 'muse_cutout_composite' if s.get('has_person') else 'graphics'
        else:
            route = 'muse_full'
        guard = expr_guard(s.get('expr_peaks'))
        if route == 'muse_cutout_composite':
            bg = '纯白无缝背景，画面里只有她一个人，没有猫、没有贴纸、没有文字和道具，人物和背景之间边缘清楚'
        else:
            bg = f"画面元素：{t.get('elements', '')}"
        kf_prompt = (
            f"竖屏写实人像摄影，视频首帧。图1是定稿人物的脸，图2是她的三视图，画面里必须是同一个人：{ch['face_anchor']}。"
            f"服装：{ch['wardrobe']}。{bg}。机位：{t.get('camera', '')}。"
            f"姿态：{t.get('start_pose', '')}。表情只看五官动作：{t.get('expression', '')}。{guard + '。' if guard else ''}"
            f"全片基调：{tone}。柔和均匀的影棚光，自然浅阴影，画面清透，发丝和面料细节清楚。")
        video_prompt = (
            f"图1是首帧，从它开始，保持图1的服装、背景和构图。图2只用于锁定同一人物的脸：{ch['face_anchor']}，不采用图2的服装和背景。"
            f"{bg}。机位：{t.get('camera', '')}。"
            f"动作：{t.get('start_pose', '')} → {t.get('process', '')} → {t.get('end_pose', '')}。"
            f"表情只看五官动作：{t.get('expression', '')}。{guard + '。' if guard else ''}眼神：{t.get('gaze', '')}。速度：{t.get('speed', '')}。"
            f"全片基调：{tone}。动作连贯自然，镜头里只有她一个人。")
        shots[s['id']] = {
            'id': s['id'], 'orig_shot': f"{s['id']} {s['start']:.2f}-{s['end']:.2f}s",
            'start': s['start'], 'end': s['end'], 'dur': s['dur'], 'route': route,
            'has_person': bool(s.get('has_person')), 'expr_target': s.get('expr_peaks'),
            'layout': s.get('layout'),
            'camera': t.get('camera') or '看不出', 'expression': t.get('expression') or '看不出',
            'action': t.get('process') or '看不出',
            'kf_prompt': kf_prompt if route != 'graphics' else None,
            'video_prompt': video_prompt if route != 'graphics' else None,
        }
    return {'schema': 'autoremake.production_plan.v1', 'tone': tone,
            'character': {k: ch[k] for k in ('face_ref', 'turnaround', 'face_anchor', 'wardrobe')},
            'stickers': p.cfg.get('stickers') or [], 'forbidden_words': forbidden[:-1],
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
                'stickers': plan['stickers']})
