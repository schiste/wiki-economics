"""Tests for scripts/toolforge_check."""

from __future__ import annotations

import hashlib
import io
import json
import os
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from tempfile import TemporaryDirectory

from toolforge_check import __main__ as checker
from toolforge_check.capacity import capacity_problem
from toolforge_check.records import themes_problem
from toolforge_check.tested import proposed_minimum

NEWEST = "2001-03"


def write(path: Path, value: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(value if isinstance(value, str) else json.dumps(value))


def artifact(folder: Path, relative: str, rows: int) -> dict:
    write(folder / relative, f"{relative} {rows}")
    raw = (folder / relative).read_bytes()
    return {"path": relative, "rows": rows, "bytes": len(raw), "sha256": hashlib.sha256(raw).hexdigest()}


class CheckToolforgeWikisTests(unittest.TestCase):
    def setUp(self) -> None:
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.dumps = self.root / "dumps"
        for name in ("2001-02", NEWEST, "readme.html"):
            (self.dumps / name).mkdir(parents=True)
        write(self.root / "config/wiki-lifecycle.json", {
            "wikis": {
                "newwiki": {"publication": "hidden", "refresh": "qualification"},
                "livewiki": {"publication": "published", "refresh": "scheduled"},
            },
            "publication_contract": {"datasets": {
                "gdp": {"minimum_rows_per_wiki": 100},
                "patrol": {"minimum_rows_per_wiki": 100, "minimum_rows_by_wiki": {"livewiki": 10}},
            }},
        })
        self.public = {"status": "healthy", "alerts": [], "summary": {"publishedSnapshots": {"livewiki": NEWEST}}}

    def themes(self, wiki: str) -> dict:
        return {"wiki": wiki, "snapshot": NEWEST, "start": "2001-01", "people": [[0, 0], [0, 0], [1, 0]], "bots": [[0, 0]] * 3}

    def add_tested(self, output: str = "capacity/qualifications/newwiki/run/output") -> Path:
        folder = self.root / output / f"_qualifications/newwiki/{NEWEST}/run"
        write(folder / "newwiki/article_themes.json", self.themes("newwiki"))
        write(folder / "newwiki/account_creations.json", {"wiki": "newwiki", "snapshot": NEWEST})
        write(folder / "qualification.json", {
            "wiki": "newwiki", "snapshot": NEWEST, "run_id": "run", "workload_profile": {"profile": "small"},
            "artifacts": [
                artifact(folder, "newwiki/gdp.parquet", 500),
                artifact(folder, "newwiki/patrol.parquet", 57),
            ],
        })
        return folder

    def add_live(self, *, capacity: dict | None = None, seen: int = 1) -> None:
        output = self.root / "output"
        write(output / "publication-gate.json", {"wiki_proofs": {"livewiki": {
            "snapshot": NEWEST, "candidate_run_id": "run",
            "artifacts": {
                "gdp": artifact(output, "livewiki/gdp.parquet", 500),
                "patrol": artifact(output, "livewiki/patrol.parquet", 57),
            },
        }}})
        write(output / "livewiki/article_themes.json", self.themes("livewiki"))
        write(output / "livewiki/account_creations.json", {"wiki": "livewiki", "snapshot": NEWEST})
        write(self.root / "site-dist/browser-data/gdp/livewiki.parquet", "x")
        policy = {"schema_version": 1, "workload_profile_admission": {}, "wikis": {"livewiki": {}} if capacity is None else capacity}
        write(self.root / "app/current/wiki-econ", f"\0\1{json.dumps(policy)}\0tail")
        report = {"scheduled": 0, "unchanged": seen, "leased": 0, "quarantined": 0, "failures": []}
        write(self.root / "wiki-econ-fleet-controller.out", f"start\n{json.dumps(report)}\nend\n")

    def run_check(self, *argv: str) -> tuple[int, str]:
        stdout = io.StringIO()
        with redirect_stdout(stdout), redirect_stderr(io.StringIO()):
            code = checker.main(list(argv), self.root, self.dumps, lambda: self.public)
        return code, stdout.getvalue()

    def test_tested_language_passes_and_proposes_a_minimum(self) -> None:
        self.add_tested()
        code, text = self.run_check("tested", "newwiki")
        self.assertEqual(code, 0, text)
        self.assertIn('minimums_to_set={"patrol": 51}', text)

    def test_finds_a_test_that_ran_in_the_shared_output_folder(self) -> None:
        self.add_tested("output")
        code, text = self.run_check("tested", "newwiki")
        self.assertEqual(code, 0, text)

    def test_tested_language_fails_on_a_changed_file(self) -> None:
        folder = self.add_tested()
        path = folder / "newwiki/gdp.parquet"
        path.write_text(path.read_text().replace("5", "6"))
        code, text = self.run_check("tested", "newwiki")
        self.assertEqual(code, 1)
        self.assertIn("gdp.parquet has changed", text)

    def test_a_month_without_article_edits_fails_only_for_an_active_edition(self) -> None:
        folder = self.add_tested()
        for before, code in (([0, 0], 1), ([1, 0], 0), ([1000, 200], 1)):
            themes = {**self.themes("newwiki"), "people": [[0, 0], before, [0, 0]]}
            write(folder / "newwiki/article_themes.json", themes)
            self.assertEqual(self.run_check("tested", "newwiki")[0], code, before)

    def test_language_without_a_run_fails(self) -> None:
        code, text = self.run_check("tested", "otherwiki")
        self.assertEqual(code, 1)
        self.assertIn("not registered", text)
        self.assertIn("no finished test run", text)

    def test_live_language_passes(self) -> None:
        self.add_live()
        code, text = self.run_check("live")
        self.assertEqual(code, 0, text)
        self.assertIn("OK   livewiki", text)

    def test_live_language_that_cannot_update_fails(self) -> None:
        for capacity in ({}, {"livewiki": {"publication_eligible": False}}):
            self.add_live(capacity=capacity)
            code, text = self.run_check("live", "livewiki")
            self.assertEqual(code, 1)
            self.assertIn("may not update by itself", text)

    def test_wikibooks_needs_no_themes_and_another_project_uses_the_measured_size(self) -> None:
        self.assertEqual([proposed_minimum(rows) for rows in (1, 2, 57, 500)], [1, 1, 51, 450])
        self.assertIsNone(themes_problem(self.root / "missing.json", "frwikibooks", NEWEST))
        policy = {"wikis": {}, "smaller_editions": {"measured_compressed_bytes": 10, "measured_source_count": 1}}
        path = self.root / f"data/snapshots/frwikiquote/{NEWEST}/workload-profile.json"
        self.assertIn("never recorded", capacity_problem(self.root, "frwikiquote", NEWEST, policy))
        for size, allowed in ((10, True), (11, False)):
            write(path, {"profile": "small", "signals": {"total_compressed_bytes": size, "source_count": 1}})
            self.assertEqual(capacity_problem(self.root, "frwikiquote", NEWEST, policy) is None, allowed)
        self.assertIn("no capacity entry", capacity_problem(self.root, "frwiki", NEWEST, policy))

    def test_missing_registrations_and_old_public_month_fail(self) -> None:
        self.add_live()
        (self.root / "output/livewiki/account_creations.json").unlink()
        self.public["summary"]["publishedSnapshots"]["livewiki"] = "2001-02"
        code, text = self.run_check("live")
        self.assertEqual(code, 1)
        self.assertIn("registrations for 2001-03 are missing", text)
        self.assertIn("public site reports 2001-02", text)
        staged = self.root / "output/_staging/account-creations/livewiki.json"
        write(staged, {"wiki": "livewiki", "snapshot": NEWEST})
        self.assertNotIn("registrations", self.run_check("live")[1])

    def test_scheduler_that_missed_a_language_or_stopped_fails(self) -> None:
        self.add_live(seen=0)
        os.utime(self.root / "wiki-econ-fleet-controller.out", (0, 0))
        code, text = self.run_check("live")
        self.assertEqual(code, 1)
        self.assertIn("last saw 0 of 1", text)
        self.assertIn("not run for four days", text)

    def test_wrong_use_is_refused(self) -> None:
        for argv in ((), ("tested",), ("other", "newwiki")):
            self.assertEqual(self.run_check(*argv)[0], 2)


if __name__ == "__main__":
    unittest.main()
