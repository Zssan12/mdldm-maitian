"""环 3 生产：production_plan.json → 每镜候选（Muse 首帧 → Muse 视频 → 取段 → 合成），记到 asset_manifest.json。

- Muse 每单都带提交单过闸门（muse_order.py，muse-submit-order-gate）：提交单 assets/muse_order.json 由本环按生产单生成。
- 候选全部保留在 assets/shots/<镜号>/cNN/，只在 qa_report 里记采用了哪个（design.md v2 第 1 条）。
- 逐镜 spec_hash：生产单里某一镜改了，只有那一镜出新候选。
"""
from __future__ import annotations

import subprocess
import sys
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import cv2
import numpy as np

from . import analyze as A
from .core import MUSE_DIR, Project, read_json, write_json
from .plan import shot_spec_hash

_mlock = threading.Lock()
_slot_lock = threading.Lock()
# 来源：compile_timeline.py 输出默认 crf 18（r2-demo 黑猫占位片和人工版逐字节一致时用的设置）
CRF = 18


def _muse():
    sys.path.insert(0, MUSE_DIR)
    import muse_local_client as mlc
    return mlc


def manifest(p: Project) -> dict:
    return read_json(p.a('asset_manifest.json'), {'schema': 'autoremake.asset_manifest.v1', 'shots': {}})


def _update_manifest(p: Project, sid: str, cand: dict, spec_hash: str) -> None:
    with _mlock:
        m = manifest(p)
        rec = m['shots'].setdefault(sid, {'candidates': []})
        rec['spec_hash'] = spec_hash
        rec['candidates'] = [c for c in rec['candidates'] if c['id'] != cand['id']] + [cand]
        write_json(p.a('asset_manifest.json'), m)


def _order_entry(p: Project, plan: dict, key: str, entry: dict) -> Path:
    """往提交单里加一条（每次提交一条，镜号带候选号），返回提交单路径。"""
    path = p.assets / 'muse_order.json'
    with _mlock:
        o = read_json(path) or {
            'project': p.cfg['name'], 'aspect_ratio': p.cfg['muse']['aspect_ratio'], 'seconds': p.cfg['muse']['seconds'],
            'character': {k: plan['character'][k] for k in ('face_ref', 'turnaround', 'face_anchor')},
            'remake': {'original_video': read_json(p.a('breakdown.json'))['source']['video'],
                       'breakdown': str(p.a('breakdown.md'))},
            'forbidden_words': plan['forbidden_words'], 'post_overlays': [], 'shots': {}}
        o['shots'][key] = entry
        write_json(path, o)
    return path


def _submit(p: Project, c, key: str, fn, **kw) -> dict:
    """MuseBridge 排队满了（别的频道也在用）就等有空位再交，不当成生成失败。
    空位看 /health 的 queued_or_running < max_queued（MuseBridge server.py MAX_QUEUED_TASKS）；
    本进程一次只放一个线程去交，交上了才放下一个；被别的频道抢先撞满（queue_full）就接着等。"""
    import time
    mlc = _muse()
    waited = False
    with _slot_lock:
        while True:
            h = c.health()
            if h.get('queued_or_running', 0) < h.get('max_queued', 0):
                try:
                    return fn(**kw)
                except mlc.LocalMuseError as e:
                    if getattr(e, 'code', '') != 'queue_full':
                        raise
            if not waited:
                p.event('muse.wait_slot', key=key, queued=h.get('queued_or_running'), max=h.get('max_queued'))
                waited = True
            time.sleep(mlc.POLL_INTERVAL_SECONDS)  # 沿用 muse_local_client 轮询间隔


def _muse_job(p: Project, plan: dict, kind: str, key: str, prompt: str, refs: list[Path], shot: dict,
              out: Path, first_frame: Path | None = None) -> Path:
    mlc = _muse()
    pf = out.with_suffix('.prompt.txt')
    pf.write_text(prompt, encoding='utf-8')
    entry = {'kind': kind, 'character': True, 'prompt_file': str(pf), 'references': [str(r) for r in refs],
             'camera': shot['camera'], 'expression': shot['expression'], 'action': shot['action'],
             'orig_shot': shot['orig_shot']}
    if first_frame:
        entry['first_frame'] = str(first_frame)
    order = _order_entry(p, plan, key, entry)
    c = mlc.LocalMuseClient()
    task_file = out.with_suffix('.task.json')
    try:
        if task_file.is_file():  # 上次交过、没等到结果就断了：接着等同一个任务，不重交
            t = read_json(task_file)
            p.event('muse.resume', key=key, media=kind, task=t.get('id'))
        else:
            common = dict(prompt=prompt, references=refs, aspect_ratio=p.cfg['muse']['aspect_ratio'],
                          session_key=f"autoremake-{p.cfg['name']}-{key}", new_thread=True, order=order, shot=key)
            if kind == 'image':
                t = _submit(p, c, key, c.create_image_task, **common)
            else:
                t = _submit(p, c, key, c.create_video_task, seconds=p.cfg['muse']['seconds'], **common)
            write_json(task_file, t)
            p.event('muse.submit', key=key, media=kind, task=t.get('id'))
        st = c.poll_task(kind, t['id'])
        url = (st.get('result') or {}).get('url') or st.get('url')
        c.download_media(url, out)
        p.event('muse.done', key=key, media=kind, file=str(out))
        return out
    finally:
        c.close()


def pick_window(raw: Path, shot: dict) -> float:
    """在 10 秒 Muse 片里挑和原片这镜表情最接近的一段（表情三项峰值差的最大值最小）；没有表情目标就从有脸处开始。"""
    meta = A.frames(raw, 0, 60, (360, 640))  # 半分辨率测表情；60 秒覆盖任何 Muse 单条时长（提交单固定 10 秒）
    n_win = max(1, round(shot['dur'] * A.SAMPLE_FPS))
    ser = A.expr_series(meta)
    starts = range(0, max(1, len(ser) - n_win + 1))
    target = shot.get('expr_target')
    if target:
        best, best_i = None, 0
        for i in starts:
            pk = A.peaks(ser[i:i + n_win])
            d = A.peak_diff(pk, target)
            if d is None:
                continue
            v = max(d.values())
            if best is None or v < best:
                best, best_i = v, i
        return round(best_i / A.SAMPLE_FPS, 3)
    if shot.get('has_person'):
        first = next((i for i, x in enumerate(ser) if x), 0)
        return round(min(first, max(starts)) / A.SAMPLE_FPS, 3)
    return 0.0


def _encode(frames_rgb: list[np.ndarray], out: Path, fps: float) -> None:
    h, w = frames_rgb[0].shape[:2]
    out.parent.mkdir(parents=True, exist_ok=True)
    pr = subprocess.Popen(['ffmpeg', '-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', f'{w}x{h}',
                           '-r', str(fps), '-i', '-', '-c:v', 'libx264', '-crf', str(CRF), '-pix_fmt', 'yuv420p', str(out)],
                          stdin=subprocess.PIPE)
    for f in frames_rgb:
        pr.stdin.write(np.ascontiguousarray(f).tobytes())
    pr.stdin.close()
    if pr.wait() != 0:
        raise RuntimeError(f'ffmpeg 编码失败 {out}')


def _sticker_imgs(plan: dict) -> list[np.ndarray]:
    res = []
    for sp in plan['stickers']:
        im = cv2.imread(sp, cv2.IMREAD_UNCHANGED)
        if im.shape[2] == 3:
            im = np.dstack([im, np.full(im.shape[:2], 255, np.uint8)])
        res.append(cv2.cvtColor(im, cv2.COLOR_BGRA2RGBA))
    return res


def _paste(canvas: np.ndarray, rgba: np.ndarray, x: int, y: int) -> None:
    h, w = rgba.shape[:2]
    H, W = canvas.shape[:2]
    x0, y0, x1, y1 = max(0, x), max(0, y), min(W, x + w), min(H, y + h)
    if x1 <= x0 or y1 <= y0:
        return
    src = rgba[y0 - y:y1 - y, x0 - x:x1 - x]
    a = src[..., 3:4].astype(np.float32) / 255.0
    canvas[y0:y1, x0:x1] = (canvas[y0:y1, x0:x1] * (1 - a) + src[..., :3] * a).astype(np.uint8)


def _fit(img: np.ndarray, w: int, h: int) -> np.ndarray:
    """等比缩放进 w×h 框（不拉变形）。"""
    ih, iw = img.shape[:2]
    k = min(w / iw, h / ih)
    return cv2.resize(img, (max(1, int(iw * k)), max(1, int(ih * k))), interpolation=cv2.INTER_AREA)


SEG_SIZE = 256  # 来源：selfie_multiclass_256x256 模型输入边长
COMPOSITE_VER = 4  # v4 贴边判定留分割放大误差； v3 被裁的边贴住成片边； 版本号：v2 人物用二值掩码只留人物块（v1 软 alpha 把白底框一起贴上）


def layout(plan: dict, shot: dict) -> list[dict]:
    """原片逐帧图层；拆解环存的是旧版本就按现版本重算（只是量原片位置，不涉及生成）。"""
    from .breakdown import LAYOUT_VER, layout_of
    d = read_json(Path(shot['layout']))
    if not isinstance(d, dict) or d.get('ver') != LAYOUT_VER:
        bd = read_json(Path(shot['layout']).parents[2] / 'artifacts' / 'breakdown.json')  # 图层在 <workdir>/work/layout/
        d = layout_of(Path(bd['source']['video']), shot, bd['source'])
        write_json(Path(shot['layout']), d)
    return d['frames']


def composite(plan: dict, shot: dict, raw: Path | None, offset: float, out: Path) -> Path:
    """按原片逐帧图层摆：贴纸放原片贴纸的位置，Muse 人物抠出来按原片人物框的高度和位置摆。"""
    o = plan['output']
    W, H, fps = o['width'], o['height'], o['fps']
    lay = layout(plan, shot)
    stickers = _sticker_imgs(plan)
    person_frames = A.frames(raw, offset, shot['dur'], fps=fps) if raw else []
    out_frames, prev = [], []
    for i, L in enumerate(lay):
        canvas = np.full((H, W, 3), 255, np.uint8)
        cur = []
        for (x, y, w, h) in L['stickers']:
            c = (x + w / 2, y + h / 2)
            # 贴纸沿用上一帧最近那只的样子，免得同一只猫逐帧换图
            free = [q for q in prev if q[1] not in [k for _, k in cur]]
            k = min(free, key=lambda q: (q[0][0] - c[0]) ** 2 + (q[0][1] - c[1]) ** 2)[1] if free else len(cur) % max(1, len(stickers))
            cur.append((c, k))
            if stickers:
                im = _fit(stickers[k % len(stickers)], w, h)
                _paste(canvas, im, int(x + (w - im.shape[1]) / 2), int(y + (h - im.shape[0]) / 2))
        prev = cur
        if L['person'] is not None and len(person_frames):
            rgb = person_frames[min(i, len(person_frames) - 1)]
            m = A.person_mask(rgb)
            ys, xs = np.where(m)
            if len(ys):
                crop = np.dstack([rgb, m.astype(np.uint8) * 255])[ys.min():ys.max() + 1, xs.min():xs.max() + 1]
                px, py, pw, ph = L['person']
                k = ph / crop.shape[0]
                crop = cv2.resize(crop, (max(1, int(crop.shape[1] * k)), max(1, int(ph))), interpolation=cv2.INTER_AREA)
                x = int(px + pw / 2 - crop.shape[1] / 2)
                y = int(py)
                # Muse 人物被画面边裁到的那一边（近景、特写常见）贴住成片同一边，免得在画面中间露出一条直的断边
                fh, fw = m.shape
                tol = fh / SEG_SIZE  # 分割在 256 像素上做再放大，掩码边缘误差最多这么多像素
                if ys.max() >= fh - 1 - tol:
                    y = H - crop.shape[0]
                if ys.min() <= tol:
                    y = 0
                if xs.min() <= tol:
                    x = 0
                if xs.max() >= fw - 1 - tol:
                    x = W - crop.shape[1]
                _paste(canvas, crop, x, y)
        out_frames.append(canvas)
    _encode(out_frames, out, fps)
    return out


def cut_full(plan: dict, shot: dict, raw: Path, offset: float, out: Path) -> Path:
    o = plan['output']
    W, H = o['width'], o['height']
    vf = f"crop='min(iw,ih*{W}/{H})':'min(ih,iw*{H}/{W})',scale={W}:{H},fps={o['fps']},setsar=1"
    subprocess.run(['ffmpeg', '-v', 'error', '-y', '-ss', f'{offset:.3f}', '-t', f"{shot['dur']:.3f}", '-i', str(raw),
                    '-vf', vf, '-an', '-c:v', 'libx264', '-crf', str(CRF), '-pix_fmt', 'yuv420p', str(out)], check=True)
    return out


def generate(p: Project, plan: dict, sid: str, note: str = '', reuse_kf: Path | None = None) -> dict:
    """出一个新候选。note 是质检给的修正（写进提示词）；reuse_kf 给了就不重出首帧（表情问题只重出视频）。"""
    shot = plan['shots'][sid]
    spec = shot_spec_hash(plan, sid)
    with _mlock:
        cands = manifest(p)['shots'].get(sid, {}).get('candidates', [])
    # 上次进程断在半路（status 还是 running）的同规格候选接着做，Muse 任务按 .task.json 续等不重交
    stale = [c for c in cands if c['status'] == 'running' and c['spec_hash'] == spec and not note and reuse_kf is None]
    cid = stale[-1]['id'] if stale else f'c{len(cands) + 1:02d}'
    d = p.assets / 'shots' / sid / cid
    d.mkdir(parents=True, exist_ok=True)
    cand = {'id': cid, 'spec_hash': spec, 'status': 'running', 'note': note, 'route': shot['route'],
            'composite_ver': COMPOSITE_VER}
    _update_manifest(p, sid, cand, spec)
    try:
        if shot['route'] == 'graphics':
            cand['clip'] = str(composite(plan, shot, None, 0.0, d / 'shot.mp4'))
            cand['window'] = None
        else:
            ch = plan['character']
            extra = f'修正：{note}。' if note else ''
            kf = reuse_kf
            if kf is None:
                kf = _muse_job(p, plan, 'image', f'kf_{sid}_{cid}', shot['kf_prompt'] + extra,
                               [Path(ch['face_ref']), Path(ch['turnaround'])], shot, d / 'kf.png')
            raw = _muse_job(p, plan, 'video', f'v_{sid}_{cid}', shot['video_prompt'] + extra,
                            [kf, Path(ch['face_ref'])], shot, d / 'raw.mp4', first_frame=kf)
            off = pick_window(raw, shot)
            cand.update(kf=str(kf), raw=str(raw), window=off)
            if shot['route'] == 'muse_cutout_composite':
                cand['clip'] = str(composite(plan, shot, raw, off, d / 'shot.mp4'))
            else:
                cand['clip'] = str(cut_full(plan, shot, raw, off, d / 'shot.mp4'))
        cand['status'] = 'ok'
    except Exception as e:
        cand['status'] = 'failed'
        cand['error'] = f'{type(e).__name__}: {str(e)[:400]}'
    _update_manifest(p, sid, cand, spec)
    p.event('produce.candidate', shot=sid, cand=cid, status=cand['status'], error=cand.get('error'))
    return cand


def current(p: Project, plan: dict, sid: str) -> list[dict]:
    spec = shot_spec_hash(plan, sid)
    return [c for c in manifest(p)['shots'].get(sid, {}).get('candidates', []) if c['spec_hash'] == spec]


def recomposite(p: Project, plan: dict, sid: str, cand: dict) -> None:
    """合成方法升级后，用已有的 Muse 原片重做合成（不重新生成）。"""
    shot = plan['shots'][sid]
    out = Path(cand['clip'])
    if shot['route'] == 'muse_cutout_composite':
        composite(plan, shot, Path(cand['raw']), cand['window'], out)
    elif shot['route'] == 'graphics':
        composite(plan, shot, None, 0.0, out)
    cand['composite_ver'] = COMPOSITE_VER
    _update_manifest(p, sid, cand, cand['spec_hash'])
    p.event('produce.recomposite', shot=sid, cand=cand['id'])


def run_stage(p: Project) -> str:
    plan = read_json(p.a('production_plan.json'))
    old = [(sid, c) for sid in plan['shots'] for c in current(p, plan, sid)
           if c['status'] == 'ok' and c.get('composite_ver') != COMPOSITE_VER]
    with ThreadPoolExecutor(max_workers=p.cfg['muse']['concurrency']) as ex:
        list(ex.map(lambda x: recomposite(p, plan, *x), old))
    todo = [sid for sid in plan['shots'] if not any(c['status'] == 'ok' for c in current(p, plan, sid))]
    p.event('produce.todo', shots=todo, skipped=[s for s in plan['shots'] if s not in todo])
    with ThreadPoolExecutor(max_workers=p.cfg['muse']['concurrency']) as ex:
        res = list(ex.map(lambda sid: generate(p, plan, sid), todo))
    bad = [c for c in res if c['status'] != 'ok']
    if bad:
        # 失败的镜在质检环里按重抽规则补（算一次重抽），这里不硬挂整条线
        p.decide('produce', 'partial', f'{len(bad)} 镜首轮没出成，交质检环按重抽补', failed=[c.get('error') for c in bad])
    return 'completed'
