"""环 3 生产：production_plan.json → 每镜候选（Muse 首帧 → Muse 视频 → 取段 → 合成），记到 asset_manifest.json。

- Muse 每单都带提交单过闸门（muse_order.py，muse-submit-order-gate）：提交单 assets/muse_order.json 由本环按生产单生成。
- 候选全部保留在 assets/shots/<镜号>/cNN/，只在 qa_report 里记采用了哪个（design.md v2 第 1 条）。
- 逐镜 spec_hash：生产单里某一镜改了，只有那一镜出新候选。
"""
from __future__ import annotations

import subprocess
import sys
import threading
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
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


def _is_muse_infra_error(e: Exception) -> bool:
    """MuseBridge 服务或共用浏览器掉线是生产线暂停，不是镜头质量问题；错误码和文案照 MuseBridge tasks.json 04:47 实测。"""
    text = str(e)
    code = getattr(e, 'code', '') or ''
    category = getattr(e, 'category', '') or ''
    if category in ('network', 'rate_limit') or code in ('local_service_unavailable', 'timeout', 'internal_error'):
        return True
    return any(x in text for x in (
        '当前没有可用 Muse 账号槽位', 'muse.ai 页面加载或网关就绪超时', 'ERR_CONNECTION_CLOSED',
        'MCP socket', 'MCPError', 'ccbag-browser MCP socket unavailable'))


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
        # 人物参考跟着生产单走：换了锁脸参考图（例如改用无表情双图），闸门要按新图核
        o['character'] = {k: plan['character'][k] for k in ('face_ref', 'turnaround', 'face_anchor')}
        o['forbidden_words'] = plan['forbidden_words']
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
    # MuseBridge 支持 x-muse-slot 指定号位（server.py _parse_slot_param）；2–5 号日本节点 04:58 实测 TLS 全断时项目可临时锁 1 号
    if p.cfg['muse'].get('slot'):
        c.session.headers['X-Muse-Slot'] = str(p.cfg['muse']['slot'])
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


def hands_miss(raw_hands: list[int | None], target: list[int | None], i: int) -> float | None:
    """从 Muse 片第 i 帧起和原片这镜逐帧对齐，原片手在脸边的帧里平均少了几只手（多了不算：漏检的原片会把多出的手误算成错）。"""
    d = [max(0, t - (raw_hands[i + j] or 0)) for j, t in enumerate(target) if t and i + j < len(raw_hands)]
    return sum(d) / len(d) if d else None


def pick_window(raw: Path, shot: dict, video: Path) -> float:
    """在 10 秒 Muse 片里挑和原片这镜最接近的一段：
    先比动作（原片手在脸边的帧，Muse 片同一相对时刻也要有，s15 双手点颊在 Muse 片第 2–3 秒才做，从头取只取到入画），
    再比表情（三项峰值差的最大值最小）；两样目标都没有就照旧：该有正脸的从第一次出脸处，没正脸的从头取。"""
    # 半分辨率测表情和动作；按片子实际时长取：多取的话 frames 会拿最后一帧补齐，窗口可能落在定格的补帧上
    meta = A.frames(raw, 0, A.ffprobe_duration(raw), (360, 640))
    n_win = max(1, round(shot['dur'] * A.SAMPLE_FPS))
    ser = A.expr_series(meta)
    starts = range(0, max(1, len(ser) - n_win + 1))
    target = shot.get('expr_target')
    hands = A.orig_hands(video, shot['start'], shot['dur']) if shot.get('has_person') else []
    want_hands = bool(A.hands_level(hands))
    raw_hands = A.hands_at_face(meta) if want_hands else []
    if target or want_hands:
        best, best_i = None, 0
        for i in starts:
            v_act = hands_miss(raw_hands, hands, i) if want_hands else 0.0
            if v_act is None:
                continue
            v_expr = 0.0
            if target:
                d = A.peak_diff(A.peaks(ser[i:i + n_win]), target)
                if d is None:
                    continue
                v_expr = max(d.values())
            v = (round(v_act, 2), v_expr)
            if best is None or v < best:
                best, best_i = v, i
        return round(best_i / A.SAMPLE_FPS, 3)
    # 只有该有正脸的镜才跳到第一次出脸处；没正脸的镜（鞋底、背影、俯拍头顶）从头取——首帧就是照原片起始姿态生成的，
    # 往后跳到出脸处反而取到收尾动作（第一期 s08 鞋底镜取到了弯腰露脸那段）
    if shot.get('need_face'):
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


class CompositeReject(RuntimeError):
    """Muse 人物掩码异常（碎块、面积突变），这个候选不贴，交质检按重抽处理。"""


# 来源：拆解环 MIN_BLOB（composite_shot.py 实测原片最小一只猫约占画面 0.3%，小于 0.2% 的是碎块）
FRAG_MIN = 0.002
# 来源：实测 Muse 白底片相邻帧人物面积变化（15 镜 adopted 候选逐帧量，calib_composite.json），取最大正常值的约 2 倍
MASK_JUMP = 0.35
# 来源：原片人物块外扩 5 像素：fg_white 阈值 235 以上、253 以下的抗锯齿浅边实测 2–3 像素宽
ORIG_GROW = 5
# 来源：人物缩放取前后共 15 帧（30fps 下 0.5 秒）中位数：原片人物块偶尔和贴着的猫连成一块，面积单帧翻倍（calib 实测 s09 末帧），
# 0.5 秒窗压得住；短镜（0.4–0.5 秒）等于整镜一个比例，s01 这种 3.8 秒走近的长镜仍能跟着变大
SMOOTH = 15


def _paste(canvas: np.ndarray, rgba: np.ndarray, x: int, y: int) -> None:
    h, w = rgba.shape[:2]
    H, W = canvas.shape[:2]
    x0, y0, x1, y1 = max(0, x), max(0, y), min(W, x + w), min(H, y + h)
    if x1 <= x0 or y1 <= y0:
        return
    src = rgba[y0 - y:y1 - y, x0 - x:x1 - x]
    a = src[..., 3:4].astype(np.float32) / 255.0
    canvas[y0:y1, x0:x1] = (canvas[y0:y1, x0:x1] * (1 - a) + src[..., :3] * a).astype(np.uint8)


SEG_SIZE = 256  # 来源：selfie_multiclass_256x256 模型输入边长
COMPOSITE_VER = 11  # v11 左右/上下都被裁才铺满改按整段多数帧判；v10 取窗先对齐原片的手在脸边（s15 点颊在 Muse 片第 2–3 秒）；v9 白衣饰隔开的人物块并回主块； v8 没正脸的镜取窗从头取，合成升级时按新规则重挑窗口；v7 只有小块才算暗角（大脸特写人物占住画面角）、抠出人物过小判失败；v6 v6 抠像认大片白底（Muse 鱼眼暗角把白底和画面边隔开）、画面角的暗角块不算碎块； v5 背景直接用原片去掉原人物（猫就是原片的猫，不再按框贴 PNG）、人物按白底色键抠、掩码异常整镜判失败；v4 贴边判定留分割放大误差


def person_track(raw: Path, offset: float, dur: float, fps: float) -> list[tuple[np.ndarray, np.ndarray]]:
    """Muse 片逐帧抠人物，返回 [(rgb, 掩码)]；有碎块或面积突变就抛 CompositeReject。"""
    fr = A.frames(raw, offset, dur, fps=fps)
    res, prev = [], None
    for i, rgb in enumerate(fr):
        m, rest = A.key_person(rgb)
        area = int(m.sum())
        tot = m.size
        frags = [r for r in rest if r > FRAG_MIN * tot]
        if area < FRAG_MIN * tot:  # 抠出的人物比碎块还小，放大后就是马赛克（r2 s10 实测 18 像素被放大成灰块）
            raise CompositeReject(f'第 {i} 帧抠不到人物（只有 {area} 像素）')
        if frags:
            raise CompositeReject(f'第 {i} 帧人物掩码有 {len(frags)} 块碎块')
        if prev and abs(area - prev) / prev > MASK_JUMP:
            raise CompositeReject(f'第 {i} 帧人物面积突变 {abs(area - prev) / prev:.0%}')
        prev = area
        res.append((rgb, m))
    return res


def composite(plan: dict, shot: dict, raw: Path | None, offset: float, out: Path, video: Path | None = None) -> Path:
    """背景 = 原片这镜逐帧画面去掉原人物（原片的猫原样保留，没有方块底和半截猫）；
    Muse 人物按白底色键抠出，按原片人物的面积缩放、头顶和中心对齐原片人物，被 Muse 画面裁到的边贴住成片同一边。"""
    o = plan['output']
    W, H, fps = o['width'], o['height'], o['fps']
    orig = A.frames(Path(video or plan['source_video']), shot['start'], shot['dur'], (W, H), fps=fps)
    track = person_track(raw, offset, shot['dur'], fps) if raw else []
    layers = []
    for rgb in orig:
        reg = A.orig_person_region(rgb, ORIG_GROW) if raw else np.zeros(rgb.shape[:2], bool)
        bg = rgb.copy()
        bg[reg] = 255
        layers.append((bg, reg))
    # 每帧缩放比：原片人物面积 / Muse 人物面积，开方；前后平滑
    ks = []
    for i, (bg, reg) in enumerate(layers):
        if not track or not reg.any():
            ks.append(None)
            continue
        m = track[min(i, len(track) - 1)][1]
        ks.append(float(np.sqrt(reg.sum() / m.sum())))
    # 「两边都被 Muse 画面裁到 → 放大铺满」按整段多数帧判：这是景别（特写）的属性，不是单帧的；
    # s15 c11 取段开头她双手挥动碰到左右边 4 帧，逐帧判会把这 4 帧放大成满屏大脸
    def edge_cut(m):
        ys, xs = np.where(m)
        fh, fw = m.shape
        return xs.min() <= 1 and xs.max() >= fw - 2, ys.min() <= 1 and ys.max() >= fh - 2
    cuts = [edge_cut(m) for _, m in track]
    fill_w = bool(cuts) and sum(c[0] for c in cuts) * 2 > len(cuts)
    fill_h = bool(cuts) and sum(c[1] for c in cuts) * 2 > len(cuts)
    out_frames = []
    for i, (bg, reg) in enumerate(layers):
        canvas = bg.copy()
        if ks[i] is not None:
            win = [k for k in ks[max(0, i - SMOOTH // 2):i + SMOOTH // 2 + 1] if k is not None]
            k = float(np.median(win))
            rgb, m = track[min(i, len(track) - 1)]
            ys, xs = np.where(m)
            fh, fw = m.shape
            # Muse 人物两边都被裁（特写）：放大到能贴满成片那个方向，免得断边露在画面中间
            if fill_w and xs.min() <= 1 and xs.max() >= fw - 2:
                k = max(k, W / (xs.max() - xs.min() + 1))
            if fill_h and ys.min() <= 1 and ys.max() >= fh - 2:
                k = max(k, H / (ys.max() - ys.min() + 1))
            crop = np.dstack([rgb, m.astype(np.uint8) * 255])[ys.min():ys.max() + 1, xs.min():xs.max() + 1]
            nw, nh = max(1, int(crop.shape[1] * k)), max(1, int(crop.shape[0] * k))
            crop = cv2.resize(crop, (nw, nh), interpolation=cv2.INTER_AREA)
            crop[..., 3] = cv2.GaussianBlur(crop[..., 3], (3, 3), 0)  # 边缘一像素羽化，免得锯齿
            ry, rx = np.where(reg)
            x = int((rx.min() + rx.max()) / 2 - nw / 2)
            y = int(ry.min())
            if ys.max() >= fh - 2:  # 被 Muse 画面下边裁到：贴住成片下边
                y = H - nh
            elif ys.min() <= 1:
                y = 0
            if fill_w and xs.min() <= 1 and xs.max() >= fw - 2:
                x = int((W - nw) / 2)
            elif xs.min() <= 1:
                x = 0
            elif xs.max() >= fw - 2:
                x = W - nw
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
            off = pick_window(raw, shot, Path(plan['source_video']))
            cand.update(kf=str(kf), raw=str(raw), window=off)
            if shot['route'] == 'muse_cutout_composite':
                cand['clip'] = str(composite(plan, shot, raw, off, d / 'shot.mp4'))
            else:
                cand['clip'] = str(cut_full(plan, shot, raw, off, d / 'shot.mp4'))
        cand['status'] = 'ok'
    except Exception as e:
        cand['status'] = 'failed'
        cand['error'] = f'{type(e).__name__}: {str(e)[:400]}'
        if _is_muse_infra_error(e):
            _update_manifest(p, sid, cand, spec)
            p.event('produce.candidate', shot=sid, cand=cid, status=cand['status'], error=cand.get('error'))
            raise
    _update_manifest(p, sid, cand, spec)
    p.event('produce.candidate', shot=sid, cand=cid, status=cand['status'], error=cand.get('error'))
    return cand


def current(p: Project, plan: dict, sid: str) -> list[dict]:
    spec = shot_spec_hash(plan, sid)
    return [c for c in manifest(p)['shots'].get(sid, {}).get('candidates', []) if c['spec_hash'] == spec]


def recomposite(p: Project, plan: dict, sid: str, cand: dict) -> None:
    """合成方法升级后，用已有的 Muse 原片重做合成（不重新生成）；人物掩码异常就把这个候选判失败。"""
    shot = plan['shots'][sid]
    out = Path(cand.get('clip') or Path(cand['raw']).parent / 'shot.mp4')
    cand['clip'] = str(out)
    prev = cand['status'], cand.get('error')
    cand['status'], cand['error'] = 'ok', None
    out.parent.mkdir(parents=True, exist_ok=True)
    try:
        if shot['route'] == 'muse_cutout_composite':
            old_win = cand.get('window')
            # v10 取窗加了动作对齐，只有原片这镜有手在脸边的才可能挑出不同的窗；没变就不重贴
            if (cand.get('composite_ver') or 0) < 8 or (
                    (cand.get('composite_ver') or 0) < 10 and shot.get('has_person')
                    and A.hands_level(A.orig_hands(Path(plan['source_video']), shot['start'], shot['dur']))):
                cand['window'] = pick_window(Path(cand['raw']), shot, Path(plan['source_video']))
            if cand['window'] != old_win or (cand.get('composite_ver') or 0) < 11 or not out.is_file():
                composite(plan, shot, Path(cand['raw']), cand['window'], out)
            else:  # 窗口没变、合成方法 v11 起没变：镜头文件和上次判的结果都照旧
                cand['status'], cand['error'] = prev
        elif shot['route'] == 'graphics':
            composite(plan, shot, None, 0.0, out)
    except CompositeReject as e:
        cand['status'] = 'failed'
        cand['error'] = f'CompositeReject: {e}'
    cand['composite_ver'] = COMPOSITE_VER
    _update_manifest(p, sid, cand, cand['spec_hash'])
    p.event('produce.recomposite', shot=sid, cand=cand['id'], status=cand['status'], error=cand.get('error'))


def _run_until_error(fn, items: list, workers: int) -> list:
    """基础设施异常要立刻停产线；ThreadPoolExecutor.map 会一次预提交全部 items，不能在首批失败后还排后面的镜。"""
    if workers <= 1:
        return [fn(x) for x in items]
    out = []
    with ThreadPoolExecutor(max_workers=workers) as ex:
        pending = {}
        it = iter(items)
        try:
            while True:
                while len(pending) < workers:
                    try:
                        x = next(it)
                    except StopIteration:
                        break
                    pending[ex.submit(fn, x)] = x
                if not pending:
                    return out
                done, _ = wait(pending, return_when=FIRST_COMPLETED)
                for fut in done:
                    pending.pop(fut)
                    out.append(fut.result())
        except BaseException:
            for fut in pending:
                fut.cancel()
            raise


def run_stage(p: Project) -> str:
    plan = read_json(p.a('production_plan.json'))
    # 合成方法升级：已出的 Muse 片重做合成（含上一版合成判失败的），不重新生成
    old = [(sid, c) for sid in plan['shots'] for c in current(p, plan, sid)
           if c.get('composite_ver') != COMPOSITE_VER and c.get('raw') and Path(c['raw']).is_file()
           and (c['status'] == 'ok' or str(c.get('error', '')).startswith('CompositeReject'))]
    with ThreadPoolExecutor(max_workers=p.cfg['muse']['concurrency']) as ex:
        list(ex.map(lambda x: recomposite(p, plan, *x), old))
    todo = [sid for sid in plan['shots'] if not any(c['status'] == 'ok' for c in current(p, plan, sid))]
    p.event('produce.todo', shots=todo, skipped=[s for s in plan['shots'] if s not in todo])
    res = _run_until_error(lambda sid: generate(p, plan, sid), todo, p.cfg['muse']['concurrency'])
    bad = [c for c in res if c['status'] != 'ok']
    if bad:
        # 失败的镜在质检环里按重抽规则补（算一次重抽），这里不硬挂整条线
        p.decide('produce', 'partial', f'{len(bad)} 镜首轮没出成，交质检环按重抽补', failed=[c.get('error') for c in bad])
    return 'completed'
