"""Check that the deployed program lets a language update by itself."""

from __future__ import annotations

from pathlib import Path

from toolforge_check.records import read_json


def capacity_problem(root: Path, wiki: str, snapshot: str, policy: dict) -> str | None:
    """Apply the program's own rules, see src/workload_profile/capacity_policy.rs."""
    entry = policy["wikis"].get(wiki)
    if entry is not None:
        # Like the program itself: an entry without the setting is allowed to update.
        return None if entry.get("publication_eligible", True) else "may not update by itself: not eligible in the deployed program"
    measured = policy.get("smaller_editions")
    if wiki.endswith("wiki") or measured is None:
        return "may not update by itself: no capacity entry in the deployed program"
    path = root / "data/snapshots" / wiki / snapshot / "workload-profile.json"
    if not path.is_file():
        return "may not update by itself: its size was never recorded"
    profile = read_json(path)
    signals = profile["signals"]
    if (
        profile["profile"] != "small"
        or signals["total_compressed_bytes"] > measured["measured_compressed_bytes"]
        or signals["source_count"] > measured["measured_source_count"]
    ):
        return "may not update by itself: larger than the measured edition, so it needs its own capacity entry"
    return None
