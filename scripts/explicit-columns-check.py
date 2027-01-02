#!/usr/bin/env python3
"""Fail if runtime source inserts rows without naming the columns.

INSERT INTO t VALUES (...) depends on the table's current column order and count.
When a later release adds a column (expand), the previous release's positional
insert fails or writes into the wrong column, which breaks blue/green overlap and
rollback. Every runtime insert must list its columns explicitly.
"""
import pathlib, re, subprocess, sys

ROOT = pathlib.Path(__file__).resolve().parents[1]
EXCLUDED_PREFIXES = ('qa/', 'android-v5/', 'scripts/', 'gateway/', 'node_modules/', 'dist/', 'test-dist/')
PATTERN = re.compile(r'INSERT(?:\s+OR\s+\w+)?\s+INTO\s+["\[]?[a-z_]+["\]]?\s*VALUES', re.I)


def runtime_sources(root: pathlib.Path = ROOT) -> list[str]:
    files = subprocess.check_output(['git', '-C', str(root), 'ls-files', '*.mjs'], text=True).splitlines()
    return sorted(f for f in files if not f.startswith(EXCLUDED_PREFIXES)
                  and not re.search(r'\.(test|e2e|http|integration)\.mjs$', f) and (root / f).is_file())


def find_positional_inserts(root: pathlib.Path = ROOT) -> list[str]:
    hits = []
    for f in runtime_sources(root):
        text = (root / f).read_text(encoding='utf-8', errors='replace')
        for m in PATTERN.finditer(text):
            hits.append(f"{f}:{text.count(chr(10), 0, m.start()) + 1}: {' '.join(m.group(0).split())}")
    return hits


def main() -> int:
    hits = find_positional_inserts()
    if hits:
        print('BLOCKED: INSERT without an explicit column list in runtime source:', file=sys.stderr)
        for h in hits:
            print('  - ' + h, file=sys.stderr)
        return 1
    print('PASS explicit column lists: no positional INSERT ... VALUES in runtime source')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
