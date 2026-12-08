"""开跑前预检（r1 §4、design.md v2 第 3 条）：花钱前查清依赖，结果分 passed / degraded / blocked，blocked 不开工。

本片要用的（ffmpeg、MuseBridge、模型文件、rea-video、人物参考图）缺了就 blocked；
本片用不到的（gpt-image、配音、Remotion、Colab、云盘）缺了只记 degraded。
"""
from __future__ import annotations

import json
import shutil
import urllib.request
from pathlib import Path

from . import analyze as A
from . import lockface
from .core import REA, VENV_PY, Project, now, write_json

MUSE_HEALTH = 'http://127.0.0.1:18610/health'  # MuseBridge 本机端口，沿用 muse_local_client / breakdown.mjs


def _muse() -> tuple[str, str]:
    try:
        with urllib.request.urlopen(MUSE_HEALTH, timeout=5) as r:  # 5 秒沿用 muse_local_client.health 的 timeout
            h = json.loads(r.read())
        if not h.get('ok'):
            return 'blocked', f'MuseBridge 不健康：{h}'
        return 'passed', f"号池 {h.get('driver')}，排队/在跑 {h.get('queued_or_running')}/{h.get('max_queued')}"
    except Exception as e:
        return 'blocked', f'MuseBridge 连不上：{e}'


def run_preflight(p: Project) -> dict:
    needs = set(p.cfg.get('needs') or [])
    ch = p.cfg.get('character') or {}
    checks = {}

    def put(name, ok, detail, required):
        checks[name] = {'status': 'passed' if ok else ('blocked' if required else 'degraded'), 'detail': detail}

    put('ffmpeg', bool(shutil.which('ffmpeg') and shutil.which('ffprobe')), shutil.which('ffmpeg'), True)
    st, detail = _muse()
    checks['muse'] = {'status': st if 'muse' in needs else ('degraded' if st != 'passed' else st), 'detail': detail}
    models = [A.FACE_LANDMARKER, A.MODELS / 'face_detection_yunet_2023mar.onnx',
              A.MODELS / 'face_recognition_sface_2021dec.onnx', A.MODELS / 'selfie_multiclass_256x256.tflite',
              A.MODELS / 'deeplab_v3.tflite']
    miss = [str(m) for m in models if not Path(m).is_file()]
    put('models', not miss, miss or 'YuNet/SFace/FaceLandmarker/selfie 分割/deeplab 都在', True)
    put('rea_video', Path(REA).is_file() and Path(VENV_PY).is_file(), REA, True)
    refs = [str(ch.get('face_ref') or '').strip(), str(ch.get('turnaround') or '').strip()]
    miss = [r or '(未配置参考图)' for r in refs if not r or not Path(r).is_file()]
    put('references', not miss, miss or '定稿脸、三视图都在', True)
    turnaround = str(ch.get('turnaround') or '').strip()
    if turnaround and Path(turnaround).is_file():
        fb = lockface.fullbody(Path(turnaround))
        put('fullbody_ref', bool(fb.get('ok')), fb.get('detail') or fb, True)
    else:
        put('fullbody_ref', False, '未配置或找不到全身定妆照', True)
    gen = Path('/Users/xinyangzhai/.cc-connect-maomao/data/tools/media_generation.py')
    put('gpt_image', gen.is_file(), str(gen), 'gpt_image' in needs)
    put('tts', False, '本片没有配音；配音接 Breeze/豆包放下一期', 'tts' in needs)
    put('remotion', bool(shutil.which('npx')), '包装层（字幕贴纸）用；本片用户没要贴纸', 'remotion' in needs)
    put('colab', bool(shutil.which('colab-render')), shutil.which('colab-render'), 'colab' in needs)
    put('drive', bool(shutil.which('rclone-airport')), shutil.which('rclone-airport'), 'drive' in needs)
    du = shutil.disk_usage(p.root)
    checks['disk'] = {'status': 'passed', 'detail': f'剩 {du.free / 2**30:.1f} GB（不设门槛，只记录）'}
    overall = 'blocked' if any(c['status'] == 'blocked' for c in checks.values()) else (
        'degraded' if any(c['status'] == 'degraded' for c in checks.values()) else 'passed')
    rep = {'time': now(), 'overall': overall, 'checks': checks}
    write_json(p.a('preflight.json'), rep)
    return rep
