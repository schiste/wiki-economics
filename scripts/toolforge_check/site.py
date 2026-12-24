"""Read what the deployed program, the scheduler and the public site report."""

from __future__ import annotations

import json
import urllib.request
from pathlib import Path

FRESHNESS_URL = "https://wiki-economics.toolforge.org/health/freshness.json"
# The scheduler looks for new history files at least every third day.
DISCOVERY_MAX_AGE_SECS = 4 * 86400


def deployed_capacity(binary: Path) -> dict:
    """Read the capacity policy that is compiled into the deployed program."""
    raw = binary.read_bytes()
    marker = raw.find(b'"workload_profile_admission"')
    start = raw.rfind(b"{", 0, raw.rfind(b'"schema_version"', 0, marker))
    if marker < 0 or start < 0:
        raise ValueError("the deployed program holds no capacity policy")
    text = raw[start : start + 1_000_000].decode("utf-8", "ignore")
    return json.JSONDecoder().raw_decode(text)[0]["wikis"]


def discovery_problems(log: Path, scheduled: int, now: float) -> list[str]:
    """Check that the monthly scheduler looked at every scheduled language."""
    reports = [line for line in log.read_text().splitlines() if line.startswith('{"scheduled"')]
    if not reports:
        return ["the scheduler has never reported"]
    report = json.loads(reports[-1])
    problems = []
    if now - log.stat().st_mtime > DISCOVERY_MAX_AGE_SECS:
        problems.append("the scheduler has not run for four days")
    if report["failures"] or report["quarantined"]:
        problems.append(f"the scheduler reports problems: {json.dumps(report)}")
    seen = sum(report[key] for key in ("scheduled", "unchanged", "leased"))
    if seen < scheduled:
        problems.append(f"the scheduler last saw {seen} of {scheduled} languages; check again after its next run")
    return problems


def public_freshness() -> dict:
    request = urllib.request.Request(FRESHNESS_URL, headers={"User-Agent": "toolforge-self-check"})
    with urllib.request.urlopen(request, timeout=30) as response:
        return json.load(response)
