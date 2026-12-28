"""Check the newest private test run of a hidden language."""

from __future__ import annotations

import json
import math
from pathlib import Path

from toolforge_check.records import file_problem, read_json, row_limits, themes_problem
from toolforge_check.registrations import registrations_problem


def newest_receipt(root: Path, wiki: str) -> Path | None:
    """Workers test in the shared output folder, or for English in a folder per run."""
    runs = f"_qualifications/{wiki}/*/*/qualification.json"
    found = [
        *(root / "output").glob(runs),
        *(root / "capacity/qualifications" / wiki).glob(f"*/output/{runs}"),
    ]
    return max(found, key=lambda path: path.stat().st_mtime, default=None)


def proposed_minimum(rows: int) -> int:
    """About 90% of the measured rows, rounded down to two digits, and never zero."""
    target = max(1, rows * 9 // 10)
    step = 10 ** max(0, int(math.log10(target)) - 1)
    return target // step * step


def check_tested(root: Path, wiki: str, lifecycle: dict, newest: str) -> tuple[list[str], str]:
    entry = lifecycle["wikis"].get(wiki, {})
    problems = []
    if (entry.get("publication"), entry.get("refresh")) != ("hidden", "qualification"):
        problems.append("is not registered as hidden and in testing")
    path = newest_receipt(root, wiki)
    if path is None:
        return [*problems, "has no finished test run"], ""
    receipt = read_json(path)
    if receipt["wiki"] != wiki:
        problems.append(f"receipt is for {receipt['wiki']}")
    if receipt["snapshot"] != newest:
        problems.append(f"tested on {receipt['snapshot']}, newest is {newest}")
    rows = {Path(a["path"]).stem: a["rows"] for a in receipt["artifacts"]}
    minimums = {}
    for metric, limit in row_limits(lifecycle, wiki).items():
        if not rows.get(metric):
            problems.append(f"{metric} is missing or empty")
        elif rows[metric] < limit:
            minimums[metric] = proposed_minimum(rows[metric])
    problems += filter(None, (file_problem(path.parent / a["path"], a) for a in receipt["artifacts"]))
    problems.append(themes_problem(path.parent / wiki / "article_themes.json", wiki, receipt["snapshot"]))
    problems.append(registrations_problem(path.parent, wiki, receipt["snapshot"]))
    size = receipt["workload_profile"]["profile"]
    detail = (
        f"run={receipt['run_id']} snapshot={receipt['snapshot']} size={size}"
        f" rows={json.dumps(rows)} minimums_to_set={json.dumps(minimums)}"
    )
    return [p for p in problems if p], detail
