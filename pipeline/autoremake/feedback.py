"""环 7 回流：发布后第 1/3/7 天的数据由 z家 守护进程结构化写进 feedback_report.json 和库表 autoremake_feedback
（src/autoremake.mjs syncFeedback，r3-qa.md §4），复盘经验照常写 review-lessons.md，环 6 写下一条的文案时读它。
这一环只看回流写到哪一天了。"""
from __future__ import annotations

from .core import Project, read_json


def run_stage(p: Project) -> str:
    fb = read_json(p.a('feedback_report.json')) or {}
    days = sorted((fb.get('days') or {}).keys(), key=int)
    if not read_json(p.a('publish_log.json'), {}).get('episode_id'):
        return 'awaiting_human:还没发布，发了以后第 1/3/7 天数据自动回来'
    if '7' in days:
        return 'completed:第 1/3/7 天数据都回来了'
    return 'awaiting_human:已回流第 ' + ('/'.join(days) or '0') + ' 天，等到第 7 天'
