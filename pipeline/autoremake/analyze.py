"""画面分析零件：取帧、人脸身份（YuNet+SFace）、表情系数（MediaPipe）、人像分割（MediaPipe）。

人脸用 OpenCV Zoo 的 YuNet 检测 + SFace 识别：两者都是 Apache-2.0 / MIT 许可，可商用；
r3-qa.md §六 指出 insightface 权重只许研究用，所以主线不用它（design.md v2 第 4 条「先用许可干净的替代」）。
"""
from __future__ import annotations

import subprocess
import threading
from pathlib import Path

import cv2
import numpy as np

MODELS = Path('/Users/xinyangzhai/agents-demo/notes/autopipe-phase1-1129/models')
FACE_LANDMARKER = Path('/Users/xinyangzhai/agents-demo/notes/remake-oss-research-1129/face_landmarker.task')
# 来源：expr_curves.py（拆解技能第 1 步表情量化）FPS=15，原片 30fps、最短镜 0.43 秒仍有 6 帧以上
SAMPLE_FPS = 15
# 表情三项：笑、嘟嘴、张嘴（r3-qa.md §五 的三项峰值差；系数名同 expr_curves.py）
EXPR_KEYS = {'smile': ('mouthSmileLeft', 'mouthSmileRight'), 'pucker': ('mouthPucker',), 'jaw': ('jawOpen',)}

_tls = threading.local()


_fps_cache: dict = {}


def _src_fps(video: Path) -> float:
    k = str(video)
    if k not in _fps_cache:
        r = subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=r_frame_rate',
                            '-of', 'csv=p=0', k], capture_output=True, text=True, check=True).stdout.strip()
        num, den = r.split('/')
        _fps_cache[k] = int(num) / int(den)
    return _fps_cache[k]


def ffprobe_duration(video: Path) -> float:
    r = subprocess.run(['ffprobe', '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', str(video)],
                       capture_output=True, text=True, check=True)
    return float(r.stdout.strip())


def frames(video: Path, start: float, dur: float, size: tuple[int, int] | None = None,
           fps: float = SAMPLE_FPS) -> np.ndarray:
    """返回 RGB 帧数组 (n,h,w,3)，按帧号精确取 [start, start+dur) 里的源帧，再按 fps 等间隔抽。
    不用「-ss 跳转 + fps 滤镜」：实测它在镜头边界差一帧还重复首帧（s03 取到 141,141,…,156，应为 140…155），
    每镜首尾会混进相邻镜头的画面。size=None 时按原尺寸。"""
    if size is None:
        cap = cv2.VideoCapture(str(video))
        size = (int(cap.get(cv2.CAP_PROP_FRAME_WIDTH)), int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT)))
        cap.release()
    w, h = size
    sf = _src_fps(video)
    a = int(round(start * sf))
    b = max(a + 1, int(round((start + dur) * sf)))  # 不含 b
    cmd = ['ffmpeg', '-v', 'error', '-i', str(video),
           '-vf', f"select=between(n\\,{a}\\,{b - 1}),scale={w}:{h}", '-fps_mode', 'passthrough',
           '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']
    raw = subprocess.run(cmd, capture_output=True, check=True).stdout
    allf = np.frombuffer(raw, np.uint8).reshape(-1, h, w, 3)
    if not len(allf):
        return allf
    n_out = max(1, int(round((b - a) * fps / sf)))
    idx = np.minimum((np.arange(n_out) * sf / fps).round().astype(int), len(allf) - 1)
    return allf[idx]


# 来源：OpenCV Zoo YuNet 官方示例的输入尺寸 320×320
DET_LONG = 320


def _face_models():
    if not hasattr(_tls, 'det'):
        _tls.det = cv2.FaceDetectorYN.create(str(MODELS / 'face_detection_yunet_2023mar.onnx'), '', (320, 320))
        _tls.rec = cv2.FaceRecognizerSF.create(str(MODELS / 'face_recognition_sface_2021dec.onnx'), '')
    return _tls.det, _tls.rec


def face_embed(rgb: np.ndarray):
    """最大一张脸的 SFace 特征；没脸返回 None。"""
    det, rec = _face_models()
    bgr = cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR)
    h, w = bgr.shape[:2]
    # YuNet 在缩到长边 DET_LONG 的图上检：原尺寸检时占满画面的大脸超出它最大锚框、检不到（s10 Muse 原片 1248 高 15/45 帧、缩到 320 后 40/45）
    k = min(1.0, DET_LONG / max(h, w))
    small = cv2.resize(bgr, (max(1, int(w * k)), max(1, int(h * k)))) if k < 1 else bgr
    det.setInputSize((small.shape[1], small.shape[0]))
    _, faces = det.detect(small)
    if faces is None or len(faces) == 0:
        return None
    f = max(faces, key=lambda r: r[2] * r[3]).copy()
    f[:14] /= k  # 框和五个关键点映射回原图，在原图上对齐裁脸
    crop = rec.alignCrop(bgr, f)
    return rec.feature(crop)


def face_cos(a, b) -> float:
    _, rec = _face_models()
    return float(rec.match(a, b, cv2.FaceRecognizerSF_FR_COSINE))


def image_embed(path: Path):
    rgb = cv2.cvtColor(cv2.imread(str(path)), cv2.COLOR_BGR2RGB)
    return face_embed(rgb)


def _landmarker():
    if not hasattr(_tls, 'lm'):
        import mediapipe as mp
        from mediapipe.tasks.python import BaseOptions, vision
        _tls.mp = mp
        _tls.lm = vision.FaceLandmarker.create_from_options(vision.FaceLandmarkerOptions(
            base_options=BaseOptions(model_asset_path=str(FACE_LANDMARKER)),
            output_face_blendshapes=True, num_faces=1))
    return _tls.mp, _tls.lm


def expr_series(rgbs: np.ndarray) -> list[dict | None]:
    """逐帧表情三项（0–1），检不到脸的帧为 None。"""
    mp, lm = _landmarker()
    out = []
    for fr in rgbs:
        r = lm.detect(mp.Image(image_format=mp.ImageFormat.SRGB, data=np.ascontiguousarray(fr)))
        if not r.face_blendshapes:
            out.append(None)
            continue
        bs = {c.category_name: c.score for c in r.face_blendshapes[0]}
        out.append({k: float(np.mean([bs.get(n, 0.0) for n in names])) for k, names in EXPR_KEYS.items()})
    return out


def peaks(series: list[dict | None]) -> dict | None:
    got = [s for s in series if s]
    if not got:
        return None
    return {k: round(max(s[k] for s in got), 3) for k in EXPR_KEYS}


def peak_diff(a: dict | None, b: dict | None) -> dict | None:
    if not a or not b:
        return None
    return {k: round(abs(a[k] - b[k]), 3) for k in EXPR_KEYS}


# 动作尺：MediaPipe Pose Landmarker（Apache-2.0，Google 官方 pose_landmarker_full.task）。
# 黑猫 17 镜实测：手部关键点模型（hand_landmarker）在原片的鱼眼/抠像画面上常检不到手（s06、s13 原片有手 0/5 帧），
# 姿态模型的手腕可见度和指尖位置更稳，所以只用姿态模型
POSE_MODEL = MODELS / 'pose_landmarker_full.task'
# 来源：黑猫实测，原片 s15 双手点颊时手腕可见度 0.97–1.0、成片站姿垂手 ≤0.1；s17 手在下颌两侧 0.6–0.9。取中间 0.5
HAND_VIS = 0.5
# 指尖到鼻尖距离 / 两眼外角距离：原片 s15 点颊 1.2–1.9、s17 手托下颌 1.5–2.3、s14 手掌伸向镜头（不在脸边）4–5、s02 双手不入画 ≥2.6
HAND_FACE_DIST = 2.0  # 来源：上一行黑猫实测，取点颊/托下颌和不在脸边之间的 2.0
# 姿态关键点号（MediaPipe Pose 33 点）：鼻 0、左右眼外角 2/5，左右手腕 15/16 及其小指、食指、拇指 17–22
_HANDS = ((15, (15, 17, 19, 21)), (16, (16, 18, 20, 22)))


def _pose():
    if not hasattr(_tls, 'pose'):
        import mediapipe as mp
        from mediapipe.tasks.python import BaseOptions, vision
        _tls.mp = mp
        _tls.pose = vision.PoseLandmarker.create_from_options(vision.PoseLandmarkerOptions(
            base_options=BaseOptions(model_asset_path=str(POSE_MODEL)), num_poses=1))
    return _tls.mp, _tls.pose


def hands_at_face(rgbs: np.ndarray) -> list[int | None]:
    """逐帧数有几只手在脸边（0/1/2）：手腕看得见、指尖离鼻尖不到 HAND_FACE_DIST 个眼距；检不到人的帧为 None。"""
    mp, pose = _pose()
    out: list[int | None] = []
    for fr in rgbs:
        r = pose.detect(mp.Image(image_format=mp.ImageFormat.SRGB, data=np.ascontiguousarray(fr)))
        if not r.pose_landmarks:
            out.append(None)
            continue
        h, w = fr.shape[:2]
        L = np.array([[p.x * w, p.y * h, p.visibility] for p in r.pose_landmarks[0]])
        eye = float(np.linalg.norm(L[2, :2] - L[5, :2])) or 1e-6
        out.append(sum(1 for wr, tips in _HANDS if L[wr, 2] >= HAND_VIS
                       and min(np.linalg.norm(L[t, :2] - L[0, :2]) for t in tips) / eye <= HAND_FACE_DIST))
    return out


# 来源：同 plan.NEED_FACE「过半帧检得到才算」：原片这镜过半帧检得到人，动作尺才量
POSE_SEEN = 0.5
# 原片 s15 双手点颊占检到人的帧 4/8、s17 单手在下颌 3/4；s06 原片只 1/4 帧检到手在下巴（模型漏检），不该据此要求成片
HAND_FRAC = 0.3  # 来源：上一行黑猫实测，一个手势至少占这镜约三成时间才算这镜的动作


def hands_level(series: list[int | None]) -> int | None:
    """这镜「几只手在脸边」：最多的 k，使至少 HAND_FRAC 的检到人帧里有 ≥k 只手在脸边；检到人的帧不过半返回 None（不量）。"""
    seen = [x for x in series if x is not None]
    if not series or len(seen) < POSE_SEEN * len(series):
        return None
    return max((k for k in (1, 2) if sum(x >= k for x in seen) >= HAND_FRAC * len(seen)), default=0)


_orig_hands: dict = {}


def orig_hands(video: Path, start: float, dur: float) -> list[int | None]:
    """原片这一镜逐帧（SAMPLE_FPS）手在脸边的只数，按原片自己的宽高比、半分辨率量（眼距归一，和成片分辨率无关）。"""
    k = (str(video), round(start, 3), round(dur, 3))
    if k not in _orig_hands:
        cap = cv2.VideoCapture(str(video))
        w, h = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH)) // 2, int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT)) // 2
        cap.release()
        _orig_hands[k] = hands_at_face(frames(video, start, dur, (w, h)))
    return _orig_hands[k]


def _segmenter():
    if not hasattr(_tls, 'seg'):
        import mediapipe as mp
        from mediapipe.tasks.python import BaseOptions, vision
        _tls.mp = mp
        _tls.seg = vision.ImageSegmenter.create_from_options(vision.ImageSegmenterOptions(
            base_options=BaseOptions(model_asset_path=str(MODELS / 'selfie_multiclass_256x256.tflite')),
            output_confidence_masks=True, output_category_mask=False))
    return _tls.mp, _tls.seg


def person_alpha(rgb: np.ndarray) -> np.ndarray:
    """人像 alpha（0–1 浮点，原尺寸）。selfie_multiclass 第 0 类是背景。"""
    mp, seg = _segmenter()
    r = seg.segment(mp.Image(image_format=mp.ImageFormat.SRGB, data=np.ascontiguousarray(rgb)))
    bg = np.squeeze(r.confidence_masks[0].numpy_view())
    a = 1.0 - bg
    h, w = rgb.shape[:2]
    if a.shape != (h, w):
        a = cv2.resize(a, (w, h), interpolation=cv2.INTER_LINEAR)
    return np.clip(a, 0.0, 1.0)


def person_mask(rgb: np.ndarray) -> np.ndarray:
    """人物二值掩码：分割前景（背景置信度 < 0.5）里只留含皮肤最多的那个连通块。
    背景置信度在纯白底上也只有 ~0.92（实测 Muse 白底帧 alpha 底噪 0.083），软 alpha 直接用会把整块底框贴上去，所以取二值。
    选含皮肤（selfie_multiclass 第 2 类身体皮肤、第 3 类脸）最多的块，免得把原片的黑猫贴纸当人物。"""
    mp, seg = _segmenter()
    r = seg.segment(mp.Image(image_format=mp.ImageFormat.SRGB, data=np.ascontiguousarray(rgb)))
    cm = [np.squeeze(m.numpy_view()) for m in r.confidence_masks]
    h, w = rgb.shape[:2]
    if cm[0].shape != (h, w):
        cm = [cv2.resize(m, (w, h), interpolation=cv2.INTER_LINEAR) for m in cm]
    fg = (cm[0] < 0.5).astype(np.uint8)  # 0.5：背景置信度过半算背景
    skin = (cm[2] + cm[3]) > 0.5
    k, lab = cv2.connectedComponents(fg)
    if k <= 1:
        return np.zeros((h, w), bool)
    scores = [(int(skin[lab == j].sum()), int((lab == j).sum()), j) for j in range(1, k)]
    best = max(scores)[2]
    return lab == best


def components(rgb: np.ndarray) -> tuple[np.ndarray, list[list[int]]]:
    """(人物掩码, 其余前景连通块的 [x,y,w,h,面积])，给原片图层用。"""
    pm = person_mask(rgb)
    mp, seg = _segmenter()
    r = seg.segment(mp.Image(image_format=mp.ImageFormat.SRGB, data=np.ascontiguousarray(rgb)))
    bg = np.squeeze(r.confidence_masks[0].numpy_view())
    h, w = rgb.shape[:2]
    if bg.shape != (h, w):
        bg = cv2.resize(bg, (w, h), interpolation=cv2.INTER_LINEAR)
    other = ((bg < 0.5) & ~pm).astype(np.uint8)  # 0.5 同上
    k, lab, st, _ = cv2.connectedComponentsWithStats(other)
    return pm, [st[j].tolist() for j in range(1, k)]


# ---- 合成用的图层（合成 v5）----
# 来源：原片背景实测 253（四角取样），留 18 的余量当「白」；黑猫和人物最亮处都远低于它
WHITE_MIN = 235
# 来源：Muse 白底片实测背景是 218–238 的浅灰带渐变（四个镜头四角取样）；皮肤三通道差 >20，灰底 <10
KEY_MIN, KEY_SAT = 185, 18


def fg_white(rgb: np.ndarray) -> np.ndarray:
    """白底上的前景（任一通道低于 WHITE_MIN）。原片和成片都是纯白底，用它量图层。"""
    return rgb.min(2) < WHITE_MIN


# 来源：r2 实测 Muse 照「鱼眼」提示词出的片四角带黑色圆形暗角，把白底和画面四边隔开；白底整片占画面 30% 以上，
# 人物内部的白（领线、袜口）单块都在 1% 以下，取 5% 区分「大片白底」和「人物身上的白」
BG_MIN_AREA = 0.05


# 来源：实测 s15 c13 第 24 帧白领线把头和身子隔开 4 像素（1280 高）
SEAM_PX = 4


def key_person(rgb: np.ndarray) -> tuple[np.ndarray, list[int]]:
    """Muse 白底人物抠像：浅灰低饱和像素里，和画面四边连通的、或者整片够大的是背景，其余是人物。
    返回 (最大前景块掩码, 其余前景块面积列表)；含画面角的小块是镜头暗角，不算碎块。
    白领线、白袜这类人物内部的白不和四边连通、面积也小，不会被抠掉。"""
    b = rgb.astype(np.int16)
    mn = b.min(2)
    cand = ((mn > KEY_MIN) & (b.max(2) - mn < KEY_SAT)).astype(np.uint8)
    k0, lab, st0, _ = cv2.connectedComponentsWithStats(cand, connectivity=4)
    border = set(np.unique(np.concatenate([lab[0], lab[-1], lab[:, 0], lab[:, -1]]))) - {0}
    big = {j for j in range(1, k0) if st0[j][4] >= BG_MIN_AREA * cand.size}
    fg = (~np.isin(lab, list(border | big))).astype(np.uint8)
    fg = cv2.morphologyEx(fg, cv2.MORPH_OPEN, np.ones((3, 3), np.uint8))
    k, lab, st, _ = cv2.connectedComponentsWithStats(fg)
    if k <= 1:
        return np.zeros(fg.shape, bool), []
    h, w = fg.shape
    # 暗角：含画面角、又不到 BG_MIN_AREA 的小块（实测四角暗角各 0.3–0.5%）；大脸特写人物本身会占住画面角，不能算暗角
    corners = {j for j in {lab[0, 0], lab[0, w - 1], lab[h - 1, 0], lab[h - 1, w - 1]} - {0}
               if st[j][4] < BG_MIN_AREA * fg.size}
    order = sorted(range(1, k), key=lambda j: -st[j][4])
    order = [j for j in order if j not in corners] or order
    # 白领线、白袜这类白色衣饰横贯到人物外沿时会和白底连成一片，把人切成几块（s15 c13 头和身子隔着领线 4 像素）：
    # 离主块不超过 SEAM_PX 的块是同一个人，并进来；离得远的才是碎块
    main = (lab == order[0]).astype(np.uint8)
    near = cv2.dilate(main, np.ones((2 * SEAM_PX + 1, 2 * SEAM_PX + 1), np.uint8)).astype(bool)
    keep = [j for j in order[1:] if (near & (lab == j)).any()]
    person = np.isin(lab, [order[0], *keep])
    return person, [int(st[j][4]) for j in order[1:] if j not in keep]


# 来源：实测黑猫原片 11 帧（正脸、背影、正顶小人、鞋底各镜）：人物块里亮度 >90 的像素占 0.12–0.44（皮肤、白领线、衣服纹理），
# 黑猫块 0.03–0.15（只有黄眼睛）；加上 deeplab 人物像素占比和块占画面比例（鞋底那镜亮像素只有 0.12，但块占画面 0.34），
# 每帧人物块都是三项和最高的那块；没人的帧（s01 尾部只剩小猫）最高分 <0.25
DETAIL_V, PERSON_SCORE_MIN = 90, 0.25
# 来源：deeplab_v3（PASCAL VOC 21 类）里 15 是 person
VOC_PERSON = 15


def _deeplab():
    if not hasattr(_tls, 'dl'):
        import mediapipe as mp
        from mediapipe.tasks.python import BaseOptions, vision
        _tls.mp = mp
        _tls.dl = vision.ImageSegmenter.create_from_options(vision.ImageSegmenterOptions(
            base_options=BaseOptions(model_asset_path=str(MODELS / 'deeplab_v3.tflite')),
            output_category_mask=True, output_confidence_masks=False))
    return _tls.mp, _tls.dl


def orig_person_region(rgb: np.ndarray, grow: int) -> np.ndarray:
    return person_component(rgb, grow)[0]


def person_component(rgb: np.ndarray, grow: int) -> tuple[np.ndarray, np.ndarray, int]:
    """原片人物所在的前景块（白底上的连通块整块，外扩 grow 像素盖住抗锯齿浅边）。
    背影、正顶小人、鞋底这些镜分割模型认不出人（实测 deeplab 和 selfie 都判 0），所以按「块里细节多不多」认：
    黑猫贴纸几乎全黑，人物有皮肤、白领线、衣服纹理。没人的帧返回空。"""
    mp, dl = _deeplab()
    h, w = rgb.shape[:2]
    cat = np.squeeze(dl.segment(mp.Image(image_format=mp.ImageFormat.SRGB, data=np.ascontiguousarray(rgb))).category_mask.numpy_view())
    if cat.shape != (h, w):
        cat = cv2.resize(cat, (w, h), interpolation=cv2.INTER_NEAREST)
    v = rgb.max(2)
    k, lab, st, _ = cv2.connectedComponentsWithStats(fg_white(rgb).astype(np.uint8))
    best, best_s = None, PERSON_SCORE_MIN
    for j in range(1, k):
        if st[j][4] < FRAG_MIN_AREA * h * w:
            continue
        r = lab == j
        s = float((v[r] > DETAIL_V).mean() + (cat[r] == VOC_PERSON).mean() + st[j][4] / (h * w))
        if s > best_s:
            best, best_s = j, s
    if best is None:
        return np.zeros((h, w), bool), lab, 0
    return cv2.dilate((lab == best).astype(np.uint8), np.ones((grow, grow), np.uint8)) > 0, lab, best


# 来源：拆解环 MIN_BLOB（composite_shot.py 实测原片最小一只猫约占画面 0.3%，小于 0.2% 的是碎块）
FRAG_MIN_AREA = 0.002
