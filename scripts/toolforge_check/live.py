"""Check that a published language is complete and can update by itself."""

from __future__ import annotations

from pathlib import Path

from toolforge_check.records import file_problem, read_json, row_limits, themes_problem


def check_live(root: Path, wiki: str, context: dict) -> tuple[list[str], str]:
    entry = context["lifecycle"]["wikis"].get(wiki, {})
    newest = context["newest"]
    problems = []
    if (entry.get("publication"), entry.get("refresh")) != ("published", "scheduled"):
        problems.append("is not published and scheduled")
    # Like the program itself: an entry without the setting is allowed to update.
    if not context["capacity"].get(wiki, {"publication_eligible": False}).get("publication_eligible", True):
        problems.append("may not update by itself: no capacity entry in the deployed program")
    proof = context["gate"]["wiki_proofs"].get(wiki)
    if proof is None:
        return [*problems, "is not in the published data"], ""
    snapshot = proof["snapshot"]
    if snapshot != newest:
        problems.append(f"shows {snapshot}, newest is {newest}")
    if context["public"].get(wiki) != snapshot:
        problems.append(f"the public site reports {context['public'].get(wiki)}, not {snapshot}")
    for metric, limit in row_limits(context["lifecycle"], wiki).items():
        artifact = proof["artifacts"].get(metric)
        if artifact is None or artifact["rows"] < limit:
            problems.append(f"{metric} is missing or below its minimum of {limit}")
            continue
        problems.append(file_problem(root / "output" / artifact["path"], artifact))
    if not (root / "site-dist/browser-data/gdp" / f"{wiki}.parquet").is_file():
        problems.append("has no data file on the site")
    problems.append(themes_problem(root / "output" / wiki / "article_themes.json", wiki, snapshot))
    accounts = root / "output/_staging/account-creations" / f"{wiki}.json"
    if not accounts.is_file() or read_json(accounts)["snapshot"] != snapshot:
        problems.append(f"registrations for {snapshot} are missing")
    return [p for p in problems if p], f"snapshot={snapshot} run={proof['candidate_run_id']}"
