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
import argparse, bisect, hashlib, json, pathlib, re, subprocess, sys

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


# Whole-source variants also catch SQL split across source lines. Keep the
# line-based patterns above unchanged so existing baseline fingerprints stay valid.
MULTILINE_PATTERNS = {
    'drop-table': [RULES['drop-table']],
    'drop-column': [
        re.compile(r'\bDROP\s+COLUMN\b', re.I),
        re.compile(r'\bALTER\s+TABLE\b(?:(?!\bALTER\s+TABLE\b)[^;])*?\bDROP\b', re.I),
    ],
    'rename': [RULES['rename']],
    'drop-schema-object': [RULES['drop-schema-object']],
}
DROP_WORD = re.compile(r'\bDROP\b', re.I)


def normalise(line: str) -> str:
    return re.sub(r'\s+', ' ', line.strip())


def fingerprint(path: str, rule: str, line: str) -> str:
    return hashlib.sha256(f'{path}\0{rule}\0{normalise(line)}'.encode()).hexdigest()[:16]


def scan(root: pathlib.Path) -> list[dict]:
    findings = []
    for f in runtime_sources(root):
        source = (root / f).read_text(encoding='utf-8', errors='replace')
        chunks = source.splitlines(keepends=True)
        lines = [chunk.splitlines()[0] for chunk in chunks]
        offsets = [0]
        for chunk in chunks:
            offsets.append(offsets[-1] + len(chunk))

        def line_index(offset: int) -> int:
            return bisect.bisect_right(offsets, offset) - 1

        def anchor(rule: str, match: re.Match, offset: int = 0) -> int:
            # Both drop-column alternatives identify the same operation by DROP.
            if rule == 'drop-column':
                return offset + DROP_WORD.search(source, offset + match.start(), offset + match.end()).start()
            return offset + match.start()

        file_findings = []
        detected = set()
        for index, line in enumerate(lines):
            for rule, pattern in RULES.items():
                matches = list(pattern.finditer(line))
                if matches:
                    file_findings.append((index, list(RULES).index(rule), len(file_findings), {
                        'file': f, 'line': index + 1, 'rule': rule,
                        'id': fingerprint(f, rule, line), 'text': normalise(line)[:200]}))
                    for m in matches:
                        if rule == 'drop-column':
                            # Preserve the single-line behaviour: every DROP in a
                            # matched span on this line belongs to that finding.
                            for d in DROP_WORD.finditer(line, m.start(), m.end()):
                                detected.add((rule, offsets[index] + d.start()))
                        else:
                            detected.add((rule, offsets[index] + m.start()))

        for rule, patterns in MULTILINE_PATTERNS.items():
            for pattern in patterns:
                for m in pattern.finditer(source):
                    first, last = line_index(m.start()), line_index(m.end() - 1)
                    if first == last:
                        continue
                    key = (rule, anchor(rule, m))
                    if key in detected:
                        continue
                    detected.add(key)
                    text = normalise(' '.join(lines[first:last + 1]))
                    file_findings.append((first, list(RULES).index(rule), len(file_findings), {
                        'file': f, 'line': first + 1, 'rule': rule,
                        'id': fingerprint(f, rule, text), 'text': text[:200]}))
        findings.extend(item[3] for item in sorted(file_findings, key=lambda item: item[:3]))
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
