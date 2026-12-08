"""环 3 生产：production_plan.json → 每镜候选（Muse 首帧 → Muse 视频 → 取段 → 合成），记到 asset_manifest.json。

- Muse 每单都带提交单过闸门（muse_order.py，muse-submit-order-gate）：提交单 assets/muse_order.json 由本环按生产单生成。
- 候选全部保留在 assets/shots/<镜号>/cNN/，只在 qa_report 里记采用了哪个（design.md v2 第 1 条）。
- 逐镜 spec_hash：生产单里某一镜改了，只有那一镜出新候选。
"""
from __future__ import annotations

import math
import shutil
import subprocess
import sys
import threading
import time
from collections.abc import Callable
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from pathlib import Path

import cv2
import numpy as np

from . import analyze as A
from . import lockface
from .core import MUSE_DIR, Project, read_json, write_json
from .plan import shot_spec_hash

_mlock = threading.Lock()
_slot_lock = threading.Lock()
# gflow 共用同一个本机 Chrome 资料夹；并发启动会在取 context cookie seed 时互相踩掉，Flow 提交在本进程内串行，Muse 出图仍可并行
_flow_lock = threading.Lock()
# 来源：compile_timeline.py 输出默认 crf 18（r2-demo 黑猫占位片和人工版逐字节一致时用的设置）
CRF = 18
# 来源：preview 模式单镜等 Muse 槽位上限（秒），超时触发回退已有候选、不阻塞整批预览合片
PREVIEW_SLOT_WAIT_S = 120
# 来源：preview 模式单镜生图/生视频轮询超时上限（秒），取 muse_local_client.py IMAGE_POLL_TIMEOUT(300)/VIDEO_POLL_TIMEOUT(600) 的减半兜底
PREVIEW_IMAGE_POLL_S = 180
PREVIEW_VIDEO_POLL_S = 300
# 来源：工作目录 AGENTS.md「Flow（omni-1.2-flash，不省积分）做多角色/复杂叙事/精确动作」
FLOW_MODEL = 'omni-1.2-flash'
# 来源：gflow video i2v --help 实测约束（omni-1.2-flash 最短 3 秒、纯 i2v 上限 15 秒、带 --end-frame 上限 10 秒）
FLOW_MIN_DUR_S, FLOW_MAX_I2V_S, FLOW_MAX_FLF_S = 3, 15, 10
FLOW_LEASE_WAIT_S = 300
# 来源：实测 remake-22 跨 SSH 隧道上传 2.2MB 参考图至 MuseBridge 耗时超 30s，需放宽单次 HTTP 超时
MUSE_HTTP_TIMEOUT_S = 120
# 来源：GET /health 实测跨 SSH 隧道偶发耗时 9.3s（超出 muse_local_client.health 5s），只读健康检查重试上限
MUSE_HEALTH_RETRIES = 3
# 来源：实测 remake-22 跨 SSH 隧道轮询 GET /v1/images/generations/{id} 偶发瞬断（15:41:18/16:27:13），只读状态轮询重试上限
MUSE_POLL_RETRIES = 8


class MuseSlotTimeoutError(TimeoutError):
    """Muse 槽位等待超过 preview 模式上限，触发单镜回退而不是阻塞整批合片。"""


def _muse():
    sys.path.insert(0, MUSE_DIR)
    import muse_local_client as mlc
    if getattr(mlc, 'HTTP_TIMEOUT', 0) < MUSE_HTTP_TIMEOUT_S:
        mlc.HTTP_TIMEOUT = MUSE_HTTP_TIMEOUT_S
    return mlc


def _is_muse_infra_error(e: Exception) -> bool:
    """MuseBridge 服务或共用浏览器掉线是生产线暂停，不是镜头质量问题；错误码和文案照 MuseBridge tasks.json 04:47 实测。"""
    text = str(e)
    code = getattr(e, 'code', '') or ''
    category = getattr(e, 'category', '') or ''
    if category in ('network', 'rate_limit') or code in ('local_service_unavailable', 'timeout', 'internal_error', 'order_rejected', 'order_missing'):
        return True
    return any(x in text for x in (
        '当前没有可用 Muse 账号槽位', 'muse.ai 页面加载或网关就绪超时', 'ERR_CONNECTION_CLOSED',
        'MCP socket', 'MCPError', 'ccbag-browser MCP socket unavailable'))


def _is_muse_slot_or_timeout_error(e: Exception) -> bool:
    """单镜卡槽或超时类异常：在 preview 模式下允许自动回退已有候选，不拖死整批方向预览。"""
    if isinstance(e, (MuseSlotTimeoutError, TimeoutError)):
        return True
    text = str(e)
    code = getattr(e, 'code', '') or ''
    category = getattr(e, 'category', '') or ''
    if category in ('timeout', 'rate_limit') or code in ('timeout', 'poll_timeout', 'local_timeout', 'queue_full'):
        return True
    return any(x in text for x in (
        '当前没有可用 Muse 账号槽位', '等待 Muse 槽位超过', 'muse.ai 页面加载或网关就绪超时'))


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
    ch_plan = plan.get('character') or {}
    order_ch = {k: str(ch_plan.get(k) or '') for k in ('face_ref', 'turnaround', 'face_anchor')}
    aspect_ratio = str(plan.get('aspect_ratio') or p.cfg['muse']['aspect_ratio'])
    scene_locks = plan.get('scene_locks') or {}
    with _mlock:
        o = read_json(path) or {
            'project': p.cfg['name'], 'aspect_ratio': aspect_ratio, 'seconds': p.cfg['muse']['seconds'],
            'character': order_ch,
            'remake': {'original_video': read_json(p.a('breakdown.json'))['source']['video'],
                       'breakdown': str(p.a('breakdown.md'))},
            'forbidden_words': plan['forbidden_words'], 'post_overlays': [], 'shots': {}}
        # 人物参考跟着生产单走：换了锁脸参考图（例如改用无表情双图），闸门要按新图核
        o['aspect_ratio'] = aspect_ratio
        o['character'] = order_ch
        o['forbidden_words'] = plan['forbidden_words']
        o['scene_locks'] = scene_locks
        if scene_locks:
            o['shots'] = {
                k: v for k, v in (o.get('shots') or {}).items()
                if isinstance(v, dict)
                and (v.get('scene') in scene_locks if not isinstance(v.get('scene'), dict) else True)
                and v.get('prompt_file') and Path(v['prompt_file']).is_file()
            }
        o['shots'][key] = entry
        write_json(path, o)
    return path


def _health_with_retry(c, mlc) -> dict:
    """GET /health 是只读接口；跨 SSH 隧道偶发超时（5s）时重查，避免误判为提交失败。"""
    for attempt in range(MUSE_HEALTH_RETRIES):
        try:
            return c.health()
        except Exception as e:
            if getattr(e, 'code', '') == 'local_timeout' and attempt + 1 < MUSE_HEALTH_RETRIES:
                time.sleep(mlc.POLL_INTERVAL_SECONDS)
                continue
            raise


def _submit(p: Project, c, key: str, fn, slot_wait_timeout: float | None = None, **kw) -> dict:
    """MuseBridge 排队满了（别的频道也在用）就等有空位再交，不当成生成失败。
    空位看 /health 的 queued_or_running < max_queued（MuseBridge server.py MAX_QUEUED_TASKS）；
    本进程一次只放一个线程去交，交上了才放下一个；被别的频道抢先撞满（queue_full）就接着等；
    若传了 slot_wait_timeout 且超时仍无空位，则抛出 MuseSlotTimeoutError 供 preview 模式回退。"""
    mlc = _muse()
    waited = False
    deadline = (time.monotonic() + float(slot_wait_timeout)) if slot_wait_timeout is not None else None
    with _slot_lock:
        while True:
            h = _health_with_retry(c, mlc)
            if h.get('queued_or_running', 0) < h.get('max_queued', 0):
                try:
                    return fn(**kw)
                except mlc.LocalMuseError as e:
                    if getattr(e, 'code', '') != 'queue_full':
                        raise
            if deadline is not None and time.monotonic() >= deadline:
                raise MuseSlotTimeoutError(
                    f"{key} 等待 Muse 槽位超过 {float(slot_wait_timeout):.0f}s"
                    f"（排队 {h.get('queued_or_running')}/{h.get('max_queued')}）"
                )
            if not waited:
                p.event('muse.wait_slot', key=key, queued=h.get('queued_or_running'), max=h.get('max_queued'))
                waited = True
            time.sleep(mlc.POLL_INTERVAL_SECONDS)  # 沿用 muse_local_client 轮询间隔


def _muse_job(p: Project, plan: dict, kind: str, key: str, prompt: str, refs: list[Path], shot: dict,
              out: Path, first_frame: Path | None = None, *,
              slot_wait_timeout: float | None = None, poll_timeout: float | None = None) -> Path:
    mlc = _muse()
    pf = out.with_suffix('.prompt.txt')
    pf.write_text(prompt, encoding='utf-8')
    entry = {'kind': kind, 'character': bool(shot.get('has_person', True)), 'prompt_file': str(pf), 'references': [str(r) for r in refs],
             'camera': shot['camera'], 'expression': shot['expression'], 'action': shot['action'],
             'orig_shot': shot['orig_shot']}
    if shot.get('scene'):
        entry['scene'] = shot['scene']
    if kind == 'video':
        entry['state'] = shot.get('state')
        entry['lip_sync'] = shot.get('lip_sync')
    if first_frame:
        entry['first_frame'] = str(first_frame)
    order = _order_entry(p, plan, key, entry)
    c = mlc.LocalMuseClient()
    # MuseBridge 支持 x-muse-slot 指定号位（server.py _parse_slot_param）；2–5 号日本节点 04:58 实测 TLS 全断时项目可临时锁 1 号
    if p.cfg['muse'].get('slot'):
        c.session.headers['X-Muse-Slot'] = str(p.cfg['muse']['slot'])
    task_file = out.with_suffix('.task.json')
    aspect_ratio = str(plan.get('aspect_ratio') or p.cfg['muse']['aspect_ratio'])
    try:
        if task_file.is_file():  # 上次交过、没等到结果就断了：接着等同一个任务，不重交
            t = read_json(task_file)
            p.event('muse.resume', key=key, media=kind, task=t.get('id'))
        else:
            common = dict(prompt=prompt, references=refs, aspect_ratio=aspect_ratio,
                          session_key=f"autoremake-{p.cfg['name']}-{key}", new_thread=True, order=order, shot=key)
            if kind == 'image':
                t = _submit(p, c, key, c.create_image_task, slot_wait_timeout=slot_wait_timeout, **common)
            else:
                t = _submit(p, c, key, c.create_video_task, slot_wait_timeout=slot_wait_timeout,
                            seconds=p.cfg['muse']['seconds'], **common)
            write_json(task_file, t)
            p.event('muse.submit', key=key, media=kind, task=t.get('id'))
        poll_kw = {'timeout': poll_timeout} if poll_timeout is not None else {}
        for attempt in range(MUSE_POLL_RETRIES):
            try:
                st = c.poll_task(kind, t['id'], **poll_kw)
                break
            except mlc.LocalMuseError as e:
                if getattr(e, 'code', '') in ('local_service_unavailable', 'local_timeout') and attempt + 1 < MUSE_POLL_RETRIES:
                    time.sleep(mlc.POLL_INTERVAL_SECONDS)
                    continue
                raise
        url = (st.get('result') or {}).get('url') or st.get('url')
        for attempt in range(MUSE_POLL_RETRIES):
            try:
                c.download_media(url, out)
                break
            except mlc.LocalMuseError as e:
                if getattr(e, 'code', '') in ('local_service_unavailable', 'local_timeout') and attempt + 1 < MUSE_POLL_RETRIES:
                    time.sleep(mlc.POLL_INTERVAL_SECONDS)
                    continue
                raise
        p.event('muse.done', key=key, media=kind, file=str(out))
        return out
    finally:
        c.close()


def hands_miss(raw_hands: list[int | None], target: list[int | None], i: int) -> float | None:
    """从 Muse 片第 i 帧起和原片这镜逐帧对齐，原片手在脸边的帧里平均少了几只手（多了不算：漏检的原片会把多出的手误算成错）。"""
    d = [max(0, t - (raw_hands[i + j] or 0)) for j, t in enumerate(target) if t and i + j < len(raw_hands)]
    return sum(d) / len(d) if d else None


def pick_window(raw: Path, shot: dict, video: Path, face_min: float | None = None) -> float:
    """在 10 秒 Muse 片里挑和原片这镜最接近的一段：
    先比动作（原片手在脸边的帧，Muse 片同一相对时刻也要有，s15 双手点颊在 Muse 片第 2–3 秒才做，从头取只取到入画），
    再比表情（三项峰值差的最大值最小）；有正脸目标时用片头人脸锁住候选窗，避开 Muse 片后半段身份漂移；
    两样目标都没有就照旧：该有正脸的从第一次出脸处，没正脸的从头取。"""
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
        anchor, embs = None, []
        if shot.get('need_face') and face_min is not None and len(meta):
            for fr in meta[:A.SAMPLE_FPS]:
                anchor = A.face_embed(fr)
                if anchor is not None:
                    break
            if anchor is not None:
                embs = [A.face_embed(fr) for fr in meta]

        def win_face(i: int) -> float | None:
            if not embs:
                return None
            cs = [A.face_cos(anchor, e) for e in embs[i:i + n_win] if e is not None]
            return float(np.median(cs)) if cs else 0.0

        rows = []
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
            rows.append((i, (round(v_act, 2), v_expr), win_face(i)))
        same_face = [r for r in rows if r[2] is None or r[2] >= face_min]
        rows = same_face or rows
        best, best_i = None, 0
        for i, v, _ in rows:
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
    base_vf = f"crop='min(iw,ih*{W}/{H})':'min(ih,iw*{H}/{W})',scale={W}:{H},fps={o['fps']},setsar=1"
    # 首尾帧插值路由（flow_first_last）生成的原片把首帧→尾帧铺满整条 [0, raw_dur]；
    # 若目标拍长更短（如 1.5s < Flow 最短 3s），必须整段变速缩进拍长以保住首尾帧，不能硬截断丢掉尾帧
    if shot.get('route') == 'flow_first_last' and offset == 0.0:
        raw_dur = A.ffprobe_duration(raw)
        if raw_dur > shot['dur'] + 0.05:
            scale_pts = shot['dur'] / raw_dur
            vf = f"setpts={scale_pts:.6f}*PTS,{base_vf}"
            subprocess.run(['ffmpeg', '-v', 'error', '-y', '-i', str(raw), '-t', f"{shot['dur']:.3f}",
                            '-vf', vf, '-an', '-c:v', 'libx264', '-crf', str(CRF), '-pix_fmt', 'yuv420p', str(out)], check=True)
            return out
    subprocess.run(['ffmpeg', '-v', 'error', '-y', '-ss', f'{offset:.3f}', '-t', f"{shot['dur']:.3f}", '-i', str(raw),
                    '-vf', base_vf, '-an', '-c:v', 'libx264', '-crf', str(CRF), '-pix_fmt', 'yuv420p', str(out)], check=True)
    return out


def _flow_job(p: Project, plan: dict, key: str, prompt: str, first_frame: Path,
              end_frame: Path | None, dur_s: float, out: Path) -> Path:
    gflow = shutil.which('gflow')
    if not gflow:
        raise RuntimeError('gflow 命令不可用，无法执行 Flow 路由')
    pf = out.with_suffix('.prompt.txt')
    pf.write_text(prompt, encoding='utf-8')
    max_d = FLOW_MAX_FLF_S if end_frame is not None else FLOW_MAX_I2V_S
    flow_dur = max(FLOW_MIN_DUR_S, min(max_d, math.ceil(float(dur_s))))
    aspect = str(plan.get('aspect_ratio') or (p.cfg.get('muse') or {}).get('aspect_ratio') or '9:16')
    if aspect not in ('9:16', '16:9'):
        aspect = '9:16'
    cmd = [
        gflow, '--lease-wait', str(FLOW_LEASE_WAIT_S),
        'video', 'i2v',
        '--initial-frame', str(first_frame),
        '--model', FLOW_MODEL,
        '--duration', str(flow_dur),
        '--aspect', aspect,
        '--out-file', str(out),
        '--json',
    ]
    if end_frame is not None:
        cmd.extend(['--end-frame', str(end_frame)])
    cmd.append(prompt)
    p.event('flow.submit', key=key, model=FLOW_MODEL, duration=flow_dur, has_end_frame=bool(end_frame))
    with _flow_lock:
        r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode != 0 or not out.is_file():
        detail = '\n'.join(x.strip() for x in (r.stdout, r.stderr) if x and x.strip())
        raise RuntimeError(f"gflow 失败 rc={r.returncode}: {detail[-800:]}")
    p.event('flow.done', key=key, file=str(out))
    return out


def _shared_prev_end_kf(p: Project, plan: dict, shot: dict) -> Path | None:
    prev_id = shot.get('shared_prev_kf_from')
    if not prev_id:
        return None
    for c in reversed(manifest(p)['shots'].get(prev_id, {}).get('candidates', [])):
        ek = c.get('end_kf')
        if c.get('status') in ('ok', 'running') and ek and Path(ek).is_file():
            return Path(ek)
    return None


def _prev_tail_video(p: Project, prev_id: str) -> Path | None:
    """找上一段已出片的视频文件（优先最新 ok 候选的 clip/raw，其次 preview 回退候选）。"""
    cands = manifest(p)['shots'].get(prev_id, {}).get('candidates', [])
    for c in reversed(cands):
        if c.get('status') == 'ok':
            for k in ('clip', 'raw'):
                vp = c.get(k)
                if vp and Path(vp).is_file():
                    return Path(vp)
    for c in reversed(cands):
        if c.get('timeout_fallback') and c.get('fallback_id'):
            fb = next((x for x in reversed(cands) if x.get('id') == c['fallback_id']), None)
            if fb:
                for k in ('clip', 'raw'):
                    vp = fb.get(k)
                    if vp and Path(vp).is_file():
                        return Path(vp)
    return None


def _enforce_produce_rules(p: Project, plan: dict) -> None:
    """生产前硬门禁（#2056）：拦住人物描述被改写、同地点未接尾帧、非全身定妆照、单段超长。"""
    ch_cfg = p.cfg.get('character') or {}
    probs = lockface.check_plan(plan, ch_cfg)
    if probs:
        raise lockface.LockRuleError('；'.join(probs))
    if any(bool(s.get('has_person')) for s in (plan.get('shots') or {}).values()):
        turnaround = str(ch_cfg.get('turnaround') or '').strip()
        if not turnaround or not Path(turnaround).is_file():
            raise lockface.LockRuleError('缺少全身定妆照参考图（character.turnaround）')
        fb = lockface.fullbody(Path(turnaround))
        if not fb.get('ok'):
            raise lockface.LockRuleError(f"参考图不是全身定妆照：{fb.get('detail')}")


def _muse_timeouts(p: Project, mode: str) -> tuple[float | None, float | None, float | None]:
    muse_cfg = p.cfg.get('muse') or {}
    if mode == 'preview':
        return (
            muse_cfg.get('preview_slot_wait_seconds', PREVIEW_SLOT_WAIT_S),
            muse_cfg.get('preview_image_timeout_seconds', PREVIEW_IMAGE_POLL_S),
            muse_cfg.get('preview_video_timeout_seconds', PREVIEW_VIDEO_POLL_S),
        )
    return (
        muse_cfg.get('slot_wait_seconds'),
        muse_cfg.get('image_timeout_seconds'),
        muse_cfg.get('video_timeout_seconds'),
    )


def _reusable_same_spec_frame(cands: list[dict], field: str, spec: str) -> Path | None:
    """同规格旧候选若已落盘且带 Muse 出处记录（仅后续视频阶段失败），可直接复用首/尾帧免重复出图。"""
    from .core import MUSE_DIR
    if MUSE_DIR not in sys.path:
        sys.path.insert(0, MUSE_DIR)
    import muse_order
    for c in reversed(cands):
        if c.get('spec_hash') != spec:
            continue
        p_str = c.get(field)
        if not p_str:
            p_str = str(Path(c['raw']).parent / ('end_kf.png' if field == 'end_kf' else 'kf.png')) if c.get('raw') else ''
        if p_str:
            fp = Path(p_str)
            if fp.is_file() and muse_order.is_muse_output(fp):
                return fp
    return None


def _prior_flow_rejected(cands: list[dict], spec: str) -> bool:
    return any(
        c.get('spec_hash') == spec and c.get('status') == 'failed'
        and ('PUBLIC_ERROR_UNSAFE_GENERATION' in str(c.get('error') or '')
             or 'MEDIA_GENERATION_STATUS_FAILED' in str(c.get('error') or ''))
        for c in cands
    )


def _copy_with_provenance(src: Path, dst: Path) -> Path:
    dst.parent.mkdir(parents=True, exist_ok=True)
    dst.write_bytes(src.read_bytes())
    prov = src.with_name(src.name + '.muse.json')
    if prov.is_file():
        dst.with_name(dst.name + '.muse.json').write_bytes(prov.read_bytes())
    return dst


def generate(p: Project, plan: dict, sid: str, note: str = '', reuse_kf: Path | None = None, *,
             mode: str | None = None, on_kf_ready: Callable[[], None] | None = None,
             shot_override: dict | None = None) -> dict:
    """出一个新候选。note 是质检给的修正（写进提示词）；reuse_kf 给了就不重出首帧（表情问题只重出视频）。"""
    _enforce_produce_rules(p, plan)
    eff_mode = mode or p.delivery_mode
    shot = shot_override or plan['shots'][sid]
    spec = shot_spec_hash(plan, sid)
    char_block = lockface.character_block(p.cfg.get('character') or {})
    slot_wait_timeout, img_timeout, vid_timeout = _muse_timeouts(p, eff_mode)
    with _mlock:
        cands = manifest(p)['shots'].get(sid, {}).get('candidates', [])
    failed_for_spec = [c for c in cands if c.get('spec_hash') == spec and c.get('status') == 'failed']
    if shot_override is None and not shot.get('lockface_degraded') and len(failed_for_spec) >= lockface.LOCK_MAX_FAILS:
        shot = lockface.degrade_shot(shot, p.cfg.get('character') or {}, ['continuous_failures'])
        p.decide('produce', 'lockface_degrade',
                 f'{sid} 同规格已失败 {len(failed_for_spec)} 次，换写法并退到中近景小动作', shot=sid)
    # 上次进程断在半路（running 或断连/超时且已有 .task.json）的同规格候选接着做，Muse 任务按 .task.json 续等不重交
    def _resumable(c: dict) -> bool:
        if c['spec_hash'] != spec:
            return False
        if c['status'] == 'running':
            return True
        if c['status'] == 'failed' and any(k in str(c.get('error') or '') for k in ('未启动或无法连接', '请求超时')):
            cd = p.assets / 'shots' / sid / c['id']
            return any((cd / f).is_file() for f in ('kf.task.json', 'end_kf.task.json', 'raw.task.json'))
        return False

    stale = [c for c in cands if not note and reuse_kf is None and _resumable(c)]
    cid = stale[-1]['id'] if stale else f'c{len(cands) + 1:02d}'
    d = p.assets / 'shots' / sid / cid
    d.mkdir(parents=True, exist_ok=True)
    cand = {'id': cid, 'spec_hash': spec, 'status': 'running', 'note': note, 'route': shot['route'],
            'composite_ver': COMPOSITE_VER}
    if shot.get('lockface_degraded'):
        cand['lockface_degraded'] = True
    _update_manifest(p, sid, cand, spec)
    kf_signaled = False

    def _signal_kf() -> None:
        nonlocal kf_signaled
        if not kf_signaled:
            kf_signaled = True
            if on_kf_ready is not None:
                on_kf_ready()

    try:
        if shot['route'] == 'graphics':
            _signal_kf()
            cand['clip'] = str(composite(plan, shot, None, 0.0, d / 'shot.mp4'))
            cand['window'] = None
        else:
            ch = plan.get('character') or {}
            face_ref = str(ch.get('face_ref') or '').strip()
            turnaround = str(ch.get('turnaround') or '').strip()
            extra = f'修正：{note}。' if note else ''
            has_person = bool(shot.get('has_person', True))
            extra_refs = [Path(x).expanduser() for x in shot.get('extra_refs') or []]
            kf_refs = ([Path(x) for x in (face_ref, turnaround) if x] if has_person else []) + extra_refs
            kf = reuse_kf
            prev_tail_id = shot.get('kf_from_prev_tail')
            if prev_tail_id:
                if kf is None:
                    prev_vid = _prev_tail_video(p, prev_tail_id)
                    if prev_vid is None:
                        raise lockface.LockRuleError(f'{sid} 同地点连续段必须取 {prev_tail_id} 的尾帧当首帧，但 {prev_tail_id} 尚无可用成片')
                    kf = lockface.tail_frame(prev_vid, d / 'kf.png')
            else:
                if kf is None and not note:
                    shared_kf = _shared_prev_end_kf(p, plan, shot)
                    if shared_kf is not None:
                        kf = _copy_with_provenance(shared_kf, d / 'kf.png')
                if kf is None and not note:
                    cached_kf = _reusable_same_spec_frame(cands, 'kf', spec)
                    if cached_kf is None:
                        # 也检查同规格旧候选目录里的 kf.png（上次在 _flow_job 阶段失败时尚未写 cand['kf']）
                        for c in reversed(cands):
                            cand_kf = p.assets / 'shots' / sid / c['id'] / 'kf.png'
                            if c.get('spec_hash') == spec and cand_kf.is_file():
                                from .core import MUSE_DIR
                                if MUSE_DIR not in sys.path:
                                    sys.path.insert(0, MUSE_DIR)
                                import muse_order
                                if muse_order.is_muse_output(cand_kf):
                                    cached_kf = cand_kf
                                    break
                    if cached_kf is not None:
                        kf = _copy_with_provenance(cached_kf, d / 'kf.png')
                if kf is None:
                    kf_prompt = shot['kf_prompt'] + extra
                    if has_person:
                        lockface.check_prompt(kf_prompt, char_block, f'{sid}.kf_prompt')
                    kf = _muse_job(p, plan, 'image', f'kf_{sid}_{cid}', kf_prompt,
                                   kf_refs, shot, d / 'kf.png',
                                   slot_wait_timeout=slot_wait_timeout, poll_timeout=img_timeout)
            end_kf = None
            if shot['route'] == 'flow_first_last' and shot.get('end_kf_prompt'):
                if not note:
                    for c in reversed(cands):
                        cand_ekf = p.assets / 'shots' / sid / c['id'] / 'end_kf.png'
                        if c.get('spec_hash') == spec and cand_ekf.is_file():
                            from .core import MUSE_DIR
                            if MUSE_DIR not in sys.path:
                                sys.path.insert(0, MUSE_DIR)
                            import muse_order
                            if muse_order.is_muse_output(cand_ekf):
                                end_kf = _copy_with_provenance(cand_ekf, d / 'end_kf.png')
                                break
                if end_kf is None:
                    ekf_prompt = shot['end_kf_prompt'] + extra
                    if has_person:
                        lockface.check_prompt(ekf_prompt, char_block, f'{sid}.end_kf_prompt')
                    end_kf = _muse_job(p, plan, 'image', f'ekf_{sid}_{cid}', ekf_prompt,
                                       [kf] + kf_refs, shot, d / 'end_kf.png',
                                       slot_wait_timeout=slot_wait_timeout, poll_timeout=img_timeout)
                cand['end_kf'] = str(end_kf)
                # 尾帧落盘后立即记入 manifest 并唤醒后续共享边界的镜头，不必等本镜视频出完
                _update_manifest(p, sid, cand, spec)
                _signal_kf()
            else:
                _signal_kf()
            vid_prompt = shot['video_prompt'] + extra
            if has_person:
                lockface.check_prompt(vid_prompt, char_block, f'{sid}.video_prompt')
            if shot['route'] in ('flow_first_last', 'flow_i2v'):
                use_muse_fallback = False
                if not note and _prior_flow_rejected(cands, spec):
                    use_muse_fallback = True
                    p.decide('produce', 'flow_fallback_muse',
                             f'{sid} 同规格上次被 Flow 审核拦截，本轮直接改走 Muse 生视频', shot=sid)
                else:
                    try:
                        raw = _flow_job(p, plan, f'v_{sid}_{cid}', vid_prompt,
                                        kf, end_kf, shot['dur'], d / 'raw.mp4')
                        off = 0.0 if end_kf is not None else pick_window(raw, shot, Path(plan['source_video']), p.cfg['qa'].get('face_min'))
                    except RuntimeError as fe:
                        err_txt = str(fe)
                        if 'PUBLIC_ERROR_UNSAFE_GENERATION' in err_txt or 'MEDIA_GENERATION_STATUS_FAILED' in err_txt:
                            use_muse_fallback = True
                            p.decide('produce', 'flow_fallback_muse',
                                     f'{sid} Flow 生成被拒，自动回退 Muse 生视频不卡整片', shot=sid, error=err_txt[:300])
                        else:
                            raise
                if use_muse_fallback:
                    vid_refs = ([kf] + ([Path(face_ref)] if face_ref else []) if has_person else [kf]) + extra_refs
                    raw = _muse_job(p, plan, 'video', f'v_{sid}_{cid}', vid_prompt,
                                    vid_refs, shot, d / 'raw.mp4', first_frame=kf,
                                    slot_wait_timeout=slot_wait_timeout, poll_timeout=vid_timeout)
                    off = pick_window(raw, shot, Path(plan['source_video']), p.cfg['qa'].get('face_min'))
            else:
                vid_refs = ([kf] + ([Path(face_ref)] if face_ref else []) if has_person else [kf]) + extra_refs
                raw = _muse_job(p, plan, 'video', f'v_{sid}_{cid}', vid_prompt,
                                vid_refs, shot, d / 'raw.mp4', first_frame=kf,
                                slot_wait_timeout=slot_wait_timeout, poll_timeout=vid_timeout)
                off = pick_window(raw, shot, Path(plan['source_video']), p.cfg['qa'].get('face_min'))
            cand.update(kf=str(kf), raw=str(raw), window=off)
            if end_kf is not None:
                cand['end_kf'] = str(end_kf)
            if shot['route'] == 'muse_cutout_composite':
                cand['clip'] = str(composite(plan, shot, raw, off, d / 'shot.mp4'))
            else:
                cand['clip'] = str(cut_full(plan, shot, raw, off, d / 'shot.mp4'))
        cand['status'] = 'ok'
    except lockface.LockRuleError:
        cand['status'] = 'failed'
        _update_manifest(p, sid, cand, spec)
        raise
    except Exception as e:
        cand['status'] = 'failed'
        cand['error'] = f'{type(e).__name__}: {str(e)[:400]}'
        if eff_mode == 'preview' and _is_muse_slot_or_timeout_error(e):
            fb = fallback_candidate(p, plan, sid)
            cand['timeout_fallback'] = bool(fb)
            if fb:
                cand['fallback_id'] = fb['id']
            _update_manifest(p, sid, cand, spec)
            p.event('produce.candidate', shot=sid, cand=cid, status=cand['status'], error=cand.get('error'))
            if fb:
                p.decide('produce', 'timeout_fallback',
                         f"{sid} preview 卡槽/超时，自动回退已有候选 {fb['id']} 不阻塞合片",
                         shot=sid, fallback=fb['id'], error=cand['error'])
                p.event('produce.fallback', shot=sid, cand=cid, fallback=fb['id'],
                        same_spec=fb.get('spec_hash') == spec)
            else:
                p.decide('produce', 'timeout_skip', f'{sid} preview 卡槽/超时且无已有候选，跳过不阻塞其余镜头',
                         shot=sid, error=cand['error'])
                p.event('produce.timeout_skip', shot=sid, cand=cid, error=cand['error'])
            return cand
        if _is_muse_infra_error(e):
            _update_manifest(p, sid, cand, spec)
            p.event('produce.candidate', shot=sid, cand=cid, status=cand['status'], error=cand.get('error'))
            raise
    finally:
        _signal_kf()
    _update_manifest(p, sid, cand, spec)
    p.event('produce.candidate', shot=sid, cand=cid, status=cand['status'], error=cand.get('error'))
    return cand


def current(p: Project, plan: dict, sid: str) -> list[dict]:
    spec = shot_spec_hash(plan, sid)
    return [c for c in manifest(p)['shots'].get(sid, {}).get('candidates', []) if c['spec_hash'] == spec]


def fallback_candidate(p: Project, plan: dict, sid: str) -> dict | None:
    """单镜卡槽/超时后，按最新优先回退到已有可播候选（优先同 spec_hash，其次历史 spec_hash）。"""
    spec = shot_spec_hash(plan, sid)
    cands = manifest(p)['shots'].get(sid, {}).get('candidates', [])
    usable = [c for c in reversed(cands)
              if c.get('status') == 'ok' and c.get('clip') and Path(c['clip']).is_file()]
    for c in usable:
        if c.get('spec_hash') == spec:
            return c
    return usable[0] if usable else None


def get_candidate(p: Project, plan: dict, sid: str, cid: str | None) -> dict | None:
    """按候选 id 查找候选记录（先查当前 spec_hash，再查历史 spec_hash 以支持回退候选）。"""
    if not cid:
        return None
    for c in current(p, plan, sid):
        if c.get('id') == cid:
            return c
    for c in reversed(manifest(p)['shots'].get(sid, {}).get('candidates', [])):
        if c.get('id') == cid:
            return c
    return None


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
                cand['window'] = pick_window(Path(cand['raw']), shot, Path(plan['source_video']), p.cfg['qa'].get('face_min'))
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


def _run_shots_parallel(p: Project, plan: dict, todo: list[str], eff_mode: str, workers: int) -> list[dict]:
    """按依赖并发排镜：独立镜（换地点/开头）立即并行；同地点连续段等上一段出完视频再抽尾帧当首帧。"""
    if workers <= 1:
        return [generate(p, plan, sid, mode=eff_mode) for sid in todo]
    todo_set = set(todo)
    kf_ready = {sid: threading.Event() for sid in todo}
    video_ready = {sid: threading.Event() for sid in todo}
    cond = threading.Condition()
    remaining = list(todo)
    pending: dict = {}
    out: list[dict] = []

    def _wake() -> None:
        with cond:
            cond.notify_all()

    def _dep_ready(sid: str) -> bool:
        s = plan['shots'][sid]
        tail_dep = s.get('kf_from_prev_tail')
        if tail_dep and tail_dep in todo_set:
            return video_ready[tail_dep].is_set()
        kf_dep = s.get('shared_prev_kf_from')
        if kf_dep and kf_dep in todo_set:
            return kf_ready[kf_dep].is_set()
        return True

    with ThreadPoolExecutor(max_workers=workers) as ex:
        try:
            with cond:
                while remaining or pending:
                    for fut in [f for f in list(pending) if f.done()]:
                        done_sid = pending.pop(fut)
                        video_ready[done_sid].set()
                        out.append(fut.result())
                    while len(pending) < workers and remaining:
                        idx = next((i for i, sid in enumerate(remaining) if _dep_ready(sid)), None)
                        if idx is None:
                            if not pending:
                                idx = 0
                            else:
                                break
                        sid = remaining.pop(idx)
                        fut = ex.submit(
                            generate, p, plan, sid, mode=eff_mode,
                            on_kf_ready=lambda s=sid: (kf_ready[s].set(), _wake()),
                        )
                        fut.add_done_callback(lambda _f, s=sid: (video_ready[s].set(), _wake()))
                        pending[fut] = sid
                    if not remaining and not pending:
                        break
                    cond.wait(timeout=1.0)
            return out
        except BaseException:
            for fut in pending:
                fut.cancel()
            raise


def run_stage(p: Project, *, mode: str | None = None) -> str:
    eff_mode = mode or p.delivery_mode
    plan = read_json(p.a('production_plan.json'))
    _enforce_produce_rules(p, plan)
    # 合成方法升级：已出的 Muse 片重做合成（含上一版合成判失败的），不重新生成
    old = [(sid, c) for sid in plan['shots'] for c in current(p, plan, sid)
           if c.get('composite_ver') != COMPOSITE_VER and c.get('raw') and Path(c['raw']).is_file()
           and (c['status'] == 'ok' or str(c.get('error', '')).startswith('CompositeReject'))]
    with ThreadPoolExecutor(max_workers=p.cfg['muse']['concurrency']) as ex:
        list(ex.map(lambda x: recomposite(p, plan, *x), old))
    todo = [sid for sid in plan['shots'] if not any(c['status'] == 'ok' for c in current(p, plan, sid))]
    p.event('produce.todo', mode=eff_mode, shots=todo, skipped=[s for s in plan['shots'] if s not in todo])
    res = _run_shots_parallel(p, plan, todo, eff_mode, p.cfg['muse']['concurrency'])
    bad = [c for c in res if c['status'] != 'ok']
    if bad:
        # 失败的镜在质检环里按模式处理（preview 回退已有候选/标红；final 按重抽补），这里不硬挂整条线
        p.decide('produce', 'partial', f'{len(bad)} 镜首轮没出成（mode={eff_mode}），交质检环处理',
                 mode=eff_mode, failed=[c.get('error') for c in bad])
    return 'completed'
