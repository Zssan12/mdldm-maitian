"""环 4 质检和优化：每镜三把尺打分，不过的只重抽那一镜，超过上限挂人工；结果写 qa_report.json 和质检表图。

四把尺（design.md v2 第 4 条，门槛起点照 r3-qa.md §五，写在 project.json 的 qa 段，带来源）：
- 人脸：SFace 余弦（定稿脸 vs 镜内每帧最大脸，取中位数）
- 表情：笑/嘟嘴/张嘴 三项镜内峰值和原片这镜的差
- 构图：rea-video compare（原片这镜 vs 成片这镜），低分只转人工复核，不触发重抽（r3 §五）
- 动作（第三期加）：MediaPipe 姿态关键点数原片和成片「几只手在脸边」，成片少了就不过（s15 原片双手点颊、成片站姿垂手，三把尺都判过）
重抽分原因走（r3 §三）：脸不像 → 重出首帧；表情、动作不对 → 沿用首帧、把差在哪写进提示词重出视频；没出成 → 重出。
"""
from __future__ import annotations

import statistics
import subprocess
from pathlib import Path

import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFont

from . import analyze as A
from . import lockface
from . import produce
from .core import REA, Project, file_sha, read_json, sha, write_json
from .formula import audit_formula, summary_lines
from .plan import shot_spec_hash

# 打分做法变了（量法、检测器）就改这里：镜头文件没变也重新打分；v8：加锁脸硬规则（瞳色/发色/刘海比对）
SCORE_VER = 'hands-at-face-v8-lockface'

# 来源：记忆 muse-neutral-face-lock 第 5 步「全程 2fps 抽脸部帧」核脸
ID_FPS = 2

NAMES = {'smile': '笑', 'pucker': '嘟嘴', 'jaw': '张嘴'}
REUSE_KF = {'expr', 'pose_hands'}  # 这几种原因首帧没错，沿用首帧只重出视频
# 来源：final 模式默认每镜重抽上限（沿用 blackcat-1129.json qa.max_rerolls = 2）
DEFAULT_FINAL_MAX_REROLLS = 2
# 来源：preview 模式默认免重抽（首帧和视频各只跑 1 轮，守则 2026-12-01「先出初版方向粗剪」）
DEFAULT_PREVIEW_MAX_REROLLS = 0
# 来源：沿用 r3 score_blackcat_v6.py 的 CELL=180、FONT_SIZE=15
CELL, FONT_SIZE = 180, 15
# 来源：直边判定（calib_composite.json 实测）：一条边 ≥ 画面短边 6%、被同一块填满 ≥ 90% 算直边；原片 17 镜逐帧量应为 0
RECT_LEN, RECT_COVER = 0.06, 0.9
# 来源：比对猫图层时两边人物外扩 15 像素不算，留出人物轮廓差和抗锯齿边
STICKER_GROW = 15
# 来源：原片白底实测 253；直边按 <250 量，Muse 灰白底影（218–238）和贴纸方框底也算进前景
BOX_MIN = 250
# 来源：成片一块前景过半落在原片前景（猫或原人物位置）里才算「原片本来就有」，否则算多出来的碎块
FRAG_MATCH = 0.5


def orig_segment(p: Project, bd: dict, shot: dict) -> Path:
    out = p.root / 'work' / 'orig_segments' / f"{shot['id']}.mp4"
    if not out.is_file():
        out.parent.mkdir(parents=True, exist_ok=True)
        subprocess.run(['ffmpeg', '-v', 'error', '-y', '-ss', f"{shot['start']:.3f}", '-t', f"{shot['dur']:.3f}",
                        '-i', bd['source']['video'], '-an', '-c:v', 'libx264', '-crf', str(produce.CRF), '-pix_fmt', 'yuv420p',
                        str(out)], check=True)
    return out


def composition(p: Project, orig: Path, clip: Path, tag: str) -> float | None:
    out = p.root / 'work' / 'rea_compare' / tag
    # --every 0.1 沿用拆解技能第 4 步「rea-video compare 原片 成片 --every 0.1」
    r = subprocess.run([REA, 'compare', str(orig), str(clip), '--every', '0.1', '-o', str(out)], capture_output=True, text=True)
    d = read_json(out / 'compare.json')
    return None if r.returncode != 0 or not d else d.get('score')


def score(p: Project, bd: dict, plan: dict, sid: str, cand: dict, ref_emb) -> dict:
    shot = plan['shots'][sid]
    q = p.cfg['qa']
    clip = Path(cand['clip'])
    fr = A.frames(clip, 0, shot['dur'])
    res: dict = {'reasons': [], 'review': []}
    if shot['has_person'] and shot.get('need_face', True):
        # 人脸和表情只量拆解表判为「该有正脸」的镜（原片过半帧检得到脸）；背影、正顶小人不量。
        # 抠像合成镜量 Muse 原片里用到的那一段：合成为对齐原片景别会把大脸裁到画面外（s10 原片脸占满右半），
        # 人是不是同一个、表情做没做到是 Muse 出的人决定的；摆得对不对归合成尺和构图分管
        ff = fr  # 量表情的帧；合成尺下面仍量成片镜头 fr
        idf = fr  # 量是不是同一个人的帧
        embs = None
        if shot['route'] == 'muse_cutout_composite' and cand.get('raw') and cand.get('window') is not None:
            ff = A.frames(Path(cand['raw']), cand['window'], shot['dur'])
            # 身份优先量实际取用的那段：Muse 10 秒片后半会身份漂移，没用到的漂移不算这镜不像；
            # 这段一张脸也检不到时才退回整条（s10 c12/c13 贴脸鱼眼大特写 YuNet 0/7，同一条片开头 6/7 检得到）
            win_embs = [A.face_embed(f) for f in ff]
            if any(e is not None for e in win_embs):
                idf = ff
                embs = win_embs
            else:
                idf = A.frames(Path(cand['raw']), 0, A.ffprobe_duration(Path(cand['raw'])), fps=ID_FPS)
        if embs is None:
            embs = [A.face_embed(f) for f in idf]
        cos = [A.face_cos(ref_emb, e) for e in embs if e is not None]
        res['face_cos'] = round(statistics.median(cos), 3) if cos else None
        res['face_frames'] = f'{len(cos)}/{len(idf)}'
        kf_cos = self_cos = None
        if cand.get('kf') and Path(cand['kf']).is_file():
            kf_emb = A.image_embed(Path(cand['kf']))
            if kf_emb is not None:
                kf_cos = A.face_cos(ref_emb, kf_emb)
                scos = [A.face_cos(kf_emb, e) for e in embs if e is not None]
                self_cos = round(statistics.median(scos), 3) if scos else None
                res['kf_face_cos'] = round(kf_cos, 3)
                res['self_face_cos'] = self_cos
        target = shot.get('expr_target')
        got = A.peaks(A.expr_series(ff))
        res['expr_peaks'] = got
        res['expr_diff'] = A.peak_diff(got, target)
        direct_ok = res['face_cos'] is not None and res['face_cos'] >= q['face_min']
        # 直接对定稿脸在鱼眼大口特写里偏低（v3 s06 取用段 0.34、同段对首帧 0.707、首帧对定稿脸 0.488）；
        # 首帧已像定稿脸、取用段又保持像首帧时，身份链不断，按同一人计
        chain_ok = kf_cos is not None and kf_cos >= q['face_min'] and self_cos is not None and self_cos >= q['face_min']
        if res['face_cos'] is None and self_cos is None:
            res['reasons'].append('face_missing')
        elif not (direct_ok or chain_ok):
            res['reasons'].append('face_low')
        if res['expr_diff'] and max(res['expr_diff'].values()) >= q['expr_diff_max']:
            res['reasons'].append('expr')
        face_ref = str((plan.get('character') or {}).get('face_ref') or '').strip()
        if face_ref and Path(face_ref).is_file():
            lf = lockface.check_clip_traits(p, plan, sid, cand, Path(face_ref), fr, q)
            res['lockface'] = lf
            for r in lf.get('reasons') or []:
                if r not in res['reasons']:
                    res['reasons'].append(r)
            if lf.get('vision_error') and 'lockface_vision_unavailable' not in res['review']:
                res['review'].append('lockface_vision_unavailable')
    elif shot['has_person']:
        res['face_cos'], res['face_frames'] = None, '不量（原片这镜没有正脸）'
    # 合成尺：成片对原片同一时刻逐帧量（第一期质检量不到方块底、碎块、半截猫，r2 起加）。
    # 它按白底前景/贴纸模型量，只适用于抠像合成和纯贴纸镜；真实室内场景本身就有门框、阴影和深色背景，
    # muse_full 整镜路线直接量会把真实门框误判成直边/碎块。
    if shot['route'] in ('muse_cutout_composite', 'graphics'):
        o = A.frames(Path(bd['source']['video']), shot['start'], shot['dur'], (fr.shape[2], fr.shape[1]))
        n = min(len(o), len(fr))
        res['composite'] = composite_check(o[:n], fr[:n])
    else:
        res['composite'] = '不量（整镜实拍路线，白底合成尺不适用）'
    if shot['has_person']:
        # 动作尺：原片这镜过半帧检得到人才量；成片在脸边的手比原片少就不过（多了不算，原片会漏检手）
        want = A.hands_level(A.orig_hands(Path(bd['source']['video']), shot['start'], shot['dur']))
        got = A.hands_level(A.hands_at_face(fr))
        res['hands'] = {'orig': want, 'out': got}
        if want and (got or 0) < want:
            res['reasons'].append('pose_hands')
    if isinstance(res['composite'], dict):
        res['reasons'] += composite_reasons(res['composite'], q)
    res['composition'] = composition(p, orig_segment(p, bd, shot), clip, f'{sid}_{cand["id"]}')
    if res['composition'] is not None and res['composition'] < q['composition_review']:
        res['review'].append('composition_low')
    res['pass'] = not res['reasons']
    return res


def _rect_sides(comp: np.ndarray, H: int, W: int, min_len: int) -> int:
    """一块前景的外接框四条边里，有几条不在画面边上、却几乎整条都被这块填满（= 直边矩形断边）。"""
    ys, xs = np.where(comp)
    y0, y1, x0, x1 = ys.min(), ys.max(), xs.min(), xs.max()
    n = 0
    for on_border, line, length in ((y0 <= 1, comp[y0, x0:x1 + 1], x1 - x0 + 1), (y1 >= H - 2, comp[y1, x0:x1 + 1], x1 - x0 + 1),
                                    (x0 <= 1, comp[y0:y1 + 1, x0], y1 - y0 + 1), (x1 >= W - 2, comp[y0:y1 + 1, x1], y1 - y0 + 1)):
        if not on_border and length >= min_len and line.mean() >= RECT_COVER:
            n += 1
    return n


def composite_check(orig: np.ndarray, out: np.ndarray) -> dict:
    """合成尺：量成片这镜有没有合成瑕疵（原片同一时刻做对照）。
    - rect：前景块有不在画面边上的直边（人物或贴纸带着矩形底、断边）；前景按「比纯白暗」量，灰白底影也算
    - frag：成片里既不是人物、也和原片前景对不上的块数（掩码碎块、原人物残片、多出来的东西）
    - jump：成片人物面积相邻帧最大变化，减去原片同一镜的（掩码突变；原片人物本身走近、出画不算）
    - sticker_iou：人物以外的前景（猫）和原片的重合度（猫被切、错位、半截尾巴、带底框）"""
    H, W = out.shape[1:3]
    min_area = A.FRAG_MIN_AREA * H * W
    min_len = int(RECT_LEN * min(H, W))
    rect, frag, areas, areas_o, inter, union = 0, 0, [], [], 0, 0
    for o, c in zip(orig, out):
        fo, fc = A.fg_white(o), A.fg_white(c)
        kc, lc, sc, _ = cv2.connectedComponentsWithStats((c.min(2) < BOX_MIN).astype(np.uint8))
        rect = max(rect, sum(_rect_sides(lc == j, H, W, min_len) for j in range(1, kc) if sc[j][4] >= min_area))
        pc, lab_c, pj = A.person_component(c, 1)
        po = A.orig_person_region(o, 1)
        areas.append(int(pc.sum()))
        areas_o.append(int(po.sum()))
        k2, l2, s2, _ = cv2.connectedComponentsWithStats(fc.astype(np.uint8))
        n = 0
        for j in range(1, k2):
            if s2[j][4] < min_area:
                continue
            r = l2 == j
            if (r & pc).any():
                continue
            if (r & (fo | po)).mean() / r.mean() < FRAG_MATCH:
                n += 1
        frag = max(frag, n)
        keep = ~cv2.dilate((pc | po).astype(np.uint8), np.ones((STICKER_GROW, STICKER_GROW), np.uint8)).astype(bool)
        inter += int((fo & fc & keep).sum())
        union += int(((fo | fc) & keep).sum())

    def mj(a):
        return max([abs(y - x) / x for x, y in zip(a, a[1:]) if x and y], default=0.0)
    return {'rect': rect, 'frag': frag, 'jump': round(mj(areas) - mj(areas_o), 3),
            'sticker_iou': round(inter / union, 3) if union else 1.0}


def composite_reasons(c: dict, q: dict) -> list[str]:
    r = []
    if c['rect'] > 0:
        r.append('comp_rect')
    if c['frag'] > 0:
        r.append('comp_frag')
    if c['jump'] > q['comp_jump_max']:
        r.append('comp_jump')
    if c['sticker_iou'] < q['comp_sticker_iou_min']:
        r.append('comp_sticker')
    return r


def rank(s: dict) -> tuple:
    ed = max((s.get('expr_diff') or {}).values(), default=0)
    return (not s['pass'], len(s['reasons']), -(s.get('face_cos') or 0), ed, -(s.get('composition') or 0))


def fix_note(shot: dict, s: dict, limit: float) -> str:
    notes = []
    lf_notes = [lockface.TRAIT_REASON_CN[r] for r in s.get('reasons', []) if r in lockface.TRAIT_REASON_CN]
    vis_issue = ((s.get('lockface') or {}).get('vision') or {}).get('issue')
    if lf_notes:
        txt = '；'.join(lf_notes)
        if vis_issue:
            txt += f'（{vis_issue}）'
        notes.append('锁脸特征：' + txt)
    if s.get('expr_diff') and shot.get('expr_target'):
        parts = []
        for k, d in s['expr_diff'].items():
            if d >= limit:
                want, got = shot['expr_target'][k], s['expr_peaks'][k]
                parts.append(f"{NAMES[k]}{'要更明显' if want > got else '幅度要小得多'}（原片峰值 {want:.2f}，上一版 {got:.2f}）")
        if parts:
            notes.append('表情：' + '；'.join(parts))
    h = s.get('hands') or {}
    if 'pose_hands' in s.get('reasons', []):
        notes.append(f"动作：{'双手' if h['orig'] == 2 else '一只手'}要抬到脸边（照原片贴脸颊或下巴），在画面里清楚看得到，"
                     f"这个手势要占这一镜大部分时间（上一版脸边只有 {h.get('out') or 0} 只手）：{shot.get('action', '')}")
    return '；'.join(notes)


def effective_max_rerolls(p: Project, mode: str | None = None) -> int:
    eff_mode = mode or p.delivery_mode
    qa_cfg = p.cfg.get('qa') or {}
    if eff_mode == 'preview':
        return int(qa_cfg.get('preview_max_rerolls', DEFAULT_PREVIEW_MAX_REROLLS))
    return int(qa_cfg.get('max_rerolls', DEFAULT_FINAL_MAX_REROLLS))


def gate_failures(p: Project, report: dict | None = None) -> list[str]:
    """返回不可入终版/高清/发布的镜头列表（needs_human、回退旧候选或无可用候选）。"""
    rep = report if report is not None else read_json(p.a('qa_report.json'))
    if not rep:
        return []
    return [sid for sid, r in (rep.get('shots') or {}).items()
            if r.get('verdict') != 'pass' or r.get('fallback') or not r.get('adopted')]


def _score_into(p: Project, bd: dict, plan: dict, sid: str, cand: dict, ref_emb, rec: dict) -> None:
    old = rec['scores'].get(cand['id'], {})
    if cand.get('status') == 'ok' and (old.get('clip_sha') != file_sha(Path(cand['clip'])) or old.get('ver') != SCORE_VER):
        rec['scores'][cand['id']] = score(p, bd, plan, sid, cand, ref_emb)
        rec['scores'][cand['id']].update(clip_sha=file_sha(Path(cand['clip'])), ver=SCORE_VER)
        p.event('qa.score', shot=sid, cand=cand['id'], **rec['scores'][cand['id']])


def qa_shot(p: Project, bd: dict, plan: dict, sid: str, ref_emb, report: dict, *,
            mode: str | None = None) -> dict:
    eff_mode = mode or p.delivery_mode
    shot = plan['shots'][sid]
    spec = shot_spec_hash(plan, sid)
    rec = report['shots'].get(sid) or {}
    if rec.get('spec_hash') != spec:
        rec = {'spec_hash': spec, 'scores': {}, 'rerolls': []}
    max_rr = effective_max_rerolls(p, eff_mode)
    while True:
        cands = produce.current(p, plan, sid)
        for c in cands:
            # 没打过分、或镜头文件变了（合成方法升级后重做过）就重新打分
            _score_into(p, bd, plan, sid, c, ref_emb, rec)
        scored = [(c, rec['scores'][c['id']]) for c in cands if c['id'] in rec['scores']]
        best = min(scored, key=lambda x: rank(x[1])) if scored else None
        if best and best[1]['pass']:
            rec.update(adopted=best[0]['id'], verdict='pass', fallback=False)
            rec.pop('fallback_spec', None)
            break
        last = scored[-1] if scored else None
        reasons = last[1]['reasons'] if last else ['not_generated']
        fail_count = len(rec['rerolls']) + 1
        degraded = None
        if fail_count >= lockface.LOCK_MAX_FAILS and not rec.get('lockface_degraded'):
            degraded = lockface.degrade_shot(shot, plan.get('character') or {}, reasons)
            rec['lockface_degraded'] = True
            rec['degraded_shot'] = {'camera': degraded['camera'], 'action': degraded['action']}
            p.decide('qa', 'lockface_degrade',
                     f'{sid} 同一段连续失败 {fail_count} 次，换写法并退到中近景小动作',
                     shot=sid, reasons=reasons)
        if len(rec['rerolls']) >= max_rr:
            if best is None and eff_mode == 'preview':
                fb = produce.fallback_candidate(p, plan, sid)
                if fb is not None:
                    _score_into(p, bd, plan, sid, fb, ref_emb, rec)
                    sc = rec['scores'].get(fb['id'], {})
                    if fb.get('spec_hash') != spec and 'fallback_prev_spec' not in sc.setdefault('review', []):
                        sc['review'].append('fallback_prev_spec')
                    rec.update(adopted=fb['id'], verdict='needs_human', fallback=True,
                               fallback_spec=fb.get('spec_hash'))
                    p.decide('qa', 'preview_fallback',
                             f"{sid} 无当前规格合格候选，preview 自动回退已有候选 {fb['id']} 放行标红",
                             shot=sid, fallback=fb['id'], fallback_spec=fb.get('spec_hash'))
                    break
            rec.update(adopted=best[0]['id'] if best else None, verdict='needs_human', fallback=False)
            rec.pop('fallback_spec', None)
            why_msg = (f'{sid} preview 仅跑 1 轮未过（放行标红，待确认后精修）'
                       if eff_mode == 'preview' and max_rr == 0
                       else f'{sid} 重抽 {max_rr} 次仍不过，挂人工')
            p.decide('qa', 'needs_human', why_msg, shot=sid, mode=eff_mode,
                     reasons=best[1]['reasons'] if best else ['no_candidate'])
            break
        # 分原因重抽（r3 §三）
        reuse, note = None, fix_note(shot, last[1], p.cfg['qa']['expr_diff_max']) if last else ''
        if last and set(reasons) <= REUSE_KF and last[0].get('kf'):
            reuse = Path(last[0]['kf'])
        if len(rec['rerolls']) >= 1:
            rephrase = '换写法：精简动作与运镜描述，只保核心姿态并严格锁定眼睛颜色、发色与刘海和定妆照一致'
            note = f'{note}；{rephrase}' if note else rephrase
        p.decide('qa', 'reroll', '、'.join(reasons), shot=sid, note=note, reuse_kf=bool(reuse),
                 degraded=bool(degraded))
        if degraded is not None:
            shot = degraded
            produce.generate(p, plan, sid, note=note, reuse_kf=reuse, mode=eff_mode, shot_override=degraded)
        else:
            produce.generate(p, plan, sid, note=note, reuse_kf=reuse, mode=eff_mode)
        # 只有这次重抽真的跑完了才占重抽次数；Muse/浏览器/网络这类基础设施异常会在 generate 里直接抛出，不能算镜头质量重抽
        rec['rerolls'].append({'reasons': reasons, 'note': note, 'reuse_kf': bool(reuse),
                               'degraded': bool(degraded)})
    return rec


def sheet(p: Project, bd: dict, plan: dict, report: dict) -> Path:
    """质检表图：每镜一行：原片中帧 | 采用候选中帧 | 分数和结论。"""
    w = CELL
    h = int(CELL * bd['source']['height'] / bd['source']['width'])
    fnt = None
    for f in ('/System/Library/Fonts/PingFang.ttc', '/System/Library/Fonts/STHeiti Light.ttc'):
        if Path(f).exists():
            fnt = ImageFont.truetype(f, FONT_SIZE)
            break
    rows = []
    rep_mode = report.get('mode') or p.delivery_mode
    for sid, sh in plan['shots'].items():
        r = report['shots'].get(sid, {})
        cand = produce.get_candidate(p, plan, sid, r.get('adopted'))
        mid = (sh['start'] + sh['end']) / 2
        o = A.frames(Path(bd['source']['video']), mid, 0.05, (w, h))[:1]
        n = A.frames(Path(cand['clip']), sh['dur'] / 2, 0.05, (w, h))[:1] if cand else []
        img = Image.new('RGB', (w * 5, h), 'white')  # 两格画面 + 三格宽的文字区
        if len(o):
            img.paste(Image.fromarray(o[0]), (0, 0))
        if len(n):
            img.paste(Image.fromarray(n[0]), (w, 0))
        s = r.get('scores', {}).get(r.get('adopted'), {})
        d = ImageDraw.Draw(img)
        ed = s.get('expr_diff') or {}
        flagged = r.get('verdict') != 'pass' or bool(r.get('fallback'))
        tags = []
        if r.get('fallback'):
            tags.append('回退旧候选')
        if r.get('verdict') != 'pass' and rep_mode == 'preview':
            tags.append('预览放行·标红')
        tag_str = f" [{' / '.join(tags)}]" if tags else ''
        lf_info = s.get('lockface') or {}
        lf_local = lf_info.get('local') or {}
        lf_txt = (f"眼ΔE={lf_local.get('eye_de')} 发ΔE={lf_local.get('hair_de')} 刘海差={lf_local.get('bangs_diff')}"
                  if lf_local else '未量')
        lines = [f"{sid}  {sh['start']:.2f}-{sh['end']:.2f}s  {sh['route']}",
                 f"结论：{r.get('verdict')}{tag_str}  采用 {r.get('adopted')}  重抽 {len(r.get('rerolls', []))} 次",
                 f"人脸余弦 {s.get('face_cos')}（门槛 {p.cfg['qa']['face_min']}，有脸帧 {s.get('face_frames')}；首帧 {s.get('kf_face_cos')} 段内 {s.get('self_face_cos')}）",
                 '表情峰值差 ' + ('、'.join(f'{NAMES[k]} {v}' for k, v in ed.items()) or '不适用') + f"（门槛 {p.cfg['qa']['expr_diff_max']}）",
                 '合成尺 ' + ('直边 {rect} 碎块 {frag} 面积突变 {jump} 猫图层重合 {sticker_iou}'.format(**s['composite']) if isinstance(s.get('composite'), dict) else str(s.get('composite') or '无')),
                 f"构图分 {s.get('composition')}（低于 {p.cfg['qa']['composition_review']} 转人工） | 锁脸特征 {lf_txt}",
                 '动作尺 脸边的手 ' + (f"原片 {s['hands']['orig']} 只 / 成片 {s['hands']['out']} 只" if s.get('hands') and s['hands']['orig'] is not None else '不量'),
                 '不过原因：' + ('、'.join(s.get('reasons', [])) or '无'),
                 '复核：' + ('、'.join(s.get('review', [])) or '无')]
        color = (200, 0, 0) if flagged else (0, 140, 0)
        for i, t in enumerate(lines):
            d.text((w * 2 + FONT_SIZE, FONT_SIZE + i * FONT_SIZE * 2), t, fill=color if i == 1 else (20, 20, 20), font=fnt)
        if flagged:
            d.rectangle([0, 0, img.width - 1, img.height - 1], outline=(200, 0, 0), width=4)
        rows.append(np.array(img))
    banner_rows = []
    for text, ok in summary_lines(report):
        banner = Image.new('RGB', (w * 5, FONT_SIZE * 2), 'white')
        bd_draw = ImageDraw.Draw(banner)
        bd_draw.text((FONT_SIZE, FONT_SIZE // 2), text, fill=(200, 0, 0) if ok is False else (0, 140, 0), font=fnt)
        banner_rows.append(np.array(banner))
    out = p.a('qa_sheet.jpg')
    cv2.imwrite(str(out), cv2.cvtColor(np.vstack(banner_rows + rows), cv2.COLOR_RGB2BGR), [cv2.IMWRITE_JPEG_QUALITY, 88])
    return out


def run_stage(p: Project, *, mode: str | None = None) -> str:
    eff_mode = mode or p.delivery_mode
    bd = read_json(p.a('breakdown.json'))
    plan = read_json(p.a('production_plan.json'))
    face_ref = str((plan.get('character') or {}).get('face_ref') or '').strip()
    ref_emb = A.image_embed(Path(face_ref)) if face_ref and Path(face_ref).is_file() else None
    if ref_emb is None:
        raise RuntimeError('定稿脸图里检不到脸')
    report = read_json(p.a('qa_report.json'), {'schema': 'autoremake.qa_report.v1', 'shots': {}})
    report['mode'] = eff_mode
    report['max_rerolls'] = effective_max_rerolls(p, eff_mode)
    report['thresholds'] = p.cfg['qa']

    def one(sid):
        return sid, qa_shot(p, bd, plan, sid, ref_emb, report, mode=eff_mode)

    for sid, rec in produce._run_until_error(one, list(plan['shots']), p.cfg['muse']['concurrency']):
        report['shots'][sid] = rec
    report['shots'] = {k: v for k, v in report['shots'].items() if k in plan['shots']}
    report['formula_checks'] = audit_formula(p, bd, plan, report)
    failed_formula = [k for k, v in (report['formula_checks'].get('checks') or {}).items() if not v.get('pass')]
    p.event('qa.formula', mode=eff_mode, overall_pass=report['formula_checks'].get('overall_pass'), failed=failed_formula)
    report['summary'] = {
        'mode': eff_mode,
        'max_rerolls': report['max_rerolls'],
        'pass': [k for k, v in report['shots'].items() if v['verdict'] == 'pass' and not v.get('fallback')],
        'needs_human': [k for k, v in report['shots'].items() if v['verdict'] == 'needs_human'],
        'fallback': [k for k, v in report['shots'].items() if v.get('fallback')],
        'composition_review': [k for k, v in report['shots'].items()
                               if 'composition_low' in v['scores'].get(v.get('adopted'), {}).get('review', [])],
        'rerolls_total': sum(len(v['rerolls']) for v in report['shots'].values()),
        'formula_failed': failed_formula,
        'adopted_hash': sha({k: v.get('adopted') for k, v in report['shots'].items()}),
    }
    write_json(p.a('qa_report.json'), report)
    sheet(p, bd, plan, report)
    if any(v.get('adopted') is None for v in report['shots'].values()):
        return 'awaiting_human:有镜头一个候选都没有，没法剪：' + ','.join(report['summary']['needs_human'])
    return 'completed'
