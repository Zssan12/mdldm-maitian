"""流水线公共部分：项目目录、产物读写、状态机、事件和决策日志、上游指纹（过期传播）。

设计依据：agents-demo/notes/auto-remake-pipeline-1129/design.md v2；状态和过期传播照 r1-e2e.md §3、§6。
每环只读上游产物、写自己的产物；某环完成时记下它读过的上游产物指纹，下次跑时指纹变了就是过期（stale），重跑。
"""
from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
import threading
import time
from pathlib import Path
from typing import Any

STATUSES = ('pending', 'running', 'awaiting_human', 'completed', 'failed', 'stopped')
DELIVERY_MODES = ('preview', 'final')
DEFAULT_DELIVERY_MODE = 'preview'  # 来源：守则 2026-12-01「所有视频一律先出初版方向粗剪立刻发用户确认方向」
# 环顺序：0 选源、1 拆解、2 规划、3 生产、4 质检、5 剪辑、6 发布、7 回流（design.md 七个环节）
STAGES = ('source', 'breakdown', 'plan', 'produce', 'qa', 'edit', 'publish', 'feedback')

# 各环节实际执行者与工具/模型（来源：pipeline/autoremake 各环节真实调用链）
STAGE_ACTORS: dict[str, dict[str, str]] = {
    'source': {'actor': 'z家 / watchvid', 'model': '自动抓取'},
    'breakdown': {'actor': 'Muse 拆解', 'model': 'muse-chat + MediaPipe'},
    'plan': {'actor': '规划引擎', 'model': '动作表 + 规则'},
    'produce': {'actor': 'Muse / Flow 生产', 'model': 'muse + flow(omni-1.2-flash)'},
    'qa': {'actor': '自动质检', 'model': 'SFace + MediaPipe + rea-video'},
    'edit': {'actor': 'FFmpeg 剪辑', 'model': 'compile_timeline'},
    'publish': {'actor': 'Muse 文案 + z家', 'model': 'muse-chat + FFmpeg'},
    'feedback': {'actor': 'z家 回流', 'model': 'syncFeedback'},
}

VENV_PY = '/Users/xinyangzhai/agents-demo/notes/remake-oss-research-1129/.venv/bin/python'
REA = '/Users/xinyangzhai/agents-demo/notes/remake-oss-research-1129/.venv/bin/rea-video'
MUSE_DIR = '/Users/xinyangzhai/Applications/BothouseMedia/video-skills/muse'

_lock = threading.Lock()


def now() -> str:
    return time.strftime('%Y-%m-%dT%H:%M:%S%z')


def read_json(p: Path, default: Any = None) -> Any:
    p = Path(p)
    if not p.is_file():
        return default
    return json.loads(p.read_text(encoding='utf-8'))


def write_json(p: Path, data: Any) -> None:
    p = Path(p)
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_suffix(p.suffix + '.tmp')
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding='utf-8')
    os.replace(tmp, p)


def sha(obj: Any) -> str:
    if isinstance(obj, (bytes, bytearray)):
        raw = bytes(obj)
    else:
        raw = json.dumps(obj, ensure_ascii=False, sort_keys=True).encode()
    return hashlib.sha256(raw).hexdigest()[:16]


def file_sha(p: Path) -> str:
    p = Path(p)
    if not p.is_file():
        return 'missing'
    h = hashlib.sha256()
    with p.open('rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()[:16]


def run(cmd: list[str], **kw) -> subprocess.CompletedProcess:
    r = subprocess.run([str(c) for c in cmd], capture_output=True, text=True, **kw)
    if r.returncode != 0:
        raise RuntimeError(f'命令失败 {cmd[0]} rc={r.returncode}: {(r.stderr or r.stdout)[-800:]}')
    return r


def ffprobe(video: Path) -> dict:
    r = run(['ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_entries',
             'stream=width,height,r_frame_rate:format=duration', '-of', 'json', video])
    d = json.loads(r.stdout)
    st = d['streams'][0]
    num, den = st['r_frame_rate'].split('/')
    return {'width': int(st['width']), 'height': int(st['height']),
            'fps': round(int(num) / int(den), 3), 'duration': float(d['format']['duration'])}


class Project:
    """一个复刻项目：project.json（人写的输入）+ artifacts/（各环产物）+ assets/（素材和候选）。"""

    def __init__(self, config_path: Path, mode: str | None = None):
        self.config_path = Path(config_path).resolve()
        self.cfg = read_json(self.config_path)
        self._mode_override = mode
        if mode is not None and mode not in DELIVERY_MODES:
            raise ValueError(f'未知运行模式 {mode!r}，可选：{DELIVERY_MODES}')
        self.root = Path(self.cfg['workdir']).expanduser().resolve()
        self.art = self.root / 'artifacts'
        self.assets = self.root / 'assets'
        self.art.mkdir(parents=True, exist_ok=True)
        self.assets.mkdir(parents=True, exist_ok=True)

    @property
    def delivery_mode(self) -> str:
        """显式区分 preview（初版方向预览）与 final（终版精修），不占用来记手工/流水线的 cfg['mode']。"""
        m = (self._mode_override
             or self.cfg.get('delivery_mode')
             or (self.cfg.get('qa') or {}).get('mode')
             or DEFAULT_DELIVERY_MODE)
        if m not in DELIVERY_MODES:
            raise ValueError(f'未知运行模式 {m!r}，可选：{DELIVERY_MODES}')
        return m

    # ---- 产物路径（design.md v2 第 1 条）----
    def a(self, name: str) -> Path:
        return self.art / name

    @property
    def state_path(self) -> Path:
        return self.a('state.json')

    @property
    def source_channel(self) -> str:
        src = self.cfg.get('source') or {}
        return str(src.get('channel') or src.get('source_channel') or src.get('channel_name') or '').strip()

    @property
    def source_session(self) -> str:
        src = self.cfg.get('source') or {}
        return str(src.get('session') or src.get('source_session') or src.get('channel_id') or '').strip()

    @property
    def source_topic(self) -> str:
        src = self.cfg.get('source') or {}
        return str(src.get('topic') or self.cfg.get('topic') or '').strip()

    @property
    def target_group(self) -> str:
        pub = self.cfg.get('publish') or {}
        return str(pub.get('group') or '').strip()

    def state(self) -> dict:
        return read_json(self.state_path, {'project': self.cfg.get('name'), 'stages': {}})

    def set_stage(self, stage: str, status: str, **extra) -> None:
        assert status in STATUSES, status
        with _lock:
            st = self.state()
            cur = st['stages'].setdefault(stage, {})
            default_actor = STAGE_ACTORS.get(stage) or {}
            if 'actor' not in extra and not cur.get('actor') and default_actor.get('actor'):
                extra['actor'] = default_actor['actor']
            if 'model' not in extra and not cur.get('model') and default_actor.get('model'):
                extra['model'] = default_actor['model']
            cur.update(extra)
            cur['status'] = status
            cur['updated'] = now()
            write_json(self.state_path, st)
        self.event('stage', stage=stage, status=status, **{k: v for k, v in extra.items() if k != 'fingerprint'})

    def event(self, kind: str, **data) -> None:
        line = json.dumps({'time': now(), 'kind': kind, **data}, ensure_ascii=False)
        with _lock:
            with self.a('events.jsonl').open('a', encoding='utf-8') as f:
                f.write(line + '\n')
        print(line, flush=True)

    def decide(self, stage: str, what: str, why: str, **data) -> None:
        """decision_log：自动优化和人工干预的共同记忆（r1 §9）。"""
        line = json.dumps({'time': now(), 'stage': stage, 'decision': what, 'why': why, **data}, ensure_ascii=False)
        with _lock:
            with self.a('decision_log.jsonl').open('a', encoding='utf-8') as f:
                f.write(line + '\n')


# ---- 每环读哪些上游（r1 §6 过期映射）----
# 源片/选题变 → 全部下游；breakdown 变 → plan 及以下；production_plan 某镜变 → 该镜生产/质检、全片剪辑；
# qa 采用候选变 → edit；edit 变 → publish。项目配置里各环用到的那一段也算输入。
UPSTREAM = {
    'source': (['research_brief.json'], ['source']),
    'breakdown': (['research_brief.json'], ['source', 'breakdown']),
    'plan': (['breakdown.json'], ['character', 'plan', 'tone_override']),
    'produce': (['production_plan.json'], ['muse']),
    'qa': (['production_plan.json', 'asset_manifest.json'], ['qa']),
    'edit': (['breakdown.json', 'qa_report.json'], ['edit']),
    'publish': (['edit_decisions.json', 'render_report.json', 'publish_confirm.json'], ['publish']),
    'feedback': (['publish_log.json', 'feedback_report.json'], ['feedback']),
}


# 环的做法升级（不改上游产物也要重跑）时在这里加版本号；produce v2：抠像改二值掩码、原片人物按皮肤选块
# qa blackcat-formula-v1：加爆点公式三项方向检查；edit formula-sheet-v1：逐镜对照图加公式标红横幅
CODE_VER = {'breakdown': 'fine-beats-v2', 'plan': 'narrative-continuity-v8-lockface', 'produce': 'composite-v12-lockface',
            'qa': 'hands-at-face-v8-lockface+blackcat-formula-v1', 'edit': 'formula-sheet-v1'}


def fingerprint(p: Project, stage: str) -> str:
    files, cfg_keys = UPSTREAM[stage]
    d = {'files': {f: file_sha(p.a(f)) for f in files}, 'cfg': {k: p.cfg.get(k) for k in cfg_keys}}
    if stage in CODE_VER:
        d['code'] = CODE_VER[stage]
    if stage in ('produce', 'qa', 'edit', 'publish'):
        d['delivery_mode'] = p.delivery_mode
    return sha(d)


def copy(src: Path, dst: Path) -> Path:
    dst.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(src, dst)
    return dst
