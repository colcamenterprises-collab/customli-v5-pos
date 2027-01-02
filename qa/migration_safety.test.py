"""Migration safety check: destructive schema changes must be reviewed."""
import hashlib, importlib.util, json, pathlib, subprocess, tempfile, unittest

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

    def test_multiline_destructive_sql_is_blocked(self):
        cases = [
            ('DROP\nTABLE orders', 'drop-table', 3),
            ('drop\r\n\r\n    table IF EXISTS orders', 'drop-table', 3),
            ('DROP\nCOLUMN note', 'drop-column', 3),
            ('ALTER TABLE orders\n  DROP COLUMN note', 'drop-column', 4),
            ('ALTER\nTABLE orders\n  DROP\nCOLUMN note', 'drop-column', 5),
            ('ALTER TABLE orders\n  DROP note', 'drop-column', 3),
            ('ALTER TABLE "orders"\n  DROP note', 'drop-column', 3),
            ('ALTER TABLE orders DROP\n  COLUMN note', 'drop-column', 3),
            ('ALTER TABLE orders\n  RENAME\nTO old_orders', 'rename', 4),
            ('ALTER TABLE orders RENAME\nCOLUMN a TO b', 'rename', 3),
            ('DROP\nINDEX orders_idx', 'drop-schema-object', 3),
            ('DROP\nTRIGGER orders_trigger', 'drop-schema-object', 3),
            ('DROP\nVIEW orders_view', 'drop-schema-object', 3),
        ]
        empty = {'schema': 1, 'max_count': 0, 'allowed': {}}
        root = make_repo({'migration.mjs': ''}, empty)
        for sql, rule, expected_line in cases:
            with self.subTest(sql=sql):
                (root / 'migration.mjs').write_bytes(("// migration\ndb.exec(`\n" + sql + ";`);\n").encode())
                findings = ms.scan(root)
                self.assertEqual([(f['rule'], f['line']) for f in findings], [(rule, expected_line)])
                problems = ms.check(root)
                self.assertEqual(len(problems), 1, problems)
                self.assertIn(f'migration.mjs:{expected_line} {rule}', problems[0])

    def test_multiline_additive_and_separate_statements(self):
        sql = "db.exec(`ALTER TABLE orders\nADD COLUMN tip INTEGER;\nSELECT 1;`);\nconst drop = false;\n"
        root = make_repo({'migration.mjs': sql}, {'schema': 1, 'max_count': 0, 'allowed': {}})
        self.assertEqual(ms.scan(root), [])
        (root / 'migration.mjs').write_text("db.exec(`ALTER TABLE orders\nADD COLUMN tip INTEGER; DROP\nTABLE legacy;`);\n")
        self.assertEqual([f['rule'] for f in ms.scan(root)], ['drop-table'])

    def test_multiline_statement_does_not_hide_behind_same_line_finding(self):
        line = "db.exec('DROP TABLE reviewed'); db.exec(`DROP"
        fid = ms.fingerprint('migration.mjs', 'drop-table', line)
        root = make_repo({'migration.mjs': line + "\nTABLE unreviewed;`);\n"},
                         {'schema': 1, 'max_count': 1, 'allowed': {fid: {'file': 'migration.mjs', 'reason': 'reviewed'}}})
        findings = ms.scan(root)
        self.assertEqual(len(findings), 2)
        self.assertEqual(findings[0]['id'], fid)
        problems = ms.check(root)
        self.assertEqual(len(problems), 1, problems)
        self.assertIn(findings[1]['id'], problems[0])

    def test_multiline_and_existing_baseline_entries(self):
        single = "db.exec('DROP TABLE old_one');"
        single_id = hashlib.sha256(f'migration.mjs\0drop-table\0{single}'.encode()).hexdigest()[:16]
        multi = "db.exec(`DROP\n    TABLE old_two;`);"
        multi_id = ms.fingerprint('migration.mjs', 'drop-table', "db.exec(`DROP TABLE old_two;`);")
        meta = {'file': 'migration.mjs', 'reason': 'reviewed'}
        baseline = {'schema': 1, 'max_count': 2, 'allowed': {single_id: meta, multi_id: meta}}
        root = make_repo({'migration.mjs': single + '\n' + multi + '\n'}, baseline)
        self.assertEqual({f['id'] for f in ms.scan(root)}, {single_id, multi_id})
        self.assertEqual(ms.check(root), [])
        (root / 'migration.mjs').write_text('// moved\n' + single + '\n' + multi.replace('    TABLE', '  TABLE') + '\n')
        self.assertEqual(ms.check(root), [])
        (root / 'migration.mjs').write_text(single + '\n')
        self.assertTrue(any('no longer matches' in p for p in ms.check(root)))

if __name__ == '__main__':
    unittest.main()
