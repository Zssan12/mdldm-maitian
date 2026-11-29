"""环 0 选源、环 6 发布、环 7 回流：第一期只留接口和空产物（design.md v2「环 0/6/7 留接口，下一期接」）。"""
from __future__ import annotations

from pathlib import Path

from .core import Project, read_json, write_json


def source(p: Project) -> str:
    """环 0：第一期由人给原片（project.json 的 source），只登记成 research_brief.json；以后接盯梢和热点雷达自动选。"""
    src = p.cfg['source']
    video = Path(src['video'])
    if not video.is_file():
        return f'awaiting_human:原片不在 {video}，先用 watchvid 下载原片再填 project.json 的 source.video'
    write_json(p.a('research_brief.json'), {'schema': 'autoremake.research_brief.v1', 'picked_by': 'human',
                                            'url': src.get('url'), 'video': str(video), 'why': src.get('why', '')})
    return 'completed'


def publish(p: Project) -> str:
    """环 6：接 z家 发布（maitian-publish 技能 → hub plan）；国内平台保留发布前人工确认（r4）。第一期不发。"""
    r = read_json(p.a('render_report.json'))
    write_json(p.a('publish_plan.json'), {'schema': 'autoremake.publish_plan.v1', 'final': r['final'] if r else None,
                                          'platforms': [], 'status': 'not_connected',
                                          'next': 'maitian-publish 写发布素材 → make-publish.mjs → hub plan；发布前人工确认'})
    write_json(p.a('publish_log.json'), {'schema': 'autoremake.publish_log.v1', 'entries': []})
    return 'stopped:第一期不发布，只留接口'


def feedback(p: Project) -> str:
    """环 7：第 1/3/7 天复盘数据（hub review）结构化后回写选题和规划。第一期只留空产物。"""
    write_json(p.a('feedback_report.json'), {'schema': 'autoremake.feedback_report.v1', 'days': {}, 'lessons': [],
                                             'status': 'not_connected', 'next': 'hub review <id> 1|3|7 → 结构化 → 环 0 打分、环 2 规划'})
    return 'stopped:第一期不回流，只留接口'
