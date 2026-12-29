"""Read results and compare them with their records."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path


SEARCH_DUMPS = Path("/public/dumps/public/other/cirrus_search_index")


def read_json(path: Path) -> dict:
    return json.loads(path.read_text())


def file_problem(path: Path, record: dict) -> str | None:
    """Compare a file with the size and SHA-256 in its record."""
    if not path.is_file():
        return f"{path.name} is missing"
    if path.stat().st_size != record["bytes"]:
        return f"{path.name} has the wrong size"
    with path.open("rb") as handle:
        digest = hashlib.file_digest(handle, "sha256").hexdigest()
    return None if digest == record["sha256"] else f"{path.name} has changed"


def themes_problem(path: Path, wiki: str, snapshot: str) -> str | None:
    # The chapters of a textbook are not sorted into themes.
    if wiki.endswith("wikibooks"):
        return None
    if not path.is_file():
        # Without a single article an edition has no search dump to count themes from.
        has_search_dump = any(SEARCH_DUMPS.glob(f"*/index_name={wiki}_content"))
        return "article themes are missing" if has_search_dump or not SEARCH_DUMPS.is_dir() else None
    themes = read_json(path)
    if (themes["wiki"], themes["snapshot"]) != (wiki, snapshot):
        return f"article themes are for {themes['wiki']} {themes['snapshot']}"
    (year, month), (last_year, last_month) = (map(int, m.split("-")) for m in (themes["start"], snapshot))
    if len(themes["people"]) != (last_year - year) * 12 + last_month - month + 1:
        return "article themes do not cover every month"
    edits = [sum(people) + sum(bots) for people, bots in zip(themes["people"], themes["bots"], strict=True)]
    # An edition outside Wikipedia can consist of project pages only.
    if not sum(edits) and wiki.endswith("wiki"):
        return "article themes have no edits"
    # Small editions have months without any; an active one does not stop at once.
    if not edits[-1] and sum(edits[-13:-1]) >= 1200:
        return "article themes have no edits in the last month"
    return None


def row_limits(lifecycle: dict, wiki: str) -> dict[str, int]:
    return {
        metric: rule.get("minimum_rows_by_wiki", {}).get(wiki, rule["minimum_rows_per_wiki"])
        for metric, rule in lifecycle["publication_contract"]["datasets"].items()
    }
