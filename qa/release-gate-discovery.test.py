import ast, json, pathlib, subprocess, tempfile, unittest, importlib.util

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

    def test_discovered_python_files_use_python_runner(self):
        expected = {
            'qa/test_android_bootstrap.py': ('python3', '-m', 'unittest', 'discover', '-s', 'qa', '-p', 'test_android_bootstrap.py'),
            'scripts/test_verify_fallback_package_tar.py': ('python3', '-m', 'unittest', 'discover', '-s', 'scripts', '-p', 'test_verify_fallback_package_tar.py'),
        }
        for f, command in expected.items():
            self.assertEqual(mod.discovered_test_command(ROOT, f), command)
        for f in mod.plan_discovered_tests(ROOT):
            command = mod.discovered_test_command(ROOT, f)
            self.assertEqual(command[0], 'python3' if f.endswith('.py') else 'node', f)

        with tempfile.TemporaryDirectory() as td:
            p = pathlib.Path(td)
            (p / 'qa').mkdir()
            content = (
                'import unittest\n'
                'class T(unittest.TestCase):\n'
                ' def test_ok(self): self.assertTrue(True)\n'
            )
            for f in ('qa/plain.test.py', 'qa/hyphen-name.test.py', 'qa/test_sample.py'):
                (p / f).write_text(content)
                command = mod.discovered_test_command(p, f)
                self.assertEqual(command[0], 'python3')
                result = subprocess.run(command, cwd=p, capture_output=True, text=True)
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertIn('Ran 1 test', result.stderr)
                (p / f).write_text(content.replace('assertTrue(True)', 'assertTrue(False)'))
                result = subprocess.run(command, cwd=p, capture_output=True, text=True)
                self.assertNotEqual(result.returncode, 0, 'failing Python test must fail the gate')
            (p / 'qa/test_pytest_style.py').write_text('import pytest\ndef test_ok(): pass\n')
            self.assertEqual(mod.discovered_test_command(p, 'qa/test_pytest_style.py'),
                             ('python3', '-m', 'pytest', '-q', 'qa/test_pytest_style.py'))

        for f in ('qa/example.test.mjs', 'qa/example.test.js', 'qa/example.test.cjs'):
            self.assertEqual(mod.discovered_test_command(ROOT, f), ('node', '--test', f))
        with self.assertRaises(SystemExit):
            mod.discovered_test_command(ROOT, 'qa/example.txt')

        # Execute the actual dispatch loop from the release gate.
        tree = ast.parse((ROOT / 'scripts/release-gate.py').read_text(encoding='utf-8'))
        loops = [n for n in ast.walk(tree) if isinstance(n, ast.For)
                 and isinstance(n.target, ast.Name) and n.target.id == '_auto_test']
        self.assertEqual(len(loops), 1)
        calls = []
        namespace = {'ROOT': ROOT, '_dmod': mod, 'run': lambda *args: calls.append(args)}
        exec(compile(ast.Module(body=loops, type_ignores=[]), 'scripts/release-gate.py', 'exec'), namespace)
        self.assertEqual(calls, [mod.discovered_test_command(ROOT, f) for f in mod.plan_discovered_tests(ROOT)])
        self.assertIn(expected['qa/test_android_bootstrap.py'], calls)

    def test_only_package_scripts_invoked_by_gate_exclude_tests(self):
        with tempfile.TemporaryDirectory() as td:
            p = pathlib.Path(td)
            subprocess.check_call(['git', 'init', '-q'], cwd=p)
            (p / 'scripts').mkdir(); (p / 'qa').mkdir()
            for f in ('qa/used.test.mjs', 'qa/nested.test.mjs', 'qa/unused.test.mjs'):
                (p / f).write_text('')
            (p / 'qa/test-quarantine.json').write_text(json.dumps({'schema': 1, 'max_count': 0, 'quarantined': {}}))
            (p / 'package.json').write_text(json.dumps({'scripts': {
                'used': 'node --test qa/used.test.mjs && npm run nested',
                'nested': 'node --test qa/nested.test.mjs',
                'unused': 'node --test qa/unused.test.mjs',
            }}))
            gate = p / 'scripts/release-gate.py'
            gate.write_text("# npm run unused\nrun('npm', 'run', 'used')\n")
            subprocess.check_call(['git', 'add', '.'], cwd=p)
            self.assertEqual(mod.plan_discovered_tests(p), ['qa/unused.test.mjs'])
            (p / 'qa/unused.test.mjs').rename(p / 'qa/unused.e2e.mjs')
            pkg = json.loads((p / 'package.json').read_text())
            pkg['scripts']['unused'] = 'node qa/unused.e2e.mjs'
            (p / 'package.json').write_text(json.dumps(pkg))
            subprocess.check_call(['git', 'add', '-A'], cwd=p)
            with self.assertRaises(SystemExit) as ctx:
                mod.plan_discovered_tests(p)
            self.assertIn('qa/unused.e2e.mjs', str(ctx.exception))
        referenced = mod.explicitly_referenced_tests(ROOT)
        self.assertIn('android-v5/asset-contract.test.mjs', referenced)
        self.assertIn('android-v5/universal-shell.e2e.mjs', referenced)

    def test_server_fixtures_do_not_wait_for_already_exited_processes(self):
        cleanup = {
            'discount-catalog.test.mjs': 'proc',
            'qa/discount-checkout.test.mjs': 'child',
            'qa/shift-expense-photo.test.mjs': 'child',
        }
        for f, var in cleanup.items():
            text = (ROOT / f).read_text()
            self.assertIn(f'{var}.exitCode === null && {var}.signalCode === null', text)
            self.assertNotIn(f"await new Promise((res) => {var}.once('exit', res));", text)

if __name__ == '__main__':
    unittest.main()
