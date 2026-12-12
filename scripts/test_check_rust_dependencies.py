import unittest
from datetime import date
from pathlib import Path
from tempfile import TemporaryDirectory

from check_rust_dependencies import commands


class RustPolicyTests(unittest.TestCase):
    def test_only_approved_notices_in_both_tools(self):
        notices = ["RUSTSEC-2026-0543", "RUSTSEC-2026-0555", "RUSTSEC-2026-0542"]
        with TemporaryDirectory() as directory:
            for day in (date(2026, 12, 12), date(2027, 1, 10)):
                deny, audit = commands(day, Path(directory))
                self.assertEqual(audit, ["cargo", "audit", "-D", "warnings"] +
                                 [arg for notice in notices for arg in ("--ignore", notice)])
                policy = Path(deny[4]).read_text()
                self.assertEqual(policy, Path("deny.toml").read_text().replace(
                    "ignore = []", 'ignore = ["' + '", "'.join(notices) + '"]'))

    def test_strict_outside_window(self):
        with TemporaryDirectory() as directory:
            for day in (date(2026, 12, 11), date(2027, 1, 11)):
                deny, audit = commands(day, Path(directory))
                self.assertEqual(deny[4], "deny.toml")
                self.assertEqual(audit, ["cargo", "audit", "-D", "warnings"])
