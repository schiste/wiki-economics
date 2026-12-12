"""Run strict Cargo checks with a temporary exception for maintenance notices."""

import json
import subprocess
from datetime import date, datetime, timezone
from pathlib import Path
from tempfile import TemporaryDirectory

# Polars and object_store still require the chrono family. Revisit upstream
# replacements before expiry. All other notices remain subject to normal CI.
MAINTENANCE = (
    "RUSTSEC-2026-0543",  # chrono
    "RUSTSEC-2026-0555",  # chrono-tz
    "RUSTSEC-2026-0542",  # humantime
)


def exceptions(today: date) -> tuple[str, ...]:
    return MAINTENANCE if date(2026, 12, 12) <= today < date(2027, 1, 11) else ()


def commands(today: date, scratch: Path) -> list[list[str]]:
    config = Path("deny.toml")
    audit = ["cargo", "audit", "-D", "warnings"]
    notices = exceptions(today)
    if notices:
        policy = config.read_text(encoding="utf-8")
        marker = "[advisories]\nignore = []"
        if policy.count(marker) != 1:
            raise ValueError("Review updated deny.toml before applying maintenance exceptions")
        config = scratch / "deny.toml"
        config.write_text(
            policy.replace(marker, "[advisories]\nignore = " + json.dumps(notices)),
            encoding="utf-8",
        )
        for notice in notices:
            audit.extend(["--ignore", notice])
    return [
        ["cargo", "deny", "check", "--config", str(config), "advisories", "bans", "licenses", "sources"],
        audit,
    ]


if __name__ == "__main__":
    with TemporaryDirectory() as directory:
        today = datetime.now(timezone.utc).date()
        if exceptions(today):
            print("Maintenance exceptions expire 2027-01-11 UTC", *exceptions(today), flush=True)
        results = [subprocess.run(cmd).returncode for cmd in commands(today, Path(directory))]
        raise SystemExit(int(any(results)))
