#!/usr/bin/env python3
"""Block destructive SQLite schema changes unless they are reviewed in the baseline.

Zero-downtime deploys run the old and new POS versions against the same database
during the switch, and a rollback must be able to restart the old version. A
migration that drops, renames or rebuilds schema can break the old version, so
every destructive statement in runtime source must be listed in
qa/migration-safety-baseline.json with a reason. The baseline may shrink but
never grow past its recorded max_count.

Usage:
  python3 scripts/migration-safety.py            # check (exit 1 on violation)
  python3 scripts/migration-safety.py --list     # print current findings
"""
from __future__ import annotations
import argparse, hashlib, json, pathlib, re, subprocess, sys

ROOT = pathlib.Path(__file__).resolve().parents[1]
BASELINE = ROOT / 'qa/migration-safety-baseline.json'
EXCLUDED_PREFIXES = ('qa/', 'android-v5/', 'scripts/', 'gateway/', 'node_modules/', 'dist/', 'test-dist/')

RULES = {
    'drop-table': re.compile(r'\bDROP\s+TABLE\b', re.I),
    'drop-column': re.compile(r'\bDROP\s+COLUMN\b|\bALTER\s+TABLE\b[^;\n]*\bDROP\b', re.I),
    'rename': re.compile(r'\bRENAME\s+(?:TO|COLUMN)\b', re.I),
    'drop-schema-object': re.compile(r'\bDROP\s+(?:INDEX|TRIGGER|VIEW)\b', re.I),
}


def runtime_sources(root: pathlib.Path) -> list[str]:
    files = subprocess.check_output(['git', '-C', str(root), 'ls-files', '*.mjs'], text=True).splitlines()
    out = []
    for f in files:
        if f.startswith(EXCLUDED_PREFIXES):
            continue
        name = pathlib.PurePosixPath(f).name
        if re.search(r'\.(test|e2e|http|integration)\.mjs$', name):
            continue
        if (root / f).is_file():
            out.append(f)
    return sorted(out)


def normalise(line: str) -> str:
    return re.sub(r'\s+', ' ', line.strip())


def fingerprint(path: str, rule: str, line: str) -> str:
    return hashlib.sha256(f'{path}\0{rule}\0{normalise(line)}'.encode()).hexdigest()[:16]


def scan(root: pathlib.Path) -> list[dict]:
    findings = []
    for f in runtime_sources(root):
        for number, line in enumerate((root / f).read_text(encoding='utf-8', errors='replace').splitlines(), 1):
            for rule, pattern in RULES.items():
                if pattern.search(line):
                    findings.append({'file': f, 'line': number, 'rule': rule, 'id': fingerprint(f, rule, line), 'text': normalise(line)[:200]})
    return findings


def check(root: pathlib.Path = ROOT) -> list[str]:
    problems: list[str] = []
    path = root / 'qa/migration-safety-baseline.json'
    if not path.is_file():
        return ['qa/migration-safety-baseline.json is missing']
    data = json.loads(path.read_text(encoding='utf-8'))
    if data.get('schema') != 1 or not isinstance(data.get('max_count'), int) or not isinstance(data.get('allowed'), dict):
        return ['qa/migration-safety-baseline.json schema invalid']
    allowed = data['allowed']
    if len(allowed) > data['max_count']:
        problems.append(f'baseline has {len(allowed)} entries but max_count is {data["max_count"]}; destructive migrations may not be added')
    for key, meta in allowed.items():
        if not isinstance(meta, dict) or not str(meta.get('reason', '')).strip() or not str(meta.get('file', '')).strip():
            problems.append(f'baseline entry {key} lacks file and reason')
    seen = set()
    for finding in scan(root):
        seen.add(finding['id'])
        if finding['id'] not in allowed:
            problems.append(f"{finding['file']}:{finding['line']} {finding['rule']} is not in the reviewed baseline ({finding['id']}): {finding['text']}")
    for key in allowed:
        if key not in seen:
            problems.append(f'baseline entry {key} no longer matches any statement; remove it and lower max_count')
    return problems


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument('--list', action='store_true')
    args = parser.parse_args()
    if args.list:
        for finding in scan(ROOT):
            print(json.dumps(finding, sort_keys=True))
        return 0
    problems = check(ROOT)
    if problems:
        print('BLOCKED: migration safety check failed:', file=sys.stderr)
        for p in problems:
            print('  - ' + p, file=sys.stderr)
        print('Destructive schema changes break the previous version during a zero-downtime switch or rollback. '
              'Use expand/contract: add in one release, switch readers/writers, remove in a later release.', file=sys.stderr)
        return 1
    print(f'PASS migration safety: {len(scan(ROOT))} reviewed destructive statements, no unreviewed ones')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
