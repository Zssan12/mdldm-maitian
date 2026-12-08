"""黑猫爆点公式三项方向检查的隔离测试：不用真 Muse、不写真实项目目录。"""
from __future__ import annotations

import json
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

from autoremake import edit, qa  # noqa: E402
from autoremake.core import read_json  # noqa: E402
from test_autoremake_modes import _add_candidate, _setup_project  # noqa: E402


def _failing_vision(prompt: str, _images) -> str:
    if '切点前后动作节拍' in prompt:
        return json.dumps({'cuts': [{'time': 0.5, 'prev': 's01', 'next': 's02', 'pass': False, 'issue': '收尾动作晚半拍'}]})
    if '低动作窗口' in prompt:
        return json.dumps({'shots': [
            {'shot': 's01', 'pure_bg': True, 'close_face': False, 'direct_gaze': True, 'no_text': True, 'issue': '不是贴脸'},
            {'shot': 's02', 'pure_bg': True, 'close_face': True, 'direct_gaze': False, 'no_text': True, 'issue': '视线没看镜头'},
        ]})
    return json.dumps({'pass': False, 'reason': '开头是普通站姿'})


def _passing_vision(prompt: str, _images) -> str:
    if '切点前后动作节拍' in prompt:
        return json.dumps({'cuts': [{'time': 0.5, 'prev': 's01', 'next': 's02', 'pass': True, 'issue': ''}]})
    if '低动作窗口' in prompt:
        return json.dumps({'shots': [
            {'shot': 's01', 'pure_bg': True, 'close_face': False, 'direct_gaze': True, 'no_text': True, 'issue': '不是贴脸'},
            {'shot': 's02', 'pure_bg': True, 'close_face': True, 'direct_gaze': True, 'no_text': True, 'issue': ''},
        ]})
    return json.dumps({'pass': True, 'reason': '猫耳高对比造型第一眼明确'})


class AutoremakeFormulaTests(unittest.TestCase):
    def _run_pipeline(self, td: str, vision):
        p, _, pplan = _setup_project(Path(td), max_rerolls=2)
        _add_candidate(p, pplan, 's01', 'c01', (60, 180, 60))
        _add_candidate(p, pplan, 's02', 'c01', (60, 60, 180))

        def fake_score(_p, _bd, _plan, sid, cand, _emb):
            return {'face_cos': 0.7, 'face_frames': '5/5', 'reasons': [], 'review': [], 'pass': True, 'composition': 0.8}

        with mock.patch('autoremake.qa.A.image_embed', return_value=np.ones(4)), \
             mock.patch('autoremake.qa.score', side_effect=fake_score), \
             mock.patch('autoremake.formula.B.ask_muse', side_effect=vision):
            qa_res = qa.run_stage(p, mode='preview')
        return p, qa_res

    def test_formula_failures_are_recorded_marked_red_and_preview_still_renders(self):
        with tempfile.TemporaryDirectory() as td:
            p, qa_res = self._run_pipeline(td, _failing_vision)
            self.assertEqual(qa_res, 'completed')
            rep = read_json(p.a('qa_report.json'))
            self.assertEqual(rep['summary']['needs_human'], [])
            self.assertFalse(rep['formula_checks']['overall_pass'])
            self.assertEqual(rep['summary']['formula_failed'], ['cut_alignment', 'highlight_freeze', 'hook_first_2s'])
            cut = rep['formula_checks']['checks']['cut_alignment']
            self.assertEqual(cut['aligned'], 0)
            self.assertEqual(cut['total'], 1)
            self.assertIn('晚半拍', cut['failed'][0]['issue'])
            self.assertTrue(all(Path(x).is_file() for x in cut['evidence']))
            self.assertTrue((p.root / 'work' / 'formula_audit' / 'hook_first2s.jpg').is_file())

            qa_img = cv2.imread(str(p.a('qa_sheet.jpg')))
            self.assertIsNotNone(qa_img)
            top_red = (qa_img[:90, :, 2] > 150) & (qa_img[:90, :, 1] < 80) & (qa_img[:90, :, 0] < 80)
            self.assertGreater(int(top_red.sum()), 20)

            edit_res = edit.run_stage(p, mode='preview')
            self.assertEqual(edit_res, 'completed')
            rr = read_json(p.a('render_report.json'))
            self.assertEqual(rr['formula_failed'], ['cut_alignment', 'highlight_freeze', 'hook_first_2s'])
            comp = cv2.imread(str(p.a('compare_sheet.jpg')))
            banner = comp[:edit.FORMULA_BANNER_H]
            red_pixels = (banner[:, :, 2] > 150) & (banner[:, :, 1] < 80) & (banner[:, :, 0] < 80)
            self.assertGreater(float(red_pixels.mean()), 0.8)

    def test_formula_pass_writes_green_summary_and_does_not_change_shot_verdicts(self):
        with tempfile.TemporaryDirectory() as td:
            p, qa_res = self._run_pipeline(td, _passing_vision)
            self.assertEqual(qa_res, 'completed')
            rep = read_json(p.a('qa_report.json'))
            self.assertTrue(rep['formula_checks']['overall_pass'])
            self.assertEqual(rep['summary']['formula_failed'], [])
            self.assertEqual(rep['shots']['s01']['verdict'], 'pass')
            self.assertEqual(rep['shots']['s02']['verdict'], 'pass')
            freeze = rep['formula_checks']['checks']['highlight_freeze']
            self.assertEqual(freeze['shot'], 's02')
            self.assertGreaterEqual(freeze['window']['dur'], 0.5)

            edit_res = edit.run_stage(p, mode='preview')
            self.assertEqual(edit_res, 'completed')
            comp = cv2.imread(str(p.a('compare_sheet.jpg')))
            banner = comp[:edit.FORMULA_BANNER_H]
            green_pixels = (banner[:, :, 1] > 80) & (banner[:, :, 2] < 80) & (banner[:, :, 0] < 80)
            self.assertGreater(float(green_pixels.mean()), 0.8)

    def test_vision_failure_is_written_as_red_check_not_pipeline_crash(self):
        def broken_vision(_prompt, _images):
            raise RuntimeError('mock muse down')

        with tempfile.TemporaryDirectory() as td:
            p, qa_res = self._run_pipeline(td, broken_vision)
            self.assertEqual(qa_res, 'completed')
            rep = read_json(p.a('qa_report.json'))
            self.assertFalse(rep['formula_checks']['overall_pass'])
            self.assertIn('cut_alignment', rep['summary']['formula_failed'])
            self.assertIn('mock muse down', str(rep['formula_checks']['checks']['highlight_freeze']['errors']))
            self.assertTrue(p.a('qa_sheet.jpg').is_file())



if __name__ == '__main__':
    unittest.main()
