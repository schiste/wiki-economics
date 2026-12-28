"""Check on Toolforge that languages are really tested, or really live.

Read-only. Start it with scripts/check-toolforge-wikis.sh:

    tested WIKI...   the newest private test run of hidden languages, with the
                     row minimums to set at promotion
    live [WIKI...]   published languages, or every one when no name is given

Any FAIL line means the language is not done; the exit code is then 1.
"""

from __future__ import annotations

import json
import re
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from toolforge_check.live import check_live
from toolforge_check.records import read_json
from toolforge_check.site import deployed_capacity, discovery_problems, public_freshness
from toolforge_check.tested import check_tested

ROOT = Path("/data/project/wiki-economics")
# Checking a language mostly waits for the shared disk.
LANGUAGES_AT_ONCE = 8
DUMPS = Path("/public/dumps/public/other/mediawiki_history")


def main(argv: list[str], root: Path = ROOT, dumps: Path = DUMPS, freshness=public_freshness) -> int:
    if not argv or argv[0] not in ("tested", "live") or (argv[0] == "tested" and not argv[1:]):
        print(__doc__, file=sys.stderr)
        return 2
    mode, wikis = argv[0], argv[1:]
    lifecycle = read_json(root / "config/wiki-lifecycle.json")
    newest = max(p.name for p in dumps.iterdir() if re.fullmatch(r"\d{4}-\d{2}", p.name))
    general: list[str] = []
    if mode == "tested":
        results = {wiki: check_tested(root, wiki, lifecycle, newest) for wiki in wikis}
    else:
        scheduled = [w for w, entry in lifecycle["wikis"].items() if entry["refresh"] == "scheduled"]
        wikis = wikis or [w for w, e in lifecycle["wikis"].items() if e["publication"] == "published"]
        state = freshness()
        if state["status"] != "healthy":
            general.append(f"the site reports {state['status']}: {json.dumps(state['alerts'])}")
        general += discovery_problems(root / "wiki-econ-fleet-controller.out", len(scheduled), time.time())
        context = {
            "lifecycle": lifecycle,
            "newest": newest,
            "capacity": deployed_capacity(root / "app/current/wiki-econ"),
            "gate": read_json(root / "output/publication-gate.json"),
            "public": state["summary"]["publishedSnapshots"],
        }
        with ThreadPoolExecutor(LANGUAGES_AT_ONCE) as pool:
            checks = pool.map(lambda wiki: check_live(root, wiki, context), wikis)
            results = dict(zip(wikis, checks, strict=True))

    failed = bool(general)
    for problem in general:
        print(f"FAIL site: {problem}")
    for wiki, (problems, detail) in results.items():
        failed |= bool(problems)
        print(f"{'FAIL' if problems else 'OK  '} {wiki} {detail}".rstrip())
        for problem in problems:
            print(f"     - {problem}")
    return int(failed)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
