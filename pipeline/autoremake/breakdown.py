"""环 1 拆解：原片 → breakdown.json（切点、制作方式和图层、逐镜动作表、表情系数、拍点）+ breakdown.md（逐镜动作表）。

做法照拆解技能 video-remake-breakdown 第 1–2 步：ffmpeg 场景分切点、连续帧条、MediaPipe 表情量化、
rea-video 判每镜制作方式（要人看图复核：review_answers.json），帧条交 Muse 填逐镜动作表。
"""
from __future__ import annotations

import json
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
# 来源：拆解技能第 1 步帧条密度：<1 秒 4 帧，1–3 秒 6fps，>3 秒 4fps，一条最多 12 帧（同 breakdown.mjs）
STRIP_SHORT, FPS_MID, FPS_LONG, STRIP_MAX = 4, 6, 4, 12
# 来源：breakdown.mjs FRAME_H/PER_SHEET（11-29 黑猫实测帧高 320 时 Muse 读得出表情和手势，一张拼图 4 条）
FRAME_H, PER_SHEET = 320, 4
# 来源：breakdown.mjs ASK_TIMEOUT_MS=600000（Muse 回答等 10 分钟量级）
ASK_TIMEOUT_S = 600
# 来源：composite_shot.py 实测原片最小一只猫贴纸约占画面 0.3%，小于 0.2% 的是碎块
MIN_BLOB = 0.002

COLS = ['camera', 'start_pose', 'process', 'end_pose', 'expression', 'gaze', 'speed', 'elements', 'sound', 'why', 'keep']
COL_ZH = {'camera': '景别·机位·镜头', 'start_pose': '起始姿态', 'process': '动作过程', 'end_pose': '结束姿态→下一镜',
          'expression': '表情变化(强度1-5)', 'gaze': '眼神', 'speed': '速度·力度', 'elements': '画面元素',
          'sound': '声音', 'why': '为什么有效', 'keep': '复刻要点'}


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


def table_prompt(shots: list[dict], tone_hint: str) -> str:
    where = '\n'.join(f"{s['id']} {s['start']:.2f}–{s['end']:.2f}s（第 {i // PER_SHEET + 1} 张图第 {i % PER_SHEET + 1} 行）"
                      f"；表情系数峰值 {s['expr_peaks'] or '检不到脸'}" for i, s in enumerate(shots))
    return f"""你是短视频复刻导演，要把一条爆款拆成逐镜动作表，给我们逐镜复刻。
附图每行是一个镜头的连续帧（左到右是时间顺序），每张图从上到下 {PER_SHEET} 个镜头：
{where}
表情系数是 MediaPipe 测的（0–1，smile 笑、pucker 嘟嘴、jaw 张嘴），写表情时以它为准：smile 低于 0.4 就不许写笑。
{('参考基调：' + tone_hint) if tone_hint else ''}
不要只看单帧，顺着帧条看动作从哪到哪、表情怎么变、最后停在哪、下一镜怎么接。
机位只能从 正顶/俯拍/平视/仰拍/低角度 里选，按人物透视判：头大腿短是俯拍；脚和鞋比头大、看到下巴和鞋底是仰拍。
表情只写五官动作（嘴、眉、眼、头），起→变→止，带强度 1–5（动作幅度），不许用冷淡、挑衅、凶、可爱这类形容词。
只输出一个 JSON 对象，不要别的字：
{{"tone": "全片基调，从 搞怪卖萌/甜美/搞笑/冷酷/挑衅/燃/治愈 里选", "shots": [{{"id": "s01", {', '.join(f'"{c}": "{COL_ZH[c]}"' for c in COLS)}, "has_person": true}}]}}
每个镜头一项，共 {len(shots)} 项，id 照上面写；看不出的写「看不出」。"""


def parse_table(txt: str) -> dict:
    m = re.search(r'\{.*\}', txt, re.S)
    if not m:
        raise ValueError('Muse 没返回 JSON')
    return json.loads(m.group(0))


def write_md(path: Path, bd: dict) -> None:
    lines = [f"# 逐镜动作表（自动拆解）\n\n原片：{bd['source']['video']}\n\n全片基调：{bd['tone']}\n",
             '| 镜号/时间 | 制作方式·图层 | ' + ' | '.join(COL_ZH[c] for c in COLS) + ' |',
             '|' + '---|' * (len(COLS) + 2)]
    for s in bd['shots']:
        t = s.get('table') or {}
        cells = [str(t.get(c, '看不出')).replace('|', '/').replace('\n', ' ') for c in COLS]
        lines.append(f"| {s['id']} {s['start']:.2f}–{s['end']:.2f}s | {s['method']} | " + ' | '.join(cells) + ' |')
    lines.append(f"\n## 全片节奏\n总镜数 {len(bd['shots'])}，平均镜长 {bd['avg_shot']:.2f} 秒，拍速 {bd.get('bpm')} BPM。")
    path.write_text('\n'.join(lines) + '\n', encoding='utf-8')


def run_stage(p: Project) -> str:
    src = read_json(p.a('research_brief.json'))
    video = Path(src['video'])
    meta = ffprobe(video)
    cuts = cuts_of(video, meta['duration'])
    edges = [0.0] + cuts + [round(meta['duration'], 3)]
    shots = [{'id': f's{i + 1:02d}', 'index': i + 1, 'start': a, 'end': b, 'dur': round(b - a, 3)}
             for i, (a, b) in enumerate(zip(edges, edges[1:]))]
    p.event('breakdown.cuts', n=len(shots), cuts=cuts)

    methods, gate, beats = rea_methods(p, video)
    if gate:
        return 'awaiting_human:' + gate['awaiting']

    strips_dir = p.root / 'work' / 'strips'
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

    tone_hint = p.cfg.get('tone_override') or ''
    raw = ask_muse(table_prompt(shots, tone_hint), sheets)
    (p.root / 'work' / 'muse_table_raw.txt').write_text(raw, encoding='utf-8')
    try:
        tab = parse_table(raw)
    except Exception:
        raw = ask_muse(table_prompt(shots, tone_hint) + '\n上次你没按 JSON 输出，这次只输出 JSON。', sheets)
        tab = parse_table(raw)
    rows = {r.get('id'): r for r in tab.get('shots', [])}
    for s in shots:
        s['table'] = {c: rows.get(s['id'], {}).get(c, '看不出') for c in COLS}
        if 'has_person' not in s:
            s['has_person'] = bool(rows.get(s['id'], {}).get('has_person', s['face_ratio'] > 0))
    bd = {'schema': 'autoremake.breakdown.v1', 'source': {'video': str(video), 'url': src.get('url'), **meta},
          'tone': tone_hint or tab.get('tone', ''), 'bpm': None, 'beats': beats,
          'avg_shot': round(meta['duration'] / len(shots), 3), 'shots': shots,
          'sheets': [str(x) for x in sheets], 'rea_dir': str(p.root / 'work' / 'rea')}
    if beats and len(beats) > 1:
        bd['bpm'] = round(60 / float(np.median(np.diff(beats))), 1)
    write_json(p.a('breakdown.json'), bd)
    write_md(p.a('breakdown.md'), bd)
    return 'completed'
