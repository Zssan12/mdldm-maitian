"""Tests for autoremake preview vs final delivery modes."""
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

from autoremake import __main__ as cli  # noqa: E402
from autoremake import edit, hq, lockface, plan as P, produce, publish, qa  # noqa: E402
from autoremake.core import Project, fingerprint, read_json, write_json  # noqa: E402


def _make_clip(path: Path, dur: float, rgb: tuple[int, int, int], w: int = 120, h: int = 216, fps: int = 24) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    n = max(2, round(dur * fps))
    frame = np.full((h, w, 3), rgb, dtype=np.uint8)
    pr = subprocess.Popen(
        ['ffmpeg', '-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', f'{w}x{h}',
         '-r', str(fps), '-i', '-', '-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100',
         '-t', f'{dur:.3f}', '-c:v', 'libx264', '-crf', '23', '-pix_fmt', 'yuv420p', '-c:a', 'aac', str(path)],
        stdin=subprocess.PIPE,
    )
    raw = frame.tobytes()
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


def _setup_project(root: Path, *, max_rerolls: int = 2) -> tuple[Project, dict, dict]:
    src_vid = _make_clip(root / 'source.mp4', 1.0, (240, 240, 240))
    face_ref = _make_png(root / 'face.png')
    turnaround = _make_png(root / 'turnaround.png')
    cfg_path = root / 'project.json'
    cfg = {
        'name': 'test-remake',
        'workdir': str(root),
        'needs': ['muse'],
        'mode': 'pipeline',
        'source': {'video': str(src_vid)},
        'character': {
            'face_ref': str(face_ref),
            'turnaround': str(turnaround),
            'face_anchor': 'test face',
            'wardrobe': 'test dress',
        },
        'forbidden_words': [],
        'muse': {
            'concurrency': 2,
            'seconds': 10,
            'aspect_ratio': '9:16',
            'preview_slot_wait_seconds': 0.05,
        },
        'qa': {
            'face_min': 0.45,
            'expr_diff_max': 0.4,
            'composition_review': 0.4,
            'max_rerolls': max_rerolls,
            'comp_jump_max': 1.0,
            'comp_sticker_iou_min': 0.5,
        },
        'publish': {'group': 'hao2'},
    }
    write_json(cfg_path, cfg)
    p = Project(cfg_path)
    bd = {
        'schema': 'autoremake.breakdown.v1',
        'source': {'video': str(src_vid), 'width': 120, 'height': 216, 'fps': 24.0, 'duration': 1.0},
        'tone': '搞怪卖萌',
        'bpm': 120.0,
        'beats': [0.0, 0.5],
        'shots': [
            {'id': 's01', 'start': 0.0, 'end': 0.5, 'dur': 0.5, 'method': 'photo', 'has_person': True},
            {'id': 's02', 'start': 0.5, 'end': 1.0, 'dur': 0.5, 'method': 'photo', 'has_person': True},
        ],
    }
    write_json(p.a('breakdown.json'), bd)
    char_desc = lockface.character_block(cfg['character'])
    pplan = {
        'schema': 'autoremake.production_plan.v1',
        'tone': '搞怪卖萌',
        'character': {**cfg['character'], 'description': char_desc},
        'source_video': str(src_vid),
        'forbidden_words': [],
        'output': {'width': 120, 'height': 216, 'fps': 24.0},
        'shots': {
            's01': {
                'id': 's01', 'orig_shot': 's01 0.00-0.50s', 'start': 0.0, 'end': 0.5, 'dur': 0.5,
                'route': 'muse_full', 'has_person': True, 'need_face': True, 'expr_target': None,
                'camera': '平视', 'expression': '抿嘴', 'action': '点头',
                'kf_prompt': f'{char_desc}kf1', 'video_prompt': f'{char_desc}v1',
            },
            's02': {
                'id': 's02', 'orig_shot': 's02 0.50-1.00s', 'start': 0.5, 'end': 1.0, 'dur': 0.5,
                'route': 'muse_full', 'has_person': True, 'need_face': True, 'expr_target': None,
                'camera': '平视', 'expression': '嘟嘴', 'action': '挥手',
                'kf_prompt': f'{char_desc}kf2', 'video_prompt': f'{char_desc}v2',
            },
        },
    }
    write_json(p.a('production_plan.json'), pplan)
    return p, bd, pplan


def _add_candidate(p: Project, pplan: dict, sid: str, cid: str, rgb: tuple[int, int, int], *,
                   spec_hash: str | None = None, status: str = 'ok') -> dict:
    clip = _make_clip(p.assets / 'shots' / sid / cid / 'shot.mp4', 0.5, rgb)
    kf = _make_png(p.assets / 'shots' / sid / cid / 'kf.png', rgb)
    spec = spec_hash or P.shot_spec_hash(pplan, sid)
    cand = {
        'id': cid,
        'spec_hash': spec,
        'status': status,
        'note': '',
        'route': 'muse_full',
        'composite_ver': produce.COMPOSITE_VER,
        'kf': str(kf),
        'raw': str(clip),
        'clip': str(clip),
        'window': 0.0,
    }
    produce._update_manifest(p, sid, cand, spec)
    return cand


def _formula_ok() -> dict:
    return {'schema': 'autoremake.formula_checks.v1', 'ver': 'test', 'overall_pass': True, 'checks': {
        'cut_alignment': {'pass': True, 'aligned': 1, 'total': 1},
        'highlight_freeze': {'pass': True, 'shot': 's02'},
        'hook_first_2s': {'pass': True},
    }}


class AutoremakeModeTests(unittest.TestCase):
    def test_delivery_mode_resolution_and_fingerprints(self):
        with tempfile.TemporaryDirectory() as td:
            p, _, _ = _setup_project(Path(td))
            self.assertEqual(p.cfg['mode'], 'pipeline')
            self.assertEqual(p.delivery_mode, 'preview')
            p_final = Project(p.config_path, mode='final')
            self.assertEqual(p_final.delivery_mode, 'final')
            self.assertEqual(fingerprint(p, 'plan'), fingerprint(p_final, 'plan'))
            self.assertNotEqual(fingerprint(p, 'qa'), fingerprint(p_final, 'qa'))
            self.assertNotEqual(fingerprint(p, 'edit'), fingerprint(p_final, 'edit'))
            self.assertNotEqual(fingerprint(p, 'produce'), fingerprint(p_final, 'produce'))
            with self.assertRaises(ValueError):
                Project(p.config_path, mode='invalid')

    def test_preview_no_reroll_passes_needs_human_with_red_markers_and_blocks_publish(self):
        with tempfile.TemporaryDirectory() as td:
            p, _, pplan = _setup_project(Path(td), max_rerolls=2)
            _add_candidate(p, pplan, 's01', 'c01', (60, 180, 60))
            _add_candidate(p, pplan, 's02', 'c01', (60, 60, 180))

            def fake_score(_p, _bd, _plan, sid, cand, _emb):
                if sid == 's01':
                    return {'face_cos': 0.65, 'face_frames': '5/5', 'reasons': [], 'review': [], 'pass': True, 'composition': 0.8}
                return {'face_cos': 0.25, 'face_frames': '5/5', 'reasons': ['face_low'], 'review': [], 'pass': False, 'composition': 0.8}

            with mock.patch('autoremake.qa.A.image_embed', return_value=np.ones(4)), \
                 mock.patch('autoremake.qa.score', side_effect=fake_score), \
                 mock.patch('autoremake.qa.audit_formula', return_value=_formula_ok()), \
                 mock.patch('autoremake.produce.generate') as mock_gen:
                res = qa.run_stage(p, mode='preview')

            self.assertEqual(res, 'completed')
            mock_gen.assert_not_called()
            rep = read_json(p.a('qa_report.json'))
            self.assertEqual(rep['mode'], 'preview')
            self.assertEqual(rep['max_rerolls'], 0)
            self.assertEqual(rep['summary']['pass'], ['s01'])
            self.assertEqual(rep['summary']['needs_human'], ['s02'])
            self.assertEqual(rep['summary']['rerolls_total'], 0)
            self.assertTrue(p.a('qa_sheet.jpg').is_file())

            # Preview edit allows needs_human and highlights s02 in red in compare_sheet.jpg + render_report.json
            edit_res = edit.run_stage(p, mode='preview')
            self.assertEqual(edit_res, 'completed')
            rr = read_json(p.a('render_report.json'))
            self.assertEqual(rr['mode'], 'preview')
            self.assertTrue(rr['needs_human_allowed'])
            self.assertEqual(rr['needs_human_shots'], ['s02'])
            self.assertEqual(rr['fallback_shots'], [])
            self.assertTrue(Path(rr['final']).is_file())
            comp_bgr = cv2.imread(str(p.a('compare_sheet.jpg')))
            self.assertIsNotNone(comp_bgr)
            # compare_sheet pads each column to 6 rows; row 0 is s01 (pass), row 1 is s02 (flagged red)
            row_h = comp_bgr.shape[0] // 6
            s01_row = comp_bgr[:row_h, :]
            s02_row = comp_bgr[row_h:row_h * 2, :]
            s01_red = (s01_row[:, :, 2] > 180) & (s01_row[:, :, 1] < 40) & (s01_row[:, :, 0] < 40)
            s02_red = (s02_row[:, :, 2] > 180) & (s02_row[:, :, 1] < 40) & (s02_row[:, :, 0] < 40)
            self.assertEqual(int(s01_red.sum()), 0)
            self.assertGreater(int(s02_red.sum()), 100)

            # Publish stage must still refuse needs_human shots
            pub_res = publish.run_stage(p, mode='preview')
            self.assertTrue(pub_res.startswith('awaiting_human:'))
            self.assertIn('s02', pub_res)

    def test_preview_slot_wait_and_timeout_fallback_does_not_block_batch(self):
        with tempfile.TemporaryDirectory() as td:
            p, _, pplan = _setup_project(Path(td), max_rerolls=2)
            # Seed an older spec_hash candidate for s02
            _add_candidate(p, pplan, 's02', 'c01', (90, 90, 200), spec_hash='old_spec_hash_001')

            # Verify _submit raises MuseSlotTimeoutError when slot_wait_timeout expires
            fake_client = mock.Mock()
            fake_client.health.return_value = {'queued_or_running': 10, 'max_queued': 10}
            fake_mlc = mock.Mock(POLL_INTERVAL_SECONDS=0.01, LocalMuseError=RuntimeError)
            with mock.patch('autoremake.produce._muse', return_value=fake_mlc):
                with self.assertRaises(produce.MuseSlotTimeoutError):
                    produce._submit(p, fake_client, 'v_s02_c02', lambda **kw: {}, slot_wait_timeout=0.02)

            # Now test produce.run_stage in preview mode: s01 succeeds, s02 hits slot timeout -> falls back without blocking
            def fake_muse_job(_p, _plan, kind, key, _prompt, _refs, _shot, out, **_kw):
                if 's02' in key:
                    raise produce.MuseSlotTimeoutError('s02 等待 Muse 槽位超时')
                if kind == 'image':
                    return _make_png(out, (80, 190, 80))
                return _make_clip(out, 0.8, (80, 190, 80))

            with mock.patch('autoremake.produce._muse_job', side_effect=fake_muse_job), \
                 mock.patch('autoremake.produce.pick_window', return_value=0.0), \
                 mock.patch('autoremake.lockface.fullbody', return_value={'ok': True, 'detail': 'mock'}):
                prod_res = produce.run_stage(p, mode='preview')

            self.assertEqual(prod_res, 'completed')
            man = produce.manifest(p)
            self.assertTrue(any(c['status'] == 'ok' for c in man['shots']['s01']['candidates']))
            s02_cands = man['shots']['s02']['candidates']
            self.assertEqual(s02_cands[-1]['status'], 'failed')
            self.assertTrue(s02_cands[-1]['timeout_fallback'])
            self.assertEqual(s02_cands[-1]['fallback_id'], 'c01')

            def fake_score(_p, _bd, _plan, sid, cand, _emb):
                return {'face_cos': 0.70, 'face_frames': '5/5', 'reasons': [], 'review': [], 'pass': True, 'composition': 0.8}

            with mock.patch('autoremake.qa.A.image_embed', return_value=np.ones(4)), \
                 mock.patch('autoremake.qa.score', side_effect=fake_score), \
                 mock.patch('autoremake.qa.audit_formula', return_value=_formula_ok()):
                qa_res = qa.run_stage(p, mode='preview')

            self.assertEqual(qa_res, 'completed')
            rep = read_json(p.a('qa_report.json'))
            self.assertTrue(rep['shots']['s02']['fallback'])
            self.assertEqual(rep['shots']['s02']['adopted'], 'c01')
            self.assertEqual(rep['shots']['s02']['verdict'], 'needs_human')
            self.assertEqual(rep['summary']['fallback'], ['s02'])

            edit_res = edit.run_stage(p, mode='preview')
            self.assertEqual(edit_res, 'completed')
            rr = read_json(p.a('render_report.json'))
            self.assertEqual(rr['fallback_shots'], ['s02'])
            self.assertTrue(Path(rr['final']).is_file())

    def test_final_mode_rerolls_and_hard_gates_needs_human(self):
        with tempfile.TemporaryDirectory() as td:
            p, _, pplan = _setup_project(Path(td), max_rerolls=2)
            _add_candidate(p, pplan, 's01', 'c01', (60, 180, 60))
            _add_candidate(p, pplan, 's02', 'c01', (60, 60, 180))

            reroll_calls = []

            def fake_generate(proj, plan, sid, note='', reuse_kf=None, *, mode=None):
                reroll_calls.append((sid, mode, note))
                cid = f'c0{len(reroll_calls) + 1}'
                return _add_candidate(proj, plan, sid, cid, (70, 70, 190))

            def fake_score(_p, _bd, _plan, sid, cand, _emb):
                if sid == 's01':
                    return {'face_cos': 0.70, 'face_frames': '5/5', 'reasons': [], 'review': [], 'pass': True, 'composition': 0.8}
                return {'face_cos': 0.20, 'face_frames': '5/5', 'reasons': ['face_low'], 'review': [], 'pass': False, 'composition': 0.8}

            with mock.patch('autoremake.qa.A.image_embed', return_value=np.ones(4)), \
                 mock.patch('autoremake.qa.score', side_effect=fake_score), \
                 mock.patch('autoremake.qa.audit_formula', return_value=_formula_ok()), \
                 mock.patch('autoremake.produce.generate', side_effect=fake_generate):
                qa_res = qa.run_stage(p, mode='final')

            self.assertEqual(qa_res, 'completed')
            self.assertEqual(len(reroll_calls), 2)
            self.assertTrue(all(sid == 's02' and m == 'final' for sid, m, _ in reroll_calls))
            rep = read_json(p.a('qa_report.json'))
            self.assertEqual(rep['summary']['rerolls_total'], 2)
            self.assertEqual(rep['summary']['needs_human'], ['s02'])

            # Final mode must hard-block edit, hq, and publish
            with self.assertRaises(ValueError):
                edit.timeline(p, allow_needs_human=False)
            edit_res = edit.run_stage(p, mode='final')
            self.assertTrue(edit_res.startswith('awaiting_human:'))
            self.assertIn('s02', edit_res)
            with self.assertRaises(RuntimeError):
                hq.render(p, p.assets / 'render' / 'final.mp4', lambda _t: None)
            pub_res = publish.run_stage(p, mode='final')
            self.assertTrue(pub_res.startswith('awaiting_human:'))

    def test_cli_help_includes_mode_and_xiaomao_compat(self):
        r = subprocess.run(
            [sys.executable, '-m', 'autoremake', '--help'],
            cwd=PIPELINE_DIR, capture_output=True, text=True, check=True,
        )
        self.assertIn('--mode', r.stdout)
        self.assertIn('preview', r.stdout)
        self.assertIn('final', r.stdout)
        xiaomao_script = Path('/Users/xinyangzhai/agents-demo/notes/xiaomao-rabbit-1201/run_pipeline.py')
        if xiaomao_script.is_file():
            rc = subprocess.run([sys.executable, '-m', 'py_compile', str(xiaomao_script)], capture_output=True, text=True)
            self.assertEqual(rc.returncode, 0, rc.stderr)

    def test_cli_end_to_end_preview_then_final(self):
        with tempfile.TemporaryDirectory() as td:
            p, _, pplan = _setup_project(Path(td), max_rerolls=2)
            _add_candidate(p, pplan, 's02', 'c01', (90, 90, 200), spec_hash='old_spec_001')
            # Pre-seed completed source/breakdown/plan so cmd_run starts from produce
            for st_name in ('source', 'breakdown', 'plan'):
                p.set_stage(st_name, 'completed', fingerprint=fingerprint(p, st_name))

            def fake_muse_job(_p, _plan, kind, key, _prompt, _refs, _shot, out, **_kw):
                if 's02' in key and '_c02' in key:
                    raise produce.MuseSlotTimeoutError('slot wait exceeded')
                if kind == 'image':
                    return _make_png(out, (80, 190, 80))
                return _make_clip(out, 0.8, (80, 190, 80))

            def fake_score(_p, _bd, _plan, sid, cand, _emb):
                return {'face_cos': 0.72, 'face_frames': '5/5', 'reasons': [], 'review': [], 'pass': True, 'composition': 0.8}

            with mock.patch.dict('os.environ', {'AUTOREMAKE_NO_REGISTER': '1'}), \
                 mock.patch('autoremake.__main__.run_preflight', return_value={'overall': 'passed', 'checks': {}}), \
                 mock.patch('autoremake.produce._muse_job', side_effect=fake_muse_job), \
                 mock.patch('autoremake.produce.pick_window', return_value=0.0), \
                 mock.patch('autoremake.lockface.fullbody', return_value={'ok': True, 'detail': 'mock'}), \
                 mock.patch('autoremake.qa.A.image_embed', return_value=np.ones(4)), \
                 mock.patch('autoremake.qa.score', side_effect=fake_score), \
                 mock.patch('autoremake.qa.audit_formula', return_value=_formula_ok()):
                rc_prev = cli.main(['run', str(p.config_path), '--mode', 'preview'])

            self.assertEqual(rc_prev, 0)
            st_prev = p.state()['stages']
            self.assertEqual(st_prev['produce']['status'], 'completed')
            self.assertEqual(st_prev['qa']['status'], 'completed')
            self.assertEqual(st_prev['edit']['status'], 'completed')
            self.assertEqual(st_prev['publish']['status'], 'awaiting_human')
            self.assertTrue((p.assets / 'render' / 'final.mp4').is_file())

            # Now switch to final mode: produce retries s02 (s01 skipped!), qa passes both, edit builds final
            with mock.patch.dict('os.environ', {'AUTOREMAKE_NO_REGISTER': '1'}), \
                 mock.patch('autoremake.__main__.run_preflight', return_value={'overall': 'passed', 'checks': {}}), \
                 mock.patch('autoremake.produce._muse_job', side_effect=fake_muse_job), \
                 mock.patch('autoremake.produce.pick_window', return_value=0.0), \
                 mock.patch('autoremake.lockface.fullbody', return_value={'ok': True, 'detail': 'mock'}), \
                 mock.patch('autoremake.qa.A.image_embed', return_value=np.ones(4)), \
                 mock.patch('autoremake.qa.score', side_effect=fake_score), \
                 mock.patch('autoremake.qa.audit_formula', return_value=_formula_ok()):
                rc_fin = cli.main(['run', str(p.config_path), '--mode', 'final', '--until', 'edit'])

            self.assertEqual(rc_fin, 0)
            st_fin = p.state()['stages']
            self.assertEqual(st_fin['edit']['status'], 'completed')
            rr_fin = read_json(p.a('render_report.json'))
            self.assertEqual(rr_fin['mode'], 'final')
            self.assertFalse(rr_fin['needs_human_allowed'])
            self.assertEqual(rr_fin['flagged_shots'], [])

    def test_plan_character_contract_handles_missing_and_empty_wardrobe_or_face_anchor(self):
        from autoremake import preflight

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            p, bd, _ = _setup_project(root)
            bd['shots'] = [
                {
                    'id': 's01', 'start': 0.0, 'end': 0.5, 'dur': 0.5,
                    'method': 'cutout_composite', 'has_person': True, 'face_ratio': 0.8,
                    'table': {'camera': '平视', 'start_pose': '站立', 'process': '点头', 'end_pose': '站立',
                              'expression': '自然', 'gaze': '看镜头', 'speed': '中速', 'elements': ''},
                },
                {
                    'id': 's02', 'start': 0.5, 'end': 1.0, 'dur': 0.5,
                    'method': 'photo', 'has_person': False, 'face_ratio': 0.0,
                    'table': {'camera': '特写', 'start_pose': '桌面物品', 'process': '静止', 'end_pose': '静止',
                              'expression': '', 'gaze': '', 'speed': '静止', 'elements': '桌面道具'},
                },
            ]
            write_json(p.a('breakdown.json'), bd)

            # 1) Missing wardrobe + missing face_anchor must not raise KeyError in plan.build or _order_entry
            cfg = read_json(p.config_path)
            cfg['character'].pop('wardrobe', None)
            cfg['character'].pop('face_anchor', None)
            write_json(p.config_path, cfg)
            p_missing = Project(p.config_path)
            built_missing = P.build(p_missing)
            self.assertEqual(built_missing['character']['wardrobe'], '严格照三视图参考图服装，不改动款式和露肤程度')
            self.assertEqual(built_missing['character']['face_anchor'], '')
            self.assertIn('严格照三视图参考图服装', built_missing['shots']['s01']['kf_prompt'])
            self.assertNotIn('：。', built_missing['shots']['s01']['kf_prompt'])
            self.assertIn('画面里没有人物', built_missing['shots']['s02']['kf_prompt'])

            order_path = produce._order_entry(p_missing, built_missing, 'kf_s01_c01', {'kind': 'image'})
            order = read_json(order_path)
            self.assertIn('face_anchor', order['character'])

            # 2) Non-blackcat presets (greyeye-fair & xiaomao) keep full wardrobe & face_anchor
            for anchor, dress in (
                ('灰瞳白皮、冷清精致五官、长发', '米色罗纹针织V领短袖上衣、黑色高腰包臀短裙、赤脚'),
                ('圆润鹅蛋脸、浅棕灰圆眸配细眼线与卧蚕', '深墨绿色吊带背心、黑色直筒长裤、黑色平底单鞋'),
            ):
                cfg['character']['face_anchor'] = anchor
                cfg['character']['wardrobe'] = dress
                write_json(p.config_path, cfg)
                built_preset = P.build(Project(p.config_path))
                self.assertEqual(built_preset['character']['face_anchor'], anchor)
                self.assertEqual(built_preset['character']['wardrobe'], dress)
                self.assertIn(anchor, built_preset['shots']['s01']['kf_prompt'])
                self.assertIn(dress, built_preset['shots']['s01']['kf_prompt'])

            # 3) preflight safely marks missing reference paths as blocked instead of KeyError
            cfg['character'] = {}
            write_json(p.config_path, cfg)
            with mock.patch('autoremake.preflight._muse', return_value=('passed', 'ok')):
                rep = preflight.run_preflight(Project(p.config_path))
            self.assertEqual(rep['overall'], 'blocked')
            self.assertEqual(rep['checks']['references']['status'], 'blocked')


if __name__ == '__main__':
    unittest.main()
