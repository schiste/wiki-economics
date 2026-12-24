"""Check the report of new accounts."""

from __future__ import annotations

from pathlib import Path

from toolforge_check.records import read_json


def registrations_problem(output: Path, wiki: str, snapshot: str) -> str | None:
    """Languages last updated before the count joined the pipeline have a staged report."""
    places = (output / wiki / "account_creations.json", output / "_staging/account-creations" / f"{wiki}.json")
    report = next((read_json(path) for path in places if path.is_file()), {})
    if (report.get("wiki"), report.get("snapshot")) != (wiki, snapshot):
        return f"registrations for {snapshot} are missing"
    return None
