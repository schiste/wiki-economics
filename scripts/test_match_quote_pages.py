"""Tests for site/data-build/match_quote_pages.py, with the database replaced by a function."""
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "site/data-build"))
import match_quote_pages as match  # noqa: E402


class MatchQuotePages(unittest.TestCase):
    def test_own_language_comes_before_english(self):
        asked = []

        def run(wiki, sql):
            asked.append((wiki, sql))
            return {"tlwikiquote": [["7", "Rizal"], ["8", "O'Hara"], ["9", "Kawikaan"]],
                    "tlwiki": [["Rizal", "Q1"]], "enwiki": [["O'Hara", "Q2"]]}[wiki]

        rows = match.matched_pages("tlwikiquote", {"tlwiki", "enwiki"}, run)
        self.assertEqual(rows, ["tlwikiquote\t7\t1", "tlwikiquote\t8\t2"])
        self.assertEqual([wiki for wiki, _ in asked], ["tlwikiquote", "tlwiki", "enwiki"])
        self.assertIn("'O''Hara'", asked[2][1])
        self.assertNotIn("Rizal", asked[2][1])

    def test_nothing_is_asked_for_an_edition_without_unlinked_pages(self):
        self.assertEqual(match.matched_pages("enwikiquote", {"enwiki"}, lambda wiki, sql: {"enwikiquote": []}[wiki]), [])

    def test_a_half_empty_result_keeps_the_previous_table(self):
        with tempfile.TemporaryDirectory() as folder:
            table = Path(folder) / match.TABLE
            match.replace_table(table, ["b", "a", "c"])
            self.assertEqual(table.read_text(), "a\nb\nc\n")
            for rows in ([], ["a"]):
                with self.assertRaises(SystemExit):
                    match.replace_table(table, rows)
            self.assertEqual(table.read_text(), "a\nb\nc\n")
            self.assertEqual([path.name for path in Path(folder).iterdir()], [match.TABLE])

    def test_a_run_adds_nothing_to_the_release(self):
        with tempfile.TemporaryDirectory() as folder:
            release = Path(folder)
            for name in ("match_quote_pages.py", "wikidata_items.py"):
                shutil.copy(Path(match.__file__).with_name(name), release)
            wikis = release / "wikis.json"
            wikis.write_text('{"wikis": []}')
            before = sorted(release.rglob("*"))
            run = subprocess.run([sys.executable, release / "match_quote_pages.py", wikis, release],
                                 capture_output=True, text=True, check=False,
                                 env={"PATH": "/usr/bin:/bin"})
            self.assertIn("Only 0 matched pages", run.stderr)
            self.assertEqual(sorted(release.rglob("*")), before)


if __name__ == "__main__":
    unittest.main()
