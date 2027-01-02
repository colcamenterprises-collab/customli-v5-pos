#!/usr/bin/env python3
"""Discover all POS test files and enforce a fail-closed, non-growing quarantine manifest."""
from __future__ import annotations
import json, pathlib, re, subprocess

TEST_RE = re.compile(r'(?:^|/)(?:[^/]+\.(?:test|e2e|http|integration)\.(?:mjs|js|py|cjs)|test_[^/]+\.py)$')


def discover_repo_tests(root: pathlib.Path) -> list[str]:
    out = subprocess.check_output(['git', '-C', str(root), 'ls-files'], text=True)
    return sorted(f for f in out.splitlines() if TEST_RE.search(f) and (root / f).is_file())


def explicitly_referenced_tests(root: pathlib.Path) -> set[str]:
    gate_txt = (root / 'scripts/release-gate.py').read_text(encoding='utf-8') if (root / 'scripts/release-gate.py').is_file() else ''
    pkg_txt = (root / 'package.json').read_text(encoding='utf-8') if (root / 'package.json').is_file() else ''
    loc_txt = (root / 'qa/locale-release-gate.mjs').read_text(encoding='utf-8') if (root / 'qa/locale-release-gate.mjs').is_file() else ''
    combined = gate_txt + '\n' + pkg_txt + '\n' + loc_txt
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


if __name__ == '__main__':
    root = pathlib.Path(__file__).resolve().parents[1]
    auto = plan_discovered_tests(root)
    print(f'Discovery OK: {len(auto)} auto-discovered unit tests:', ', '.join(auto))
