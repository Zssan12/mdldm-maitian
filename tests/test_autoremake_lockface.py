"""锁脸与连贯硬规则（#2056）单元测试：覆盖全部 5 条强制检查与拦截逻辑。"""
from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import cv2
import numpy as np

TESTS_DIR = Path(__file__).resolve().parent
if str(TESTS_DIR) not in sys.path:
    sys.path.insert(0, str(TESTS_DIR))
PIPELINE_DIR = TESTS_DIR.parents[0] / 'pipeline'
if str(PIPELINE_DIR) not in sys.path:
    sys.path.insert(0, str(PIPELINE_DIR))

from autoremake import lockface, plan as P, preflight, produce, qa  # noqa: E402
from autoremake.core import Project, ffprobe, read_json, write_json  # noqa: E402
from test_autoremake_modes import _add_candidate, _formula_ok, _make_clip, _make_png  # noqa: E402

REAL_FULLBODY = Path('/Users/xinyangzhai/agents-demo/notes/greyeye-turnaround-1130/三视图_灰瞳白皮_全身.png')
REAL_HEADSHOT = Path('/Users/xinyangzhai/agents-demo/notes/greyeye-turnaround-1130/脸部特写_灰瞳白皮_锁脸.png')
REAL_BLACKEYE = Path('/Users/xinyangzhai/agents-demo/notes/blackeye-turnaround-1201/脸部特写_黑瞳白皮_锁脸.png')


def _make_two_tone_clip(path: Path, dur: float = 1.0, start_rgb=(20, 40, 220), end_rgb=(220, 200, 30),
                        w: int = 120, h: int = 216, fps: int = 24) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    n = max(4, round(dur * fps))
    pr = subprocess.Popen(
        ['ffmpeg', '-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', f'{w}x{h}',
         '-r', str(fps), '-i', '-', '-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100',
         '-t', f'{dur:.3f}', '-c:v', 'libx264', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'aac', str(path)],
        stdin=subprocess.PIPE,
    )
    for i in range(n):
        rgb = start_rgb if i < n // 2 else end_rgb
        pr.stdin.write(np.full((h, w, 3), rgb, dtype=np.uint8).tobytes())
    pr.stdin.close()
    assert pr.wait() == 0
    return path


def _setup_lock_project(root: Path, *, max_rerolls: int = 3, shots: list[dict] | None = None) -> tuple[Project, Path]:
    src = _make_clip(root / 'src.mp4', 4.0, (180, 180, 180))
    face_ref = _make_png(root / 'face.png', (170, 150, 140))
    turnaround = _make_png(root / 'turnaround.png', (160, 160, 160))
    cfg_path = root / 'project.json'
    write_json(cfg_path, {
        'name': 'test-lockface',
        'workdir': str(root),
        'needs': ['muse'],
        'mode': 'pipeline',
        'source': {'video': str(src)},
        'character': {
            'face_ref': str(face_ref),
            'turnaround': str(turnaround),
            'face_anchor': '灰瞳白皮、精致小V脸、黑长直空气刘海',
            'wardrobe': '米色针织短袖、黑色百褶短裙',
        },
        'forbidden_words': [],
        'muse': {'concurrency': 2, 'seconds': 10, 'aspect_ratio': '9:16'},
        'qa': {
            'face_min': 0.363, 'expr_diff_max': 0.4, 'composition_review': 0.4,
            'max_rerolls': max_rerolls, 'comp_jump_max': 1.0, 'comp_sticker_iou_min': 0.5,
        },
    })
    p = Project(cfg_path)
    if shots is not None:
        write_json(p.a('breakdown.json'), {
            'schema': 'autoremake.breakdown.v1',
            'tone': '搞怪卖萌',
            'narrative': {'story_summary': '少女在室内完成连续动作后切到走廊'},
            'source': {'video': str(src), 'width': 120, 'height': 216, 'fps': 24.0, 'duration': sum(s['dur'] for s in shots)},
            'shots': shots,
        })
        p.a('breakdown.md').write_text('# test\n', encoding='utf-8')
    return p, src


def _shot_entry(sid: str, start: float, end: float, *, hard_cut: bool = False,
                route: str = 'muse_full', has_person: bool = True, elements: str = '室内白墙') -> dict:
    return {
        'id': sid, 'start': start, 'end': end, 'dur': round(end - start, 3),
        'method': 'photo', 'has_person': has_person, 'face_ratio': 1.0 if has_person else 0.0,
        'is_hard_cut_start': hard_cut,
        'table': {
            'camera': '中景·平视', 'camera_motion': '固定',
            'start_pose': f'起势{sid}', 'process': f'动作{sid}', 'end_pose': f'收尾{sid}',
            'next_prediction': '继续', 'handoff_to_next': '顺接',
            'recommended_route': route, 'expression': '抿嘴 1', 'gaze': '平视',
            'speed': '中速', 'elements': elements, 'keep': '保持锁脸',
        },
    }


class AutoremakeLockfaceTests(unittest.TestCase):
    def test_rule1_same_location_uses_prev_tail_frame_and_location_change_regenerates(self):
        with tempfile.TemporaryDirectory() as td:
            p, _ = _setup_lock_project(Path(td), shots=[
                _shot_entry('s01', 0.0, 2.5, hard_cut=False, elements='室内窗边'),
                _shot_entry('s02', 2.5, 5.0, hard_cut=False, elements='室内窗边'),
                _shot_entry('s03', 5.0, 7.5, hard_cut=True, elements='室外走廊'),
            ])
            with mock.patch('autoremake.plan.framing', return_value={}):
                plan_doc = P.build(p)
            write_json(p.a('production_plan.json'), plan_doc)

            # 同地点 s01->s02 绑定尾帧接力，换地点 s03 重新出首帧
            self.assertEqual(plan_doc['shots']['s01']['scene'], plan_doc['shots']['s02']['scene'])
            self.assertNotEqual(plan_doc['shots']['s02']['scene'], plan_doc['shots']['s03']['scene'])
            self.assertIsNone(plan_doc['shots']['s01']['kf_from_prev_tail'])
            self.assertEqual(plan_doc['shots']['s02']['kf_from_prev_tail'], 's01')
            self.assertIsNone(plan_doc['shots']['s03']['kf_from_prev_tail'])

            muse_calls = []

            def fake_muse(_p, _plan, kind, key, _prompt, _refs, _shot, out, **_kw):
                muse_calls.append(key)
                if kind == 'image':
                    return _make_png(out, (90, 120, 200))
                if 's01' in key:
                    return _make_two_tone_clip(out, 3.0, start_rgb=(30, 50, 210), end_rgb=(210, 190, 40))
                return _make_clip(out, 3.0, (120, 140, 160))

            with mock.patch('autoremake.produce._muse_job', side_effect=fake_muse), \
                 mock.patch('autoremake.produce.pick_window', return_value=0.0), \
                 mock.patch('autoremake.lockface.fullbody', return_value={'ok': True, 'detail': 'mock'}):
                res = produce.run_stage(p, mode='preview')

            self.assertEqual(res, 'completed')
            # s01 & s03 生成了首帧图片；s02 严禁重新生首帧，只能抽 s01 尾帧
            self.assertIn('kf_s01_c01', muse_calls)
            self.assertIn('kf_s03_c01', muse_calls)
            self.assertFalse(any(k.startswith('kf_s02_') for k in muse_calls))

            s02_kf = Path(produce.current(p, plan_doc, 's02')[0]['kf'])
            self.assertTrue(s02_kf.is_file())
            prov = read_json(s02_kf.with_name(s02_kf.name + '.muse.json'))
            self.assertEqual(prov['source'], 'MuseBridge-tail')
            kf_bgr = cv2.imread(str(s02_kf))
            # s01 尾帧是偏黄色 (R≈210, G≈190, B≈40) -> BGR 中 R>170, G>150, B<80
            self.assertGreater(int(kf_bgr[10, 10, 2]), 170)
            self.assertGreater(int(kf_bgr[10, 10, 1]), 150)
            self.assertLess(int(kf_bgr[10, 10, 0]), 80)

            # 篡改 plan：同地点去掉 kf_from_prev_tail 或跨地点错绑尾帧都必须在跑前被拦下
            bad_plan = json.loads(json.dumps(plan_doc))
            bad_plan['shots']['s02']['kf_from_prev_tail'] = None
            with mock.patch('autoremake.lockface.fullbody', return_value={'ok': True, 'detail': 'mock'}):
                with self.assertRaises(lockface.LockRuleError):
                    produce.generate(p, bad_plan, 's02')

            bad_plan2 = json.loads(json.dumps(plan_doc))
            bad_plan2['shots']['s03']['kf_from_prev_tail'] = 's02'
            with mock.patch('autoremake.lockface.fullbody', return_value={'ok': True, 'detail': 'mock'}):
                with self.assertRaises(lockface.LockRuleError):
                    produce.generate(p, bad_plan2, 's03')

    def test_rule2_character_description_identical_and_blocks_rewrite(self):
        with tempfile.TemporaryDirectory() as td:
            p, _ = _setup_lock_project(Path(td), shots=[
                _shot_entry('s01', 0.0, 2.5, hard_cut=False),
                _shot_entry('s02', 2.5, 5.0, hard_cut=True),
            ])
            with mock.patch('autoremake.plan.framing', return_value={}):
                plan_doc = P.build(p)

            block = lockface.character_block(read_json(p.config_path)['character'])
            self.assertEqual(plan_doc['character']['description'], block)
            for sid, sh in plan_doc['shots'].items():
                self.assertIn(block, sh['kf_prompt'])
                self.assertIn(block, sh['video_prompt'])

            # 被改写一个字就必须在跑前报错拦截，不能调用生图/生视频
            tampered = json.loads(json.dumps(plan_doc))
            tampered['shots']['s02']['video_prompt'] = tampered['shots']['s02']['video_prompt'].replace('黑长直', '金黄卷发')
            write_json(p.a('production_plan.json'), tampered)
            with mock.patch('autoremake.lockface.fullbody', return_value={'ok': True, 'detail': 'mock'}), \
                 mock.patch('autoremake.produce._muse_job') as mock_muse:
                with self.assertRaises(lockface.LockRuleError) as ctx:
                    produce.run_stage(p, mode='preview')
            self.assertIn('s02.video_prompt', str(ctx.exception))
            mock_muse.assert_not_called()

    def test_rule3_fullbody_ref_enforced_in_preflight_and_produce(self):
        if REAL_FULLBODY.is_file() and REAL_HEADSHOT.is_file():
            self.assertTrue(lockface.fullbody(REAL_FULLBODY)['ok'])
            self.assertFalse(lockface.fullbody(REAL_HEADSHOT)['ok'])

        with tempfile.TemporaryDirectory() as td:
            p, _ = _setup_lock_project(Path(td), shots=[_shot_entry('s01', 0.0, 2.5)])
            with mock.patch('autoremake.plan.framing', return_value={}):
                plan_doc = P.build(p)
            write_json(p.a('production_plan.json'), plan_doc)

            if REAL_HEADSHOT.is_file():
                cfg = read_json(p.config_path)
                cfg['character']['turnaround'] = str(REAL_HEADSHOT)
                write_json(p.config_path, cfg)
                p = Project(p.config_path)

                with mock.patch('autoremake.preflight._muse', return_value=('passed', 'ok')):
                    pf = preflight.run_preflight(p)
                self.assertEqual(pf['overall'], 'blocked')
                self.assertEqual(pf['checks']['fullbody_ref']['status'], 'blocked')

                with mock.patch('autoremake.produce._muse_job') as mock_muse:
                    with self.assertRaises(lockface.LockRuleError) as ctx:
                        produce.run_stage(p, mode='preview')
                self.assertIn('全身定妆照', str(ctx.exception))
                mock_muse.assert_not_called()

                # 换成真实全身三视图后通过预检
                cfg['character']['turnaround'] = str(REAL_FULLBODY)
                write_json(p.config_path, cfg)
                p_ok = Project(p.config_path)
                with mock.patch('autoremake.preflight._muse', return_value=('passed', 'ok')):
                    pf_ok = preflight.run_preflight(p_ok)
                self.assertEqual(pf_ok['checks']['fullbody_ref']['status'], 'passed')
            else:
                with mock.patch('autoremake.lockface.fullbody', return_value={'ok': False, 'detail': '不是全身照'}), \
                     mock.patch('autoremake.preflight._muse', return_value=('passed', 'ok')):
                    pf = preflight.run_preflight(p)
                self.assertEqual(pf['overall'], 'blocked')
                self.assertEqual(pf['checks']['fullbody_ref']['status'], 'blocked')

    def test_rule4_eye_hair_bangs_qa_rerolls_and_degrades_after_3_fails(self):
        if REAL_HEADSHOT.is_file() and REAL_BLACKEYE.is_file():
            ge = lockface.ref_traits([str(REAL_HEADSHOT)])
            be = lockface.ref_traits([str(REAL_BLACKEYE)])
            cmp_res = lockface.compare(ge, be, lockface.default_thresholds())
            self.assertIn('眼睛颜色', cmp_res['bad'])

        with tempfile.TemporaryDirectory() as td:
            p, _ = _setup_lock_project(Path(td), max_rerolls=3, shots=[
                _shot_entry('s01', 0.0, 2.5, elements='室内白墙'),
            ])
            with mock.patch('autoremake.plan.framing', return_value={}):
                plan_doc = P.build(p)
            write_json(p.a('production_plan.json'), plan_doc)
            _add_candidate(p, plan_doc, 's01', 'c01', (100, 120, 140))

            vision_calls = []

            def fake_vision(prompt, images):
                vision_calls.append(len(images))
                idx = len(vision_calls)
                if idx == 1:
                    return json.dumps({'face_visible': True, 'eye_color_match': False,
                                       'hair_style_match': True, 'bangs_match': True, 'issue': '瞳色偏棕'})
                if idx == 2:
                    return json.dumps({'face_visible': True, 'eye_color_match': True,
                                       'hair_style_match': False, 'bangs_match': True, 'issue': '变短发'})
                if idx == 3:
                    return json.dumps({'face_visible': True, 'eye_color_match': True,
                                       'hair_style_match': True, 'bangs_match': False, 'issue': '刘海消失'})
                return json.dumps({'face_visible': True, 'eye_color_match': True,
                                   'hair_style_match': True, 'bangs_match': True, 'issue': ''})

            gen_calls = []

            def fake_generate(proj, pl, sid, note='', reuse_kf=None, *, mode=None, shot_override=None):
                gen_calls.append({'sid': sid, 'note': note, 'degraded': bool(shot_override and shot_override.get('lockface_degraded')),
                                  'shot': shot_override})
                if shot_override:
                    # 降级后的中近景小动作仍必须原样保留人物描述
                    block = lockface.character_block(read_json(proj.config_path)['character'])
                    self.assertIn(block, shot_override['video_prompt'])
                    self.assertIn('中近景', shot_override['camera'])
                cid = f'c{len(gen_calls) + 1:02d}'
                return _add_candidate(proj, pl, sid, cid, (110, 130, 150))

            with mock.patch('autoremake.qa.A.image_embed', return_value=np.ones(4)), \
                 mock.patch('autoremake.qa.A.face_embed', return_value=np.ones(4)), \
                 mock.patch('autoremake.qa.A.face_cos', return_value=0.75), \
                 mock.patch('autoremake.qa.A.orig_hands', return_value=[]), \
                 mock.patch('autoremake.qa.A.hands_at_face', return_value=[]), \
                 mock.patch('autoremake.qa.composition', return_value=0.85), \
                 mock.patch('autoremake.qa.audit_formula', return_value=_formula_ok()), \
                 mock.patch('autoremake.lockface.B.ask_muse', side_effect=fake_vision), \
                 mock.patch('autoremake.produce.generate', side_effect=fake_generate):
                res = qa.run_stage(p, mode='final')

            self.assertEqual(res, 'completed')
            self.assertEqual(len(gen_calls), 3)
            self.assertIn('眼睛颜色与定妆照不一致', gen_calls[0]['note'])
            self.assertIn('换写法', gen_calls[1]['note'])
            # 连续失败 3 次后自动切换为中近景小动作并最终通过
            self.assertTrue(gen_calls[2]['degraded'])
            rep = read_json(p.a('qa_report.json'))
            self.assertEqual(rep['shots']['s01']['verdict'], 'pass')
            self.assertTrue(rep['shots']['s01']['lockface_degraded'])

    def test_rule5_plan_keeps_segments_around_4s_and_blocks_oversized(self):
        with tempfile.TemporaryDirectory() as td:
            # 1) 超长 10 秒段被拆成 <= 4 秒的 3 段，且同地点接力；4 个 1 秒碎拍被并成 4 秒 1 段
            p, _ = _setup_lock_project(Path(td), shots=[
                _shot_entry('s01', 0.0, 10.0, hard_cut=False, elements='室内窗边'),
                _shot_entry('s02', 10.0, 11.0, hard_cut=True, elements='室外街道'),
                _shot_entry('s03', 11.0, 12.0, hard_cut=False, elements='室外街道'),
                _shot_entry('s04', 12.0, 13.0, hard_cut=False, elements='室外街道'),
                _shot_entry('s05', 13.0, 14.0, hard_cut=False, elements='室外街道'),
            ])
            with mock.patch('autoremake.plan.framing', return_value={}):
                plan_doc = P.build(p)

            durs = [sh['dur'] for sh in plan_doc['shots'].values()]
            self.assertTrue(all(d <= lockface.SEG_MAX_S for d in durs), durs)
            # 10s 拆成 3 段 (~3.33s/段) + 4 个 1s 并成 1 段 (4.0s) = 4 段
            self.assertEqual(len(durs), 4)
            self.assertAlmostEqual(durs[-1], 4.0, places=2)
            self.assertEqual(plan_doc['shots']['s02']['kf_from_prev_tail'], 's01')
            self.assertEqual(plan_doc['shots']['s03']['kf_from_prev_tail'], 's02')
            self.assertIsNone(plan_doc['shots']['s04']['kf_from_prev_tail'])

            # 2) 强行塞入超长段（9s）应在 produce 前被拦下
            bad_plan = json.loads(json.dumps(plan_doc))
            bad_plan['shots']['s01']['dur'] = 9.0
            with mock.patch('autoremake.lockface.fullbody', return_value={'ok': True, 'detail': 'mock'}):
                with self.assertRaises(lockface.LockRuleError) as ctx:
                    produce.generate(p, bad_plan, 's01')
            self.assertIn('单段时长', str(ctx.exception))


if __name__ == '__main__':
    unittest.main()
