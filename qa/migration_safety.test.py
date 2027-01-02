"""Migration safety check: destructive schema changes must be reviewed."""
import importlib.util, json, pathlib, subprocess, tempfile, unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('migration_safety', ROOT / 'scripts/migration-safety.py')
ms = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ms)


def make_repo(files: dict, baseline: dict) -> pathlib.Path:
    root = pathlib.Path(tempfile.mkdtemp(prefix='migration-safety-'))
    subprocess.run(['git', 'init', '-q', str(root)], check=True)
    for name, text in files.items():
        p = root / name
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text)
    (root / 'qa').mkdir(exist_ok=True)
    (root / 'qa/migration-safety-baseline.json').write_text(json.dumps(baseline))
    subprocess.run(['git', '-C', str(root), 'add', '-A'], check=True)
    return root


class MigrationSafetyTest(unittest.TestCase):
    def test_repository_passes(self):
        self.assertEqual(ms.check(ROOT), [])

    def test_additive_migration_passes(self):
        root = make_repo({'server.mjs': "db.exec('ALTER TABLE orders ADD COLUMN tip INTEGER NOT NULL DEFAULT 0');\n"},
                         {'schema': 1, 'max_count': 0, 'allowed': {}})
        self.assertEqual(ms.check(root), [])

    def test_new_drop_table_is_blocked(self):
        root = make_repo({'menu.mjs': "db.exec('DROP TABLE menu_legacy');\n"},
                         {'schema': 1, 'max_count': 0, 'allowed': {}})
        problems = ms.check(root)
        self.assertTrue(any('drop-table' in p for p in problems), problems)

    def test_drop_column_and_rename_are_blocked(self):
        root = make_repo({'a.mjs': "db.exec('ALTER TABLE orders DROP COLUMN note');\ndb.exec('ALTER TABLE a RENAME COLUMN x TO y');\n"},
                         {'schema': 1, 'max_count': 0, 'allowed': {}})
        rules = {f['rule'] for f in ms.scan(root)}
        self.assertEqual(rules, {'drop-column', 'rename'})
        self.assertEqual(len(ms.check(root)), 2)

    def test_baseline_cannot_grow_past_max_count(self):
        line = "db.exec('DROP TABLE old_one');"
        fid = ms.fingerprint('a.mjs', 'drop-table', line)
        root = make_repo({'a.mjs': line + '\n'},
                         {'schema': 1, 'max_count': 0, 'allowed': {fid: {'file': 'a.mjs', 'reason': 'x'}}})
        self.assertTrue(any('max_count' in p for p in ms.check(root)))

    def test_stale_baseline_entry_is_reported(self):
        root = make_repo({'a.mjs': "db.exec('SELECT 1');\n"},
                         {'schema': 1, 'max_count': 1, 'allowed': {'deadbeefdeadbeef': {'file': 'a.mjs', 'reason': 'gone'}}})
        self.assertTrue(any('no longer matches' in p for p in ms.check(root)))

    def test_tests_are_not_scanned(self):
        root = make_repo({'qa/x.test.mjs': "db.exec('DROP TABLE t');\n"},
                         {'schema': 1, 'max_count': 0, 'allowed': {}})
        self.assertEqual(ms.check(root), [])


if __name__ == '__main__':
    unittest.main()
