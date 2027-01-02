#!/usr/bin/env python3
"""Tests for automatic POS test discovery and non-growing quarantine enforcement."""
import json, pathlib, shutil, subprocess, sys, tempfile, unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'scripts'))
import importlib.util
spec = importlib.util.spec_from_file_location('release_gate_discovery', ROOT / 'scripts/release-gate-discovery.py')
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

class DiscoveryGuardTests(unittest.TestCase):
    def test_repo_plan_succeeds_and_discovers_fixed_tests(self):
        auto = mod.plan_discovered_tests(ROOT)
        for expected in ('discount-catalog.test.mjs', 'qa/discount-checkout.test.mjs', 'qa/shift-expense-photo.test.mjs', 'qa/business-overview.test.mjs'):
            self.assertIn(expected, auto)

    def test_quarantine_growth_fails_closed(self):
        with tempfile.TemporaryDirectory() as td:
            tmp = pathlib.Path(td)
            subprocess.run(['git', 'init', '-q'], cwd=tmp, check=True)
            (tmp / 'qa').mkdir()
            (tmp / 'scripts').mkdir()
            (tmp / 'qa/a.e2e.mjs').write_text('// a\n')
            (tmp / 'qa/b.e2e.mjs').write_text('// b\n')
            (tmp / 'qa/test-quarantine.json').write_text(json.dumps({
                'schema': 1, 'max_count': 1,
                'quarantined': {
                    'qa/a.e2e.mjs': {'reason': 'r1'},
                    'qa/b.e2e.mjs': {'reason': 'r2'},
                }
            }))
            subprocess.run(['git', 'add', '.'], cwd=tmp, check=True)
            with self.assertRaises(SystemExit) as ctx:
                mod.plan_discovered_tests(tmp)
            self.assertIn('quarantine grew', str(ctx.exception))

    def test_unaccounted_e2e_fails_closed(self):
        with tempfile.TemporaryDirectory() as td:
            tmp = pathlib.Path(td)
            subprocess.run(['git', 'init', '-q'], cwd=tmp, check=True)
            (tmp / 'qa').mkdir()
            (tmp / 'qa/new-unwired.e2e.mjs').write_text('// unwired\n')
            (tmp / 'qa/test-quarantine.json').write_text(json.dumps({
                'schema': 1, 'max_count': 0, 'quarantined': {}
            }))
            subprocess.run(['git', 'add', '.'], cwd=tmp, check=True)
            with self.assertRaises(SystemExit) as ctx:
                mod.plan_discovered_tests(tmp)
            self.assertIn('un-gated', str(ctx.exception))

if __name__ == '__main__':
    unittest.main()
