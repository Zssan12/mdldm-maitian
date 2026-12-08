"""环 6 发布：成片接 z家 发布主链（发布素材.md → make-publish.mjs → publish.json → hub plan），r4-publish.md §5–8。

- 标题、正文、话题由 Muse 按原片标题、全片基调和复盘经验清单最上面几期的「下次怎么改」写（环 7 回流到这里）；
- 封面取成片里人脸分最高的那一镜中间一帧，裁 3:4；
- 国内平台发布前留人工确认：没在 z家 点「确认发布」就停在 awaiting_human；点了才 hub plan 登记进发布队列，
  之后照 z家 原有流程填表，国内平台最后一下仍由人在平台上点（config.manual）。
- 发布失败只改发布状态，不动上游产物（r4 §8）。
"""
from __future__ import annotations

import json
import os
import re
import shutil
import sqlite3
import subprocess
from pathlib import Path

import cv2

from . import analyze as A
from . import hq
from . import qa as Q
from .breakdown import ask_muse
from .core import Project, file_sha, now, read_json, run, write_json

HUB = Path(__file__).resolve().parents[2]  # 麦田仓库根（pipeline/ 在仓库里）
# 来源：src/review.mjs LESSONS_PATH 的默认位置；z家 配了 MAITIAN_LESSONS 就跟它
LESSONS = Path(os.environ.get('MAITIAN_LESSONS') or HUB / 'data' / 'review-lessons.md')
# 来源：沿用 src/breakdown.mjs LESSONS_MAX = 3000，复盘经验只带最上面几期
LESSONS_MAX = 3000
# 来源：maitian-publish 技能的发布素材模板只写国内两家起步：抖音、小红书都吃 3:4 竖封面（make-publish.mjs pick('4x3','3x4') / pick('3x4')）
DEFAULT_PLATFORMS = ('douyin', 'xhs')
SECTION = {'douyin': '五、抖音', 'xhs': '四、小红书'}


def hub_db() -> Path:
    return Path(os.environ.get('MAITIAN_DB') or HUB / 'data' / 'hub.db')


# 分组开没开某平台由 z家 自己判断（groups.mjs applyGroupToPlatforms：号在账号表里关了就 skip），这里直接调它，不另抄一份规则
GROUP_JS = """
import fs from 'node:fs';
import { applyGroupToPlatforms } from './src/groups.mjs';
const [cfgPath, group, ...bases] = process.argv.slice(1);
const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
const out = applyGroupToPlatforms(cfg, Object.fromEntries(bases.map(b => [b, {}])), group);
console.log(JSON.stringify(Object.entries(out).filter(([, v]) => !v.skip).map(([k]) => k.split('@')[0])));
"""


def group_platforms(group: str) -> list[str]:
    """矩阵分组只开了部分平台时，只发这个分组开着的平台（用户 11-29 21:20「有的账号可能不准备走多平台 我要能选择开启一些平台」）。"""
    cfgp = Path(os.environ.get('MAITIAN_CONFIG') or HUB / 'config.json')
    on = json.loads(node('--input-type=module', '-e', GROUP_JS, str(cfgp), group, *SECTION))
    return [k for k in SECTION if k in on]


def node(*args: str) -> str:
    return run(['node', *args], cwd=HUB).stdout


def cover(p: Project, final: Path, out: Path) -> Path:
    """成片里人脸余弦最高的采用镜，取它在成片里的中间一帧，按脸居中裁 3:4。"""
    qa = read_json(p.a('qa_report.json'))
    plan = read_json(p.a('production_plan.json'))
    best = max(((sid, (r.get('scores', {}).get(r.get('adopted'), {}) or {}).get('face_cos') or -1)
                for sid, r in qa['shots'].items()), key=lambda x: x[1])
    sh = plan['shots'][best[0]]
    fr = A.frames(final, (sh['start'] + sh['end']) / 2, 0.05)[0]
    h, w = fr.shape[:2]
    cw = min(w, int(h * 3 / 4))
    ch = int(cw * 4 / 3)
    y0 = max(0, (h - ch) // 3)  # 竖屏人物多在中上部，上面留 1/3
    x0 = (w - cw) // 2
    out.parent.mkdir(parents=True, exist_ok=True)
    cv2.imwrite(str(out), cv2.cvtColor(fr[y0:y0 + ch, x0:x0 + cw], cv2.COLOR_RGB2BGR))
    return out


def write_copy(p: Project, platforms: list[str]) -> dict:
    brief = read_json(p.a('research_brief.json'))
    bd = read_json(p.a('breakdown.json'))
    plan = read_json(p.a('production_plan.json'))
    ch = plan.get('character') or {}
    anchor = str(ch.get('face_anchor') or '').strip()
    wardrobe = str(ch.get('wardrobe') or '').strip()
    char_desc = '；'.join(x for x in (
        f"复刻版人物设定：{anchor}" if anchor else '',
        f"服装：{wardrobe}" if wardrobe else '',
    ) if x)
    lessons = LESSONS.read_text(encoding='utf-8')[:LESSONS_MAX] if LESSONS.is_file() else ''
    prompt = (f"我们照一条爆款短视频复刻了一条（人物换成我们自己的角色，镜头和节奏照原片）。原片标题：《{brief.get('title', '')}》，"
              f"作者 {brief.get('owner', '')}；全片基调：{bd.get('tone', '')}。\n"
              + (f"{char_desc}。" if char_desc else '')
              + "文案和话题要按这个设定写，不要把原片角色的猫耳、水手服安到新版人物上；黑猫只是画面里的贴纸层。\n"
              + (f"我们最近几期复盘的「下次怎么改」，标题和话题照着调：\n{lessons}\n" if lessons else '')
              + "给它写发布文案：标题不抄原片、不超过 20 个字、有钩子；正文一两句口语；话题 3–5 个（不带 #）。"
              "只输出 JSON，不要别的字：" + json.dumps({k: {'title': '', 'body': '', 'topics': []} for k in platforms}, ensure_ascii=False))
    txt = ask_muse(prompt, [])
    m = re.search(r'\{.*\}', txt, re.S)
    if not m:
        raise RuntimeError(f'Muse 没回文案 JSON：{txt[:200]}')
    got = json.loads(m.group(0))
    return {k: {'title': str(got.get(k, {}).get('title', '')).strip(), 'body': str(got.get(k, {}).get('body', '')).strip(),
                'topics': [str(t).strip().lstrip('#') for t in got.get(k, {}).get('topics', []) if str(t).strip()]}
            for k in platforms}


def material_md(name: str, copy: dict) -> str:
    out = [f'# {name}', '']
    for k in ('xhs', 'douyin'):
        if k in copy:
            c = copy[k]
            out += [f'## {SECTION[k]}', '', '**标题：**', c['title'], '', '**正文：**', c['body'], ' '.join('#' + t for t in c['topics']), '']
    return '\n'.join(out)


def episode_by_dir(d: Path) -> str | None:
    if not hub_db().is_file():
        return None
    con = sqlite3.connect(f'file:{hub_db()}?mode=ro', uri=True)
    try:
        row = con.execute('SELECT id FROM episodes WHERE dir=?', (str(d),)).fetchone()
    finally:
        con.close()
    return row[0] if row else None


def run_stage(p: Project, *, mode: str | None = None) -> str:
    del mode  # 发布门禁一律按终版标准拦截未过检/回退镜头
    bad = Q.gate_failures(p)
    if bad:
        return (f"awaiting_human:质检门禁拦停（{','.join(bad)} 未过或为回退候选），"
                "初版预览仅供确认方向，请切 --mode final 精修过检后再进入发布")
    rr = read_json(p.a('render_report.json'))
    final = Path(rr['final'])
    cfg = p.cfg.get('publish') or {}
    group = cfg.get('group')
    platforms = list(cfg.get('platforms') or (group_platforms(group) if group else DEFAULT_PLATFORMS))
    if not platforms:
        raise RuntimeError(f'矩阵分组 {group} 里抖音、小红书都关着，没有能发的平台')
    # 工程目录名就是 z家 里这一期的 id（make-publish.mjs id: basename(dir)），按项目名取，各任务不撞
    d = p.root / f"publish-{p.cfg['name']}"
    plan = read_json(p.a('publish_plan.json'), {}) or {}
    fsha = file_sha(final)
    # 成片没变就沿用已经生成、你可能已经看过的文案和封面，不重写；只换了分组（平台是原来的子集）也沿用，只重出发布工程
    fresh = plan.get('final_sha') != fsha or not set(platforms) <= set(plan.get('copy') or {}) or not (d / 'publish.json').is_file()
    if fresh or plan.get('group') != group or plan.get('platforms') != platforms:
        d.mkdir(parents=True, exist_ok=True)
        if fresh:
            run(['ffmpeg', '-v', 'error', '-y', '-i', final, '-c', 'copy', '-movflags', '+faststart', d / '成片.mp4'])
            cv = cover(p, final, d / '封面' / 'cover-3x4.png')
            copy = write_copy(p, platforms)
        else:
            cv, copy = Path(plan['cover']), {k: plan['copy'][k] for k in platforms}
        name = copy[platforms[0]]['title'] or p.cfg.get('name')
        (d / '发布素材.md').write_text(material_md(name, copy), encoding='utf-8')
        node('src/make-publish.mjs', str(d / '发布素材.md'), str(d), *(['--group', group] if group else []))
        pj = read_json(d / 'publish.json')
        plan = {'schema': 'autoremake.publish_plan.v1', 'final': str(final), 'final_sha': fsha, 'dir': str(d),
                'platforms': platforms, 'group': group, 'copy': copy, 'cover': str(cv), 'episode_id': pj.get('id'),
                'status': 'awaiting_confirm', 'made_at': now() if fresh else plan['made_at']}
        write_json(p.a('publish_plan.json'), plan)
        if fresh:
            p.decide('publish', 'copy', 'Muse 按原片标题、基调和复盘经验写文案', copy=copy)
    log = read_json(p.a('publish_log.json'), {'schema': 'autoremake.publish_log.v1', 'entries': []})
    confirm = read_json(p.a('publish_confirm.json'))
    # 发到哪个号由人选：没选分组就不往默认号发（用户 11-30「这个复刻会发在哪个号上 怎么不显示」）
    if not group:
        return 'awaiting_human:成片、标题、封面都备好了，等你在 z家 选发到哪个分组再点「确认发布」'
    # 确认绑这一版成片、这一版文案和这个分组（z家 确认时记下当时选的分组）：换了任何一样都要重新确认
    if not confirm or confirm.get('final_sha') != fsha or confirm.get('made_at') != plan.get('made_at') or confirm.get('group') != group:
        return 'awaiting_human:成片、标题、封面都备好了，等你在 z家 点「确认发布」'
    ep = episode_by_dir(d)
    if not ep:
        # 先出 1080 高清终版、留一份上云，发布工程里的成片换成高清版，再登记（用户 11-30「他得先渲染成 1080才能发布 还有就是留一个1080上云」）
        try:
            rep = hq.ensure(p, final, Path(plan['cover']), lambda t: p.set_stage('publish', 'running', note=t))
        except Exception as e:
            log['entries'].append({'time': now(), 'action': 'hq', 'ok': False, 'error': str(e)[-400:]})
            write_json(p.a('publish_log.json'), log)
            return f'failed:出 1080 高清或上云失败：{str(e)[-200:]}'
        if file_sha(d / '成片.mp4') != rep['hq_sha']:
            shutil.copyfile(rep['hq'], d / '成片.mp4')
        log['entries'].append({'time': now(), 'action': 'hq', 'ok': True, 'size': rep['size'], 'cloud': rep['cloud']})
        try:
            out = node('src/hub.mjs', 'plan', str(d))
        except RuntimeError as e:
            log['entries'].append({'time': now(), 'action': 'plan', 'ok': False, 'error': str(e)[-400:]})
            write_json(p.a('publish_log.json'), log)
            return f'failed:登记发布队列失败：{str(e)[-200:]}'
        ep = episode_by_dir(d)
        log['entries'].append({'time': now(), 'action': 'plan', 'ok': bool(ep), 'out': out.strip()[-400:], 'confirmed_by': confirm.get('by')})
    log['episode_id'] = ep
    write_json(p.a('publish_log.json'), log)
    plan.update(status='queued', episode_id=ep)
    write_json(p.a('publish_plan.json'), plan)
    return 'completed:已进发布队列（z家 第 ' + str(ep) + ' 期），国内平台填完停在平台上等你点发布'
