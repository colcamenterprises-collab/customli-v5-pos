import importlib.util, pathlib, subprocess, tempfile, unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('explicit_columns', ROOT / 'scripts/explicit-columns-check.py')
ec = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ec)


def repo(files):
    root = pathlib.Path(tempfile.mkdtemp(prefix='explicit-columns-'))
    subprocess.run(['git', 'init', '-q', str(root)], check=True)
    for name, text in files.items():
        (root / name).parent.mkdir(parents=True, exist_ok=True); (root / name).write_text(text)
    subprocess.run(['git', '-C', str(root), 'add', '-A'], check=True)
    return root


class ExplicitColumnsTest(unittest.TestCase):
    def test_repository_has_no_positional_inserts(self):
        self.assertEqual(ec.find_positional_inserts(ROOT), [])

    def test_positional_insert_is_reported(self):
        root = repo({'a.mjs': "db.prepare('INSERT INTO shifts VALUES(?,?)')\n"})
        self.assertEqual(len(ec.find_positional_inserts(root)), 1)

    def test_insert_or_ignore_positional_is_reported(self):
        root = repo({'a.mjs': "db.prepare('insert or ignore into shifts\n  values (?,?)')\n"})
        self.assertEqual(len(ec.find_positional_inserts(root)), 1)

    def test_explicit_columns_pass(self):
        root = repo({'a.mjs': "db.prepare('INSERT INTO shifts(id,opened_at) VALUES(?,?)')\n"})
        self.assertEqual(ec.find_positional_inserts(root), [])

    def test_tests_are_not_scanned(self):
        root = repo({'qa/x.test.mjs': "db.prepare('INSERT INTO shifts VALUES(?,?)')\n"})
        self.assertEqual(ec.find_positional_inserts(root), [])


if __name__ == '__main__':
    unittest.main()
