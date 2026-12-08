"""确认发布后先出 1080 高清终版、留一份上云，发布用高清版（用户 11-30「他得先渲染成 1080才能发布 还有就是留一个1080上云」）。

- 剪辑环出的 final.mp4 跟原片同尺寸（黑猫原片 540x1080），只当预览；
- 高清版不是把预览放大：每镜用同一个 Muse 原片、同一个取段窗口，按 1080 宽重做合成（背景原片和人物都从原尺寸缩放），
  再按同一张剪辑时间线（edit_decisions.json，只换镜头文件和输出尺寸）出片，比例照原片不裁；
- 高清版、封面进云盘「素材库/成片/<题材>/<项目>/」，540 预览进 `_预览与质检/`，只用 rclone-airport；
- 绑预览成片的指纹：预览没变就不重出、不重传。
"""
from __future__ import annotations

import copy
import shutil
import subprocess
from pathlib import Path

from . import produce
from . import qa as Q
from .compile_timeline import build_command
from .core import Project, file_sha, now, read_json, run, write_json

# 来源：用户 11-30「他得先渲染成 1080才能发布」——竖屏按宽 1080 出，高按原片比例
HQ_WIDTH = 1080
# 来源：工作目录 CLAUDE.md「云盘一律用 ~/.local/bin/rclone-airport 操作 gdrive:」
RCLONE = str(Path.home() / '.local' / 'bin' / 'rclone-airport')
# 来源：第一期黑猫已有归档放在 素材库/成片/99_临时与测试/（asset-lib find 黑猫）；项目要换题材在 project.json publish.category 写六类之一
DEFAULT_CATEGORY = '99_临时与测试'


def hq_plan(plan: dict) -> dict:
    o = plan['output']
    hq = copy.deepcopy(plan)
    hq['output']['width'] = HQ_WIDTH
    hq['output']['height'] = round(o['height'] * HQ_WIDTH / o['width'] / 2) * 2   # 编码要偶数
    return hq


def render(p: Project, final: Path, note) -> Path:
    """按 1080 宽重做每镜合成，再按原时间线出片。note(text) 写进度给 z家 看。"""
    bad = Q.gate_failures(p)
    if bad:
        raise RuntimeError(f'终版高清门禁拦停：存在未过质检或回退镜头 {",".join(bad)}')
    plan = read_json(p.a('production_plan.json'))
    hq = hq_plan(plan)
    W, H = hq['output']['width'], hq['output']['height']
    tl = read_json(p.a('edit_decisions.json'))
    shots = []
    for i, s in enumerate(tl['shots'], 1):
        note(f'出 1080 高清：重做第 {i}/{len(tl["shots"])} 镜合成')
        sid, _, cid = s['source']['asset_id'].partition('/')
        c = produce.get_candidate(p, plan, sid, cid)
        if not c:
            raise RuntimeError(f'找不到镜头 {s["id"]} 的候选 {cid}')
        shot = plan['shots'][s['id']]
        out = Path(c['clip']).with_name(f'shot_{W}.mp4')
        if shot['route'] == 'muse_cutout_composite':
            produce.composite(hq, shot, Path(c['raw']), c['window'], out)
        elif shot['route'] == 'graphics':
            produce.composite(hq, shot, None, 0.0, out)
        else:
            produce.cut_full(hq, shot, Path(c['raw']), c.get('window') or 0.0, out)
        shots.append({**s, 'source': {**s['source'], 'path': str(out)}})
    tl_hq = {**tl, 'output': {**tl['output'], 'width': W, 'height': H}, 'shots': shots}
    write_json(p.a(f'edit_decisions_{W}.json'), tl_hq)
    note('出 1080 高清：按原时间线出片')
    out = final.with_name(f'final_{W}.mp4')
    lock = shutil.which('render-lock')
    subprocess.run(([lock] if lock else []) + build_command(p.a(f'edit_decisions_{W}.json'), out), check=True)
    return out


def upload(p: Project, hq: Path, final: Path, cover: Path, note) -> dict:
    cat = (p.cfg.get('publish') or {}).get('category') or DEFAULT_CATEGORY
    base = f"gdrive:素材库/成片/{cat}/自动复刻_{p.cfg['name']}"
    stamp = now()[5:16].replace('-', '').replace('T', '-').replace(':', '')   # 同 colab-render 的「月日-时分」前缀
    files = {hq: f'{base}/{stamp}-成片_{hq_size(hq)}.mp4', cover: f'{base}/{stamp}-封面{cover.suffix}',
             final: f'{base}/_预览与质检/{stamp}-预览_{hq_size(final)}.mp4'}
    for i, (src, dst) in enumerate(files.items(), 1):
        note(f'上云：{i}/{len(files)} {dst.rsplit("/", 1)[-1]}')
        run([RCLONE, 'copyto', str(src), dst])
    return {str(k): v for k, v in files.items()}


def hq_size(f: Path) -> str:
    out = run(['ffprobe', '-v', 'error', '-select_streams', 'v', '-show_entries', 'stream=width,height', '-of', 'csv=p=0:s=x', str(f)]).stdout
    return out.strip()


def ensure(p: Project, final: Path, cover: Path, note) -> dict:
    """出好并传好就直接返回记录；预览成片变了才重来。"""
    fsha = file_sha(final)
    rep = read_json(p.a('hq_report.json'), {}) or {}
    hq = Path(rep.get('hq') or final.with_name(f'final_{HQ_WIDTH}.mp4'))
    if rep.get('final_sha') != fsha or not hq.is_file() or file_sha(hq) != rep.get('hq_sha'):
        hq = render(p, final, note)
        rep = {'schema': 'autoremake.hq_report.v1', 'final_sha': fsha, 'hq': str(hq), 'hq_sha': file_sha(hq),
               'size': hq_size(hq), 'rendered_at': now()}
        write_json(p.a('hq_report.json'), rep)
    if not rep.get('cloud'):
        rep['cloud'] = upload(p, hq, final, cover, note)
        rep['uploaded_at'] = now()
        write_json(p.a('hq_report.json'), rep)
    return rep
