"""Tests for fine-grained breakdown, narrative-first prediction table, and continuous plan routing."""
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

PIPELINE_DIR = Path(__file__).resolve().parents[1] / 'pipeline'
if str(PIPELINE_DIR) not in sys.path:
    sys.path.insert(0, str(PIPELINE_DIR))

from autoremake import breakdown as B  # noqa: E402
from autoremake import plan as P  # noqa: E402
from autoremake import produce  # noqa: E402
from autoremake.core import Project, ffprobe, read_json, write_json  # noqa: E402


def _make_segmented_video(path: Path, segments: list[tuple[float, tuple[int, int, int]]],
                          w: int = 120, h: int = 216, fps: int = 24) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    pr = subprocess.Popen(
        ['ffmpeg', '-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', f'{w}x{h}',
         '-r', str(fps), '-i', '-', '-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100',
         '-t', f'{sum(d for d, _ in segments):.3f}', '-c:v', 'libx264', '-crf', '23',
         '-pix_fmt', 'yuv420p', '-c:a', 'aac', str(path)],
        stdin=subprocess.PIPE,
    )
    for dur, rgb in segments:
        n = max(1, round(dur * fps))
        raw = np.full((h, w, 3), rgb, dtype=np.uint8).tobytes()
        for _ in range(n):
            pr.stdin.write(raw)
    pr.stdin.close()
    assert pr.wait() == 0, f'ffmpeg failed for {path}'
    return path


def _make_png(path: Path, rgb: tuple[int, int, int] = (200, 180, 170), w: int = 64, h: int = 64) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    img = np.full((h, w, 3), rgb, dtype=np.uint8)
    cv2.imwrite(str(path), cv2.cvtColor(img, cv2.COLOR_RGB2BGR))
    return path


def _setup_project(root: Path, src_vid: Path) -> Project:
    face_ref = _make_png(root / 'face.png')
    turnaround = _make_png(root / 'turnaround.png')
    cfg_path = root / 'project.json'
    write_json(cfg_path, {
        'name': 'test-fine-breakdown',
        'workdir': str(root),
        'needs': ['muse'],
        'mode': 'pipeline',
        'source': {'video': str(src_vid), 'title': '测试长镜转场'},
        'character': {
            'face_ref': str(face_ref),
            'turnaround': str(turnaround),
            'face_anchor': '灰瞳白皮长发',
            'wardrobe': '米色针织上衣、黑色短裙',
        },
        'forbidden_words': ['glare'],
        'muse': {'concurrency': 2, 'seconds': 10, 'aspect_ratio': '9:16'},
        'qa': {'face_min': 0.363, 'expr_diff_max': 0.4, 'composition_review': 0.4, 'max_rerolls': 0},
    })
    p = Project(cfg_path)
    write_json(p.a('research_brief.json'), {
        'schema': 'autoremake.research_brief.v1',
        'url': 'https://v.douyin.com/test/',
        'video': str(src_vid),
        'title': '测试长镜转场',
        'why': '单测',
    })
    return p


class FineBreakdownAndPlanTests(unittest.TestCase):
    def test_normalize_beats_preserves_hard_cuts_and_splits_oversized_spans(self):
        coarse = [
            {'id': 'c01', 'start': 0.0, 'end': 6.0, 'dur': 6.0},
            {'id': 'c02', 'start': 6.0, 'end': 6.54, 'dur': 0.54},
            {'id': 'c03', 'start': 6.54, 'end': 9.05, 'dur': 2.51},
        ]
        # Case 1: Muse splits c01 into 4 beats and c03 into 2 beats
        muse_beats = [
            {'start': 0.0, 'end': 1.6, 'beat_role': '起势', 'beat_goal': '扫走前半桌面纸币'},
            {'start': 1.6, 'end': 3.5, 'beat_role': '推进', 'beat_goal': '扫走后半桌面金链与口红'},
            {'start': 3.5, 'end': 4.8, 'beat_role': '转场准备', 'beat_goal': '抬起长筒对准镜头'},
            {'start': 4.8, 'end': 6.0, 'beat_role': '遮挡逼近', 'beat_goal': '筒口贴近镜头填满画面'},
            {'start': 6.0, 'end': 6.54, 'beat_role': '遮挡过渡', 'beat_goal': '筒内变黑完成空间跳转'},
            {'start': 6.54, 'end': 7.8, 'beat_role': '反转起势', 'beat_goal': '包内圆孔微光试探'},
            {'start': 7.8, 'end': 9.05, 'beat_role': '反转揭示', 'beat_goal': '拉开拉链光束照亮失物'},
        ]
        norm = B.normalize_beats(muse_beats, coarse, 9.05, [5.2, 6.0, 7.5])
        self.assertEqual(len(norm), 7)
        self.assertEqual(norm[0]['start'], 0.0)
        self.assertEqual(norm[-1]['end'], 9.05)
        self.assertTrue(all(a['end'] == b['start'] for a, b in zip(norm, norm[1:])))
        self.assertTrue(all(s['dur'] <= B.MAX_BEAT_S for s in norm))
        self.assertTrue(norm[4]['is_hard_cut_start'])
        self.assertTrue(norm[3]['is_hard_cut_end'])

        # Case 2: Fallback subdivision if Muse fails to split a 6s long shot
        fallback = B.normalize_beats([{'start': 0.0, 'end': 6.0, 'beat_role': '未拆'}], coarse, 9.05, [1.5, 3.0, 4.5, 7.8])
        self.assertGreaterEqual(len(fallback), 6)
        self.assertTrue(all(s['dur'] <= B.MAX_BEAT_S for s in fallback))
        self.assertTrue(any(s['start'] == 6.0 and s['is_hard_cut_start'] for s in fallback))

    def test_breakdown_and_plan_end_to_end_continuity_and_flow_routing(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            vid = _make_segmented_video(root / 'src.mp4', [
                (6.0, (220, 220, 220)),
                (0.6, (10, 10, 10)),
                (2.4, (90, 70, 50)),
            ])
            p = _setup_project(root, vid)
            meta = ffprobe(vid)
            fake_rea = (
                [{'start': 0.0, 'end': 6.0, 'image_source': 'ai_image', 'description': '女人在桌后用管子吸走物品并推近镜头'},
                 {'start': 6.0, 'end': 6.6, 'image_source': 'ai_image', 'description': '管内黑场过渡'},
                 {'start': 6.6, 'end': 9.0, 'image_source': 'ai_image', 'description': '毛绒包内拉开光束照亮物品'}],
                {},
                [1.5, 3.0, 4.5, 6.0, 7.8],
            )
            prompts_seen = []

            def fake_ask(prompt, images):
                prompts_seen.append((prompt, len(images)))
                if '第一步：先理清整个视频在讲什么' in prompt:
                    return json.dumps({
                        'tone': '搞笑',
                        'narrative': {
                            'story_summary': '女生用长筒把桌上贵重物品全部吸走，随后筒口怼向镜头黑屏跳转，切入毛绒包内部揭示物品全藏在包里。',
                            'visual_logic': '桌面清空→筒口逼近遮挡→全黑转场→包内小孔透光并拉开拉链照亮同批物品',
                            'twist_mechanism': '管口遮挡镜头完成外部到包内的空间穿越反转',
                            'hook': '长筒现场吸走现金金链与口红',
                            'continuity_anchors': ['棕色毛绒手提包', '成捆纸币/金链/红色口红/车钥匙'],
                        },
                        'beats': [
                            {'start': 0.0, 'end': 1.8, 'beat_role': '起势', 'beat_goal': '吸走桌面纸币',
                             'transition_from_prev': '开场站定', 'transition_to_next': '继续往桌右侧清扫剩余物品'},
                            {'start': 1.8, 'end': 3.8, 'beat_role': '推进', 'beat_goal': '吸走金链口红车钥匙直至桌面清空',
                             'transition_from_prev': '紧接纸币被吸走位置继续移动管口', 'transition_to_next': '桌面已空准备抬筒'},
                            {'start': 3.8, 'end': 6.0, 'beat_role': '遮挡逼近', 'beat_goal': '双手抬筒逼近镜头直至筒口占满画面',
                             'transition_from_prev': '从桌面上方直接抬起同一米色长筒', 'transition_to_next': '筒口贴近镜头切入全黑筒腔'},
                            {'start': 6.0, 'end': 6.6, 'beat_role': '遮挡过渡', 'beat_goal': '筒腔虚化迅速变黑',
                             'transition_from_prev': '与上一拍筒口圆环颜色对齐', 'transition_to_next': '黑场切入毛绒包内微光'},
                            {'start': 6.6, 'end': 7.8, 'beat_role': '反转起势', 'beat_goal': '棕色毛绒内壁中心微孔透光',
                             'transition_from_prev': '全黑画面中心出现圆孔微光', 'transition_to_next': '竖直亮缝打开照入包底'},
                            {'start': 7.8, 'end': 9.0, 'beat_role': '反转揭示', 'beat_goal': '竖直光束照亮同批纸币金链口红车钥匙',
                             'transition_from_prev': '紧接微孔上方竖直缝隙打开', 'transition_to_next': '定格收尾'},
                        ],
                    }, ensure_ascii=False)
                # Stage 2 table
                ids = ['s01', 's02', 's03', 's04', 's05', 's06']
                shots_out = []
                for idx, sid in enumerate(ids):
                    shots_out.append({
                        'id': sid,
                        'beat_role': f'作用{idx + 1}',
                        'camera': '中景·平视·固定镜头' if idx < 2 else '特写·平视·推镜',
                        'camera_motion': '固定' if idx < 2 else '前推逼近镜头',
                        'start_pose': f'起势{sid}',
                        'process': f'过程{sid}',
                        'end_pose': f'收尾{sid}→切入下一拍',
                        'next_prediction': f'下一步进入{ids[idx + 1]}' if idx + 1 < len(ids) else '定格结束',
                        'handoff_to_next': '尾帧共享给下一镜作首帧动作接' if idx in (0, 1, 4) else '遮挡黑场切入',
                        'continuity_anchor': '棕色毛绒包与桌上同批四件道具',
                        'recommended_route': 'muse_full' if idx == 0 else 'flow_first_last',
                        'route_reason': '需要首尾帧强衔接',
                        'expression': '嘴唇微抿 1',
                        'gaze': '看桌面',
                        'speed': '中速',
                        'elements': '白布桌、长筒、棕色毛绒包',
                        'sound': '吸尘声',
                        'why': '制造反转',
                        'keep': '道具逐件消失',
                        'has_person': idx < 3,
                    })
                return json.dumps({'tone': '搞笑', 'shots': shots_out}, ensure_ascii=False)

            with mock.patch('autoremake.breakdown.rea_methods', return_value=fake_rea), \
                 mock.patch('autoremake.breakdown.ask_muse', side_effect=fake_ask):
                res = B.run_stage(p)
            self.assertEqual(res, 'completed')
            self.assertEqual(len(prompts_seen), 2)
            self.assertIn('整片在讲什么', prompts_seen[1][0])

            bd = read_json(p.a('breakdown.json'))
            self.assertEqual(len(bd['shots']), 6)
            self.assertIn('毛绒包', bd['narrative']['story_summary'])
            self.assertTrue(all(s['dur'] <= B.MAX_BEAT_S for s in bd['shots']))
            md = p.a('breakdown.md').read_text(encoding='utf-8')
            self.assertIn('## 整片叙事与视觉逻辑总述', md)
            self.assertIn('## 逐拍详细拆解与衔接预测表', md)
            self.assertIn('下一步预测', md)
            self.assertIn('与下一镜无缝衔接', md)

            # Now run plan.run_stage and verify continuity + Flow/first-last routing
            with mock.patch('autoremake.plan.framing', return_value={}):
                plan_res = P.run_stage(p)
            self.assertEqual(plan_res, 'completed')
            plan_doc = read_json(p.a('production_plan.json'))
            self.assertEqual(plan_doc['narrative']['story_summary'], bd['narrative']['story_summary'])
            s02 = plan_doc['shots']['s02']
            s03 = plan_doc['shots']['s03']
            self.assertEqual(s02['route'], 'flow_first_last')
            self.assertIsNotNone(s02['end_kf_prompt'])
            self.assertIn('图2是定稿人物的脸', s02['end_kf_prompt'])
            self.assertIn('图1是首帧', s02['end_kf_prompt'])
            self.assertIn('整片在讲什么', s02['video_prompt'])
            self.assertIn('承接上一拍', s02['kf_prompt'])
            self.assertIn('衔接下一拍目标', s02['video_prompt'])
            self.assertEqual(s03['chain_prev'], 'shared_boundary')
            self.assertEqual(s03['shared_prev_kf_from'], 's02')

    def test_produce_flow_first_last_scales_duration_and_reuses_shared_boundary(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            src = _make_segmented_video(root / 'src.mp4', [(1.5, (180, 180, 180)), (1.5, (80, 80, 80))])
            p = _setup_project(root, src)
            raw_3s = _make_segmented_video(root / 'flow_raw_3s.mp4', [(1.5, (200, 100, 100)), (1.5, (100, 200, 100))])
            plan_doc = {
                'schema': 'autoremake.production_plan.v1',
                'tone': '搞笑',
                'narrative': {'story_summary': '测试首尾帧缩放衔接'},
                'character': read_json(p.config_path)['character'],
                'source_video': str(src),
                'forbidden_words': [],
                'output': {'width': 120, 'height': 216, 'fps': 24.0},
                'shots': {
                    's01': {
                        'id': 's01', 'orig_shot': 's01 0.00-1.50s', 'start': 0.0, 'end': 1.5, 'dur': 1.5,
                        'route': 'flow_first_last', 'engine': 'flow', 'shared_prev_kf_from': None,
                        'has_person': False, 'need_face': False, 'expr_target': None,
                        'camera': '特写', 'expression': '看不出', 'action': '推进',
                        'kf_prompt': 'kf1', 'end_kf_prompt': 'ekf1', 'video_prompt': 'vp1',
                    },
                    's02': {
                        'id': 's02', 'orig_shot': 's02 1.50-3.00s', 'start': 1.5, 'end': 3.0, 'dur': 1.5,
                        'route': 'flow_first_last', 'engine': 'flow', 'shared_prev_kf_from': 's01',
                        'has_person': False, 'need_face': False, 'expr_target': None,
                        'camera': '特写', 'expression': '看不出', 'action': '揭示',
                        'kf_prompt': 'kf2', 'end_kf_prompt': 'ekf2', 'video_prompt': 'vp2',
                    },
                },
            }
            write_json(p.a('production_plan.json'), plan_doc)
            write_json(p.a('breakdown.json'), {
                'schema': 'autoremake.breakdown.v1',
                'source': {'video': str(src), 'width': 120, 'height': 216, 'fps': 24.0, 'duration': 3.0},
                'shots': [],
            })

            muse_calls = []

            def fake_muse(_p, _plan, kind, key, _prompt, _refs, _shot, out, **_kw):
                muse_calls.append(key)
                rgb = (220, 40, 40) if key.startswith('ekf_s01') else (40, 220, 40)
                return _make_png(out, rgb)

            flow_calls = []

            def fake_flow(_p, _plan, key, _prompt, first_frame, end_frame, dur_s, out):
                flow_calls.append((key, first_frame, end_frame, dur_s))
                out.parent.mkdir(parents=True, exist_ok=True)
                out.write_bytes(raw_3s.read_bytes())
                return out

            with mock.patch('autoremake.produce._muse_job', side_effect=fake_muse), \
                 mock.patch('autoremake.produce._flow_job', side_effect=fake_flow):
                c1 = produce.generate(p, plan_doc, 's01', mode='preview')
                c2 = produce.generate(p, plan_doc, 's02', mode='preview')

            self.assertEqual(c1['status'], 'ok')
            self.assertEqual(c2['status'], 'ok')
            self.assertEqual(len(flow_calls), 2)
            # s02 reused s01's end_kf as its kf, so Muse was NOT called for kf_s02
            self.assertNotIn('kf_s02_c01', muse_calls)
            # s01 clip was time-scaled from 3s to 1.5s, preserving both red start and green end!
            clip_dur = ffprobe(Path(c1['clip']))['duration']
            self.assertAlmostEqual(clip_dur, 1.5, delta=0.15)
            cap = cv2.VideoCapture(c1['clip'])
            ok, first_bgr = cap.read()
            self.assertTrue(ok)
            n_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
            cap.set(cv2.CAP_PROP_POS_FRAMES, max(0, n_frames - 1))
            ok2, last_bgr = cap.read()
            cap.release()
            self.assertTrue(ok2)
            # First frame was reddish (BGR: R>150, G<140); last frame was greenish (G>150, R<140)
            self.assertGreater(int(first_bgr[0, 0, 2]), 150)
            self.assertGreater(int(last_bgr[0, 0, 1]), 150)

    def test_ekf_and_shared_boundary_pass_real_muse_order_gate_with_person(self):
        from autoremake.core import MUSE_DIR
        if MUSE_DIR not in sys.path:
            sys.path.insert(0, MUSE_DIR)
        import muse_local_client as mlc
        import muse_order

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            src = _make_segmented_video(root / 'src.mp4', [(1.5, (180, 180, 180)), (1.5, (80, 80, 80))])
            p = _setup_project(root, src)
            raw_vid = _make_segmented_video(root / 'raw_vid.mp4', [(3.0, (120, 140, 160))])
            write_json(p.a('breakdown.json'), {
                'schema': 'autoremake.breakdown.v1',
                'tone': '燃',
                'narrative': {'story_summary': '少女与机甲并肩立于云端', 'continuity_anchors': ['长发被风吹向一侧']},
                'source': {'video': str(src), 'width': 120, 'height': 216, 'fps': 24.0, 'duration': 3.0},
                'shots': [
                    {
                        'id': 's01', 'start': 0.0, 'end': 1.5, 'dur': 1.5,
                        'has_person': True, 'face_ratio': 1.0, 'method': 'full',
                        'is_hard_cut_start': False, 'transition_to_next': '尾帧直接接下一拍',
                        'table': {
                            'camera': '近景·平视·长焦镜头', 'camera_motion': '固定',
                            'start_pose': '少女侧立', 'process': '长发随风扬起',
                            'end_pose': '长发向后展开→切入下一拍',
                            'next_prediction': '风势继续增强',
                            'handoff_to_next': '尾帧共享给下一镜作首帧动作接',
                            'recommended_route': 'flow_first_last',
                            'expression': '平静 1', 'gaze': '平视', 'speed': '中速',
                            'elements': '云端、机甲轮廓', 'keep': '侧脸稳定',
                        },
                    },
                    {
                        'id': 's02', 'start': 1.5, 'end': 3.0, 'dur': 1.5,
                        'has_person': True, 'face_ratio': 1.0, 'method': 'full',
                        'is_hard_cut_start': False, 'transition_from_prev': '紧接上一拍尾帧动作继续',
                        'table': {
                            'camera': '近景·平视·长焦镜头', 'camera_motion': '固定',
                            'start_pose': '长发向后展开', 'process': '少女抬眸望向机甲',
                            'end_pose': '定格远眺',
                            'next_prediction': '收尾', 'handoff_to_next': '定格收尾',
                            'recommended_route': 'muse_full',
                            'expression': '平静 1', 'gaze': '远眺', 'speed': '中速',
                            'elements': '云端、机甲轮廓', 'keep': '同人物同机位',
                        },
                    },
                ],
            })
            p.a('breakdown.md').write_text('# test breakdown\n', encoding='utf-8')
            with mock.patch('autoremake.plan.framing', return_value={}):
                plan_doc = P.build(p)
            write_json(p.a('production_plan.json'), plan_doc)

            self.assertEqual(plan_doc['shots']['s01']['route'], 'flow_first_last')
            self.assertEqual(plan_doc['shots']['s02']['route'], 'muse_full')
            self.assertEqual(plan_doc['shots']['s02']['shared_prev_kf_from'], 's01')
            self.assertIn('图2', plan_doc['shots']['s01']['end_kf_prompt'])

            submitted_keys = []

            def fake_request(self, method, path, **kw):
                if path == '/health':
                    return {'ok': True, 'queued_or_running': 0, 'max_queued': 5}
                submitted_keys.append((path, len((kw.get('json') or {}).get('images') or [])))
                return {'id': f'mock_{len(submitted_keys)}'}

            def fake_poll(self, kind, task_id, **_kw):
                return {'result': {'url': f'http://mock/{kind}/{task_id}'}}

            def fake_download(self, url, dest):
                dest = Path(dest)
                if dest.suffix == '.mp4':
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    dest.write_bytes(raw_vid.read_bytes())
                else:
                    _make_png(dest, (160, 170, 180))
                muse_order.write_provenance(dest, media_url=url)
                return dest

            def fake_flow(_p, _plan, key, _prompt, first_frame, end_frame, dur_s, out):
                out.parent.mkdir(parents=True, exist_ok=True)
                out.write_bytes(raw_vid.read_bytes())
                return out

            with mock.patch.object(mlc.LocalMuseClient, 'request_json', fake_request), \
                 mock.patch.object(mlc.LocalMuseClient, 'poll_task', fake_poll), \
                 mock.patch.object(mlc.LocalMuseClient, 'download_media', fake_download), \
                 mock.patch('autoremake.produce._flow_job', side_effect=fake_flow), \
                 mock.patch('autoremake.produce.pick_window', return_value=0.0), \
                 mock.patch('autoremake.lockface.fullbody', return_value={'ok': True, 'detail': 'mock'}):
                c1 = produce.generate(p, plan_doc, 's01', mode='preview')
                c2 = produce.generate(p, plan_doc, 's02', mode='preview')

            self.assertEqual(c1['status'], 'ok', c1.get('error'))
            self.assertEqual(c2['status'], 'ok', c2.get('error'))
            # s01 ran kf (2 refs) + ekf (3 refs); s02 reused s01's end_kf and ran video (2 refs)
            self.assertEqual(submitted_keys, [
                ('/v1/images/generations', 2),
                ('/v1/images/generations', 3),
                ('/v1/videos', 2),
            ])
            self.assertEqual(muse_order.check_order(read_json(p.assets / 'muse_order.json')), [])

    def test_landscape_aspect_ratio_scene_locks_and_dag_parallel_shared_boundary(self):
        from autoremake.core import MUSE_DIR
        if MUSE_DIR not in sys.path:
            sys.path.insert(0, MUSE_DIR)
        import muse_local_client as mlc
        import muse_order

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            src = _make_segmented_video(
                root / 'src_16x9.mp4',
                [(1.0, (180, 180, 180)), (1.0, (80, 80, 80)), (1.0, (40, 90, 140))],
                w=320, h=180,
            )
            p = _setup_project(root, src)
            raw_vid = _make_segmented_video(root / 'raw_16x9.mp4', [(3.0, (120, 140, 160))], w=320, h=180)
            write_json(p.a('breakdown.json'), {
                'schema': 'autoremake.breakdown.v1',
                'tone': '治愈',
                'narrative': {'story_summary': '少女从现代石墙进入古装室内'},
                'source': {'video': str(src), 'width': 320, 'height': 180, 'fps': 24.0, 'duration': 3.0},
                'shots': [
                    {
                        'id': 's01', 'start': 0.0, 'end': 1.0, 'dur': 1.0,
                        'has_person': True, 'face_ratio': 1.0, 'method': 'ai_image',
                        'is_hard_cut_start': False, 'transition_to_next': '低头闭眼接下一拍',
                        'table': {
                            'camera': '近景·平视', 'camera_motion': '固定',
                            'start_pose': '靠墙直视', 'process': '缓缓闭眼',
                            'end_pose': '闭眼低头→切入下一拍',
                            'next_prediction': '转入暗部', 'handoff_to_next': '尾帧共享给下一镜作首帧',
                            'recommended_route': 'flow_first_last',
                            'expression': '闭眼 1', 'gaze': '直视后下移', 'speed': '极慢',
                            'elements': '斑驳石墙、米色围巾', 'keep': '保持构图',
                        },
                    },
                    {
                        'id': 's02', 'start': 1.0, 'end': 2.0, 'dur': 1.0,
                        'has_person': True, 'face_ratio': 0.8, 'method': 'ai_image',
                        'is_hard_cut_start': False, 'transition_from_prev': '紧接上一拍',
                        'table': {
                            'camera': '近景·平视', 'camera_motion': '轻微侧移',
                            'start_pose': '闭眼低头', 'process': '继续侧转',
                            'end_pose': '侧脸暗部', 'next_prediction': '硬切',
                            'handoff_to_next': '硬切', 'recommended_route': 'flow_first_last',
                            'expression': '闭眼 1', 'gaze': '无', 'speed': '慢',
                            'elements': '斑驳石墙、门框暗部', 'keep': '连续闭眼',
                        },
                    },
                    {
                        'id': 's03', 'start': 2.0, 'end': 3.0, 'dur': 1.0,
                        'has_person': False, 'face_ratio': 0.0, 'method': 'ai_image',
                        'is_hard_cut_start': True, 'transition_from_prev': '硬切转场',
                        'table': {
                            'camera': '中景·平视', 'camera_motion': '固定',
                            'start_pose': '古装室内空镜窗灯', 'process': '灯光微闪',
                            'end_pose': '窗灯定格', 'next_prediction': '结束',
                            'handoff_to_next': '定格', 'recommended_route': 'flow_first_last',
                            'expression': '看不出', 'gaze': '看不出', 'speed': '静止',
                            'elements': '木窗框、宫灯', 'keep': '画面无人物',
                        },
                    },
                ],
            })
            p.a('breakdown.md').write_text('# test breakdown\n', encoding='utf-8')
            with mock.patch('autoremake.plan.framing', return_value={}):
                plan_doc = P.build(p)
            write_json(p.a('production_plan.json'), plan_doc)

            self.assertEqual(plan_doc['aspect_ratio'], '16:9')
            self.assertIn('横屏写实人像摄影', plan_doc['shots']['s01']['kf_prompt'])
            self.assertIn('横屏写实摄影', plan_doc['shots']['s03']['kf_prompt'])
            self.assertEqual(plan_doc['shots']['s01']['scene'], plan_doc['shots']['s02']['scene'])
            self.assertNotEqual(plan_doc['shots']['s02']['scene'], plan_doc['shots']['s03']['scene'])

            # Seed stale legacy order entry without scene to verify _order_entry prunes it
            write_json(p.assets / 'muse_order.json', {
                'project': p.cfg['name'], 'aspect_ratio': '9:16', 'seconds': 10,
                'character': plan_doc['character'], 'shots': {'kf_s01_legacy': {'kind': 'image'}},
            })

            muse_keys = []

            def fake_request(self, method, path, **kw):
                if path == '/health':
                    return {'ok': True, 'queued_or_running': 0, 'max_queued': 5}
                muse_keys.append(path)
                return {'id': f'mock_{len(muse_keys)}'}

            def fake_poll(self, kind, task_id, **_kw):
                return {'result': {'url': f'http://mock/{kind}/{task_id}'}}

            def fake_download(self, url, dest):
                _make_png(Path(dest), (160, 170, 180))
                muse_order.write_provenance(Path(dest), media_url=url)
                return len(Path(dest).read_bytes())

            def fake_flow(_p, _plan, key, _prompt, first_frame, end_frame, dur_s, out):
                out.parent.mkdir(parents=True, exist_ok=True)
                out.write_bytes(raw_vid.read_bytes())
                return out

            with mock.patch.object(mlc.LocalMuseClient, 'request_json', fake_request), \
                 mock.patch.object(mlc.LocalMuseClient, 'poll_task', fake_poll), \
                 mock.patch.object(mlc.LocalMuseClient, 'download_media', fake_download), \
                 mock.patch('autoremake.produce._flow_job', side_effect=fake_flow), \
                 mock.patch('autoremake.lockface.fullbody', return_value={'ok': True, 'detail': 'mock'}):
                res = produce.run_stage(p, mode='preview')

            self.assertEqual(res, 'completed')
            # s01 (kf + ekf) + s02 (reused s01 ekf -> only ekf!) + s03 (kf + ekf) = 5 image requests, NOT 6!
            self.assertEqual(len(muse_keys), 5)
            order = read_json(p.assets / 'muse_order.json')
            self.assertEqual(order['aspect_ratio'], '16:9')
            self.assertNotIn('kf_s01_legacy', order['shots'])
            self.assertEqual(muse_order.check_order(order), [])

    def test_flow_unsafe_rejection_falls_back_to_muse_video_and_passes_order_gate(self):
        from autoremake.core import MUSE_DIR
        if MUSE_DIR not in sys.path:
            sys.path.insert(0, MUSE_DIR)
        import muse_local_client as mlc
        import muse_order

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            src = _make_segmented_video(root / 'src.mp4', [(1.2, (180, 180, 180))], w=320, h=180)
            p = _setup_project(root, src)
            raw_vid = _make_segmented_video(root / 'raw_vid.mp4', [(3.0, (120, 140, 160))], w=320, h=180)
            write_json(p.a('breakdown.json'), {
                'schema': 'autoremake.breakdown.v1',
                'tone': '治愈',
                'narrative': {'story_summary': '少女在室内静坐'},
                'source': {'video': str(src), 'width': 320, 'height': 180, 'fps': 24.0, 'duration': 1.2},
                'shots': [{
                    'id': 's01', 'start': 0.0, 'end': 1.2, 'dur': 1.2,
                    'has_person': True, 'face_ratio': 1.0, 'method': 'ai_image',
                    'is_hard_cut_start': False,
                    'table': {
                        'camera': '中近景·俯拍', 'camera_motion': '固定',
                        'start_pose': '闭目低头', 'process': '缓缓抬头',
                        'end_pose': '直视镜头', 'next_prediction': '结束',
                        'handoff_to_next': '定格', 'recommended_route': 'flow_first_last',
                        'expression': '平静 1', 'gaze': '直视', 'speed': '极慢',
                        'elements': '蓝色靠垫、木窗框', 'keep': '保持构图',
                    },
                }],
            })
            p.a('breakdown.md').write_text('# test\n', encoding='utf-8')
            with mock.patch('autoremake.plan.framing', return_value={}):
                plan_doc = P.build(p)
            write_json(p.a('production_plan.json'), plan_doc)

            submitted_paths = []

            def fake_request(self, method, path, **kw):
                if path == '/health':
                    return {'ok': True, 'queued_or_running': 0, 'max_queued': 5}
                submitted_paths.append(path)
                return {'id': f'mock_{len(submitted_paths)}'}

            def fake_poll(self, kind, task_id, **_kw):
                return {'result': {'url': f'http://mock/{kind}/{task_id}'}}

            def fake_download(self, url, dest):
                dest = Path(dest)
                if dest.suffix == '.mp4':
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    dest.write_bytes(raw_vid.read_bytes())
                else:
                    _make_png(dest, (160, 170, 180))
                muse_order.write_provenance(dest, media_url=url)
                return len(dest.read_bytes())

            with mock.patch.object(mlc.LocalMuseClient, 'request_json', fake_request), \
                 mock.patch.object(mlc.LocalMuseClient, 'poll_task', fake_poll), \
                 mock.patch.object(mlc.LocalMuseClient, 'download_media', fake_download), \
                 mock.patch('autoremake.produce._flow_job', side_effect=RuntimeError('PUBLIC_ERROR_UNSAFE_GENERATION')), \
                 mock.patch('autoremake.produce.pick_window', return_value=0.0), \
                 mock.patch('autoremake.lockface.fullbody', return_value={'ok': True, 'detail': 'mock'}):
                cand = produce.generate(p, plan_doc, 's01', mode='preview')

            self.assertEqual(cand['status'], 'ok', cand.get('error'))
            self.assertEqual(submitted_paths, ['/v1/images/generations', '/v1/images/generations', '/v1/videos'])
            self.assertEqual(muse_order.check_order(read_json(p.assets / 'muse_order.json')), [])


if __name__ == '__main__':
    unittest.main()
