import json, pathlib, subprocess, tempfile, unittest, importlib.util

ROOT = pathlib.Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('release_gate_discovery', ROOT / 'scripts/release-gate-discovery.py')
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

class ReleaseGateDiscoveryTests(unittest.TestCase):
    def test_repo_discovery_passes_and_includes_python_unit_tests(self):
        auto = mod.plan_discovered_tests(ROOT)
        self.assertIn('discount-catalog.test.mjs', auto)
        self.assertIn('scripts/test_verify_fallback_package_tar.py', auto)
        self.assertIn('qa/test_android_bootstrap.py', auto)
        max_c, q = mod.load_quarantine(ROOT)
        self.assertEqual(len(q), max_c)

    def test_quarantine_slack_or_growth_fails_closed(self):
        with tempfile.TemporaryDirectory() as td:
            p = pathlib.Path(td)
            subprocess.check_call(['git', 'init', '-q'], cwd=p)
            (p / 'scripts').mkdir(); (p / 'qa').mkdir()
            (p / 'scripts/release-gate.py').write_text('')
            (p / 'package.json').write_text('{}')
            (p / 'qa/locale-release-gate.mjs').write_text('')
            (p / 'qa/a.e2e.mjs').write_text('')
            # slack: 1 entry with max_count 2 must fail
            (p / 'qa/test-quarantine.json').write_text(json.dumps({
                'schema': 1, 'max_count': 2,
                'quarantined': {'qa/a.e2e.mjs': {'owner': 'dev', 'reason': 'x'}}
            }))
            subprocess.check_call(['git', 'add', '.'], cwd=p)
            with self.assertRaises(SystemExit) as ctx:
                mod.plan_discovered_tests(p)
            self.assertIn('must equal max_count', str(ctx.exception))

    def test_unaccounted_e2e_fails_closed(self):
        with tempfile.TemporaryDirectory() as td:
            p = pathlib.Path(td)
            subprocess.check_call(['git', 'init', '-q'], cwd=p)
            (p / 'scripts').mkdir(); (p / 'qa').mkdir()
            (p / 'scripts/release-gate.py').write_text('')
            (p / 'package.json').write_text('{}')
            (p / 'qa/locale-release-gate.mjs').write_text('')
            (p / 'qa/new-untracked.e2e.mjs').write_text('')
            (p / 'qa/test-quarantine.json').write_text(json.dumps({'schema': 1, 'max_count': 0, 'quarantined': {}}))
            subprocess.check_call(['git', 'add', '.'], cwd=p)
            with self.assertRaises(SystemExit) as ctx:
                mod.plan_discovered_tests(p)
            self.assertIn('un-gated integration/e2e', str(ctx.exception))

if __name__ == '__main__':
    unittest.main()
