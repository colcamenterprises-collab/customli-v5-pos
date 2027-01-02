#!/usr/bin/env python3
"""Discover all POS test files and enforce a fail-closed, non-growing quarantine manifest."""
from __future__ import annotations
import ast, json, pathlib, re, subprocess

TEST_RE = re.compile(r'(?:^|/)(?:[^/]+\.(?:test|e2e|http|integration)\.(?:mjs|js|py|cjs)|test_[^/]+\.py)$')


def discover_repo_tests(root: pathlib.Path) -> list[str]:
    out = subprocess.check_output(['git', '-C', str(root), 'ls-files'], text=True)
    return sorted(f for f in out.splitlines() if TEST_RE.search(f) and (root / f).is_file())


def explicitly_referenced_tests(root: pathlib.Path) -> set[str]:
    """Only tests invoked by the release gate, directly or through invoked runners, count as gated."""
    gate_path = root / 'scripts/release-gate.py'
    gate_txt = gate_path.read_text(encoding='utf-8') if gate_path.is_file() else ''
    pkg_path = root / 'package.json'
    scripts = json.loads(pkg_path.read_text(encoding='utf-8') or '{}').get('scripts', {}) if pkg_path.is_file() else {}
    texts = [gate_txt]
    locale = False
    seen: set[str] = set()

    def visit_script(name: str):
        nonlocal locale
        if name in seen:
            return
        seen.add(name)
        if name not in scripts:
            raise SystemExit(f'BLOCKED: release gate invokes missing package script: {name}')
        # npm runs lifecycle hooks around the requested script.
        for hook in ('pre' + name, name, 'post' + name):
            if hook != name and hook not in scripts:
                continue
            command = scripts[hook]
            if hook == name:
                texts.append(command)
            elif hook not in seen:
                seen.add(hook)
                texts.append(command)
            if 'qa/locale-release-gate.mjs' in command:
                locale = True
            for nested in re.findall(r'\bnpm\s+(?:run(?:-script)?)\s+([\w:@./-]+)', command):
                visit_script(nested)

    try:
        tree = ast.parse(gate_txt)
    except SyntaxError as e:
        raise SystemExit(f'BLOCKED: cannot parse release gate: {e}')
    for node in ast.walk(tree):
        if not (isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == 'run'):
            continue
        args = [a.value if isinstance(a, ast.Constant) else None for a in node.args]
        if len(args) >= 3 and args[0] == 'npm' and args[1] in ('run', 'run-script') and isinstance(args[2], str):
            visit_script(args[2])
        for runner in ('qa/locale-release-gate.mjs', 'qa/android-standalone-release.py'):
            if len(args) >= 2 and args[1] == runner:
                if runner == 'qa/locale-release-gate.mjs':
                    locale = True
                else:
                    nested_path = root / runner
                    if nested_path.is_file():
                        texts.append(nested_path.read_text(encoding='utf-8'))
    loc_path = root / 'qa/locale-release-gate.mjs'
    loc_txt = loc_path.read_text(encoding='utf-8') if locale and loc_path.is_file() else ''
    combined = '\n'.join(texts + [loc_txt])
    out = set()
    for f in discover_repo_tests(root):
        if f in combined or (f.startswith('qa/') and f[3:] in loc_txt):
            out.add(f)
    return out


def load_quarantine(root: pathlib.Path) -> tuple[int, dict[str, dict]]:
    qpath = root / 'qa/test-quarantine.json'
    if not qpath.is_file():
        raise SystemExit('BLOCKED: qa/test-quarantine.json is missing.')
    data = json.loads(qpath.read_text(encoding='utf-8'))
    if data.get('schema') != 1 or not isinstance(data.get('max_count'), int) or not isinstance(data.get('quarantined'), dict):
        raise SystemExit('BLOCKED: qa/test-quarantine.json schema invalid.')
    return data['max_count'], data['quarantined']


def plan_discovered_tests(root: pathlib.Path) -> list[str]:
    """Verify every repo test is either explicitly gated, auto-discovered as a unit test, or tracked in quarantine."""
    all_tests = discover_repo_tests(root)
    referenced = explicitly_referenced_tests(root)
    max_count, quarantined = load_quarantine(root)

    if len(quarantined) != max_count:
        raise SystemExit(
            f'BLOCKED: quarantine count ({len(quarantined)}) must equal max_count ({max_count}); '
            'lower max_count when removing entries and never grow quarantine.'
        )

    for qfile, meta in quarantined.items():
        if not (root / qfile).is_file():
            raise SystemExit(f'BLOCKED: quarantined test no longer exists (remove it and lower max_count): {qfile}')
        if not isinstance(meta, dict) or not str(meta.get('reason', '')).strip() or not str(meta.get('owner', '')).strip():
            raise SystemExit(f'BLOCKED: quarantined test lacks non-empty reason and owner: {qfile}')
        if qfile in referenced:
            raise SystemExit(f'BLOCKED: quarantined test is already referenced by the gate: {qfile}')

    auto_run: list[str] = []
    unaccounted: list[str] = []
    for f in all_tests:
        if f in referenced or f in quarantined:
            continue
        name = pathlib.PurePosixPath(f).name
        if f.endswith('.test.mjs') or f.endswith('.test.py') or (name.startswith('test_') and f.endswith('.py')):
            auto_run.append(f)
        else:
            unaccounted.append(f)

    if unaccounted:
        raise SystemExit('BLOCKED: un-gated integration/e2e test files not in release-gate.py or qa/test-quarantine.json: ' + ', '.join(unaccounted))
    return auto_run



# unittest's module loader cannot import filenames containing hyphens.
# Load those files by path, using the same unittest framework.
UNITTEST_BY_PATH = (
    "import importlib.util, pathlib, sys, unittest\n"
    "p = pathlib.Path(sys.argv[1]).resolve()\n"
    "sys.path.insert(0, str(p.parent))\n"
    "spec = importlib.util.spec_from_file_location(p.name[:-3], p)\n"
    "m = importlib.util.module_from_spec(spec)\n"
    "sys.modules[spec.name] = m\n"
    "spec.loader.exec_module(m)\n"
    "suite = unittest.defaultTestLoader.loadTestsFromModule(m)\n"
    "if suite.countTestCases() == 0:\n"
    "    raise SystemExit('BLOCKED: no tests found in ' + str(p))\n"
    "result = unittest.TextTestRunner().run(suite)\n"
    "raise SystemExit(0 if result.wasSuccessful() else 1)\n"
)


def discovered_test_command(root: pathlib.Path, test: str) -> tuple[str, ...]:
    path = pathlib.PurePosixPath(test)
    if path.suffix == '.py':
        tree = ast.parse((root / test).read_text(encoding='utf-8'), filename=test)
        uses_pytest = False
        for node in ast.walk(tree):
            if isinstance(node, ast.Import) and any(a.name.split('.')[0] == 'pytest' for a in node.names):
                uses_pytest = True
            elif isinstance(node, ast.ImportFrom) and (node.module or '').split('.')[0] == 'pytest':
                uses_pytest = True
        if uses_pytest:
            return ('python3', '-m', 'pytest', '-q', test)
        if path.name[:-3].isidentifier():
            # Discovery starts in the test's directory, preserving sibling imports.
            return ('python3', '-m', 'unittest', 'discover', '-s', str(path.parent), '-p', path.name)
        return ('python3', '-c', UNITTEST_BY_PATH, test)
    if path.suffix in ('.mjs', '.js', '.cjs'):
        return ('node', '--test', test)
    raise SystemExit(f'BLOCKED: no test runner for discovered file: {test}')


if __name__ == '__main__':
    root = pathlib.Path(__file__).resolve().parents[1]
    auto = plan_discovered_tests(root)
    print(f'Discovery OK: {len(auto)} auto-discovered unit tests:', ', '.join(auto))
