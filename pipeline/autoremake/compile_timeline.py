#!/usr/bin/env python3
"""Compile auto-remake.timeline.v1 JSON into an MP4 with ffmpeg.

起点：agents-demo/notes/auto-remake-pipeline-1129/r2-demo/compile_timeline.py（#1503 调研 2，黑猫占位片和人工版逐字节一致）。

Scope of this demo compiler: ordered hard-cut video shots, per-shot input seek,
playback-rate adjustment, crop/scale, one music track and optional timed image overlays. The JSON file is the contract; no shot is hard-coded here.
"""
import argparse
import json
import math
import subprocess
from pathlib import Path

# 来源：JSON 秒数由人工表保留三位小数，1ms 容差只用于吸收浮点误差。
TIME_EPSILON = 0.001
# 来源：沿用 blackcat edit_v6.py，为变速镜头多取 0.08 秒余量，避免 trim 前素材不足。
INPUT_PAD_SECONDS = 0.08


def load_json(path: Path):
    return json.loads(path.read_text(encoding='utf-8'))


def resolve(base: Path, value: str) -> Path:
    p = Path(value)
    return p if p.is_absolute() else (base / p).resolve()


def fmt(x) -> str:
    if isinstance(x, int):
        return str(x)
    if isinstance(x, float):
        return f'{x:.6f}'.rstrip('0').rstrip('.')
    return str(x)


def escape_drawtext(text: str) -> str:
    return text.replace('\\', '\\\\').replace(':', '\\:').replace("'", "\\'").replace(',', '\\,')


def validate(tl):
    shots = tl['shots']
    if not shots:
        raise ValueError('timeline has no shots')
    cursor = 0.0
    for idx, shot in enumerate(shots):
        start = float(shot['start'])
        end = float(shot['end'])
        if end <= start:
            raise ValueError(f"{shot['id']}: end must be greater than start")
        if abs(start - cursor) > TIME_EPSILON:
            raise ValueError(f"{shot['id']}: gap or overlap at {start}, expected {cursor}")
        cursor = end
    duration = float(tl['output']['duration'])
    if abs(cursor - duration) > TIME_EPSILON:
        raise ValueError(f'last shot ends at {cursor}, output duration is {duration}')


def build_command(tl_path: Path, out_path: Path, include_packaging: bool = True):
    tl = load_json(tl_path)
    validate(tl)
    base = tl_path.parent
    output = tl['output']
    width = int(output['width'])
    height = int(output['height'])
    fps = int(output['fps'])
    duration = float(output['duration'])

    args = ['ffmpeg', '-y', '-loglevel', 'error']
    input_count = 0
    video_input_indexes = []
    filters = []

    for idx, shot in enumerate(tl['shots']):
        src = shot['source']
        shot_start = float(shot['start'])
        shot_end = float(shot['end'])
        shot_duration = shot_end - shot_start
        rate = float(src.get('playback_rate', 1.0))
        input_duration = shot_duration * rate + INPUT_PAD_SECONDS
        media = resolve(base, src['path'])
        args += ['-ss', fmt(float(src.get('in', 0.0))), '-t', fmt(input_duration), '-i', str(media)]
        video_input_indexes.append(input_count)
        input_count += 1

        chain = [f'[{idx}:v]setpts=(PTS-STARTPTS)/{fmt(rate)}']
        crop = (shot.get('transform') or {}).get('crop')
        if crop:
            chain.append('crop={}:{}:{}:{}'.format(fmt(crop['width']), fmt(crop['height']), crop['x'], crop['y']))
        chain.append(f'scale={width}:{height}')
        chain.append(f'fps={fps}')
        chain.append('setsar=1')
        chain.append(f'trim=duration={fmt(shot_duration)}')
        filters.append(','.join(chain) + f'[v{idx}]')

    concat_inputs = ''.join(f'[v{i}]' for i in range(len(tl['shots'])))
    filters.append(f'{concat_inputs}concat=n={len(tl["shots"])}:v=1:a=0[vcat]')
    current_video = 'vcat'

    packaging = tl.get('packaging') or {}
    sticker_overlays = packaging.get('sticker_overlays') or []
    text_overlays = packaging.get('text_overlays') or []
    if include_packaging:
        for ov_idx, ov in enumerate(sticker_overlays):
            image = resolve(base, ov['path'])
            args += ['-loop', '1', '-i', str(image)]
            image_input = input_count
            input_count += 1
            ov_width = ov.get('width')
            ov_height = ov.get('height')
            prep = f'[{image_input}:v]'
            if ov_width and ov_height:
                prep += f'scale={fmt(ov_width)}:{fmt(ov_height)},'
            prep += 'format=rgba'
            if 'opacity' in ov:
                prep += f',colorchannelmixer=aa={fmt(float(ov["opacity"]))}'
            prep += f'[ov{ov_idx}]'
            filters.append(prep)
            start = float(ov['start'])
            end = float(ov['end'])
            filters.append(
                f'[{current_video}][ov{ov_idx}]overlay={ov["x"]}:{ov["y"]}:enable=\'between(t,{fmt(start)},{fmt(end)})\'[vov{ov_idx}]'
            )
            current_video = f'vov{ov_idx}'

        if text_overlays:
            raise ValueError('text_overlays are reserved for the Remotion packaging layer; this ffmpeg build has no drawtext filter')

    music = tl['audio']['music']
    music_path = resolve(base, music['path'])
    args += ['-ss', fmt(float(music.get('in', 0.0))), '-i', str(music_path)]
    music_input = input_count
    input_count += 1

    args += [
        '-filter_complex', ';'.join(filters),
        '-map', f'[{current_video}]',
        '-map', f'{music_input}:a',
        '-c:v', output.get('video_codec', 'libx264'),
        '-crf', fmt(output.get('crf', 18)),
        '-preset', output.get('preset', 'medium'),
        '-pix_fmt', 'yuv420p',
        '-c:a', output.get('audio_codec', 'aac'),
        '-b:a', output.get('audio_bitrate', '160k'),
        '-t', fmt(duration),
        # 索引放文件头：z家 复刻页在线预览走公网入口每次请求要一两秒，索引在尾巴上要多跑一趟才能开播（11-30「预览特别卡」）
        '-movflags', '+faststart',
        str(out_path),
    ]
    return args


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('timeline')
    ap.add_argument('output')
    ap.add_argument('--no-packaging', action='store_true')
    ap.add_argument('--print-cmd', action='store_true')
    ns = ap.parse_args()
    cmd = build_command(Path(ns.timeline).resolve(), Path(ns.output).resolve(), include_packaging=not ns.no_packaging)
    if ns.print_cmd:
        print(' '.join(cmd))
    subprocess.run(cmd, check=True)
    print(Path(ns.output).resolve())


if __name__ == '__main__':
    main()
