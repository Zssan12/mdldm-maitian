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


def frames(video: Path, start: float, dur: float, size: tuple[int, int] | None = None,
           fps: float = SAMPLE_FPS) -> np.ndarray:
    """返回 RGB 帧数组 (n,h,w,3)。size=None 时按原尺寸。"""
    if size is None:
        cap = cv2.VideoCapture(str(video))
        size = (int(cap.get(cv2.CAP_PROP_FRAME_WIDTH)), int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT)))
        cap.release()
    w, h = size
    cmd = ['ffmpeg', '-v', 'error', '-ss', f'{start:.3f}', '-t', f'{dur:.3f}', '-i', str(video),
           '-vf', f'fps={fps},scale={w}:{h}', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']
    raw = subprocess.run(cmd, capture_output=True, check=True).stdout
    return np.frombuffer(raw, np.uint8).reshape(-1, h, w, 3)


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
    det.setInputSize((w, h))
    _, faces = det.detect(bgr)
    if faces is None or len(faces) == 0:
        return None
    f = max(faces, key=lambda r: r[2] * r[3])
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
