"""Read-only contract for the PostgreSQL container of the isolated smoke stack.

Reads a psql report from stdin and compares it with the migration journal in this
checkout. Prints fixed messages only: never the report, paths or error details.
"""
import json
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1]
JOURNAL = ROOT / "packages/db/drizzle/meta/_journal.json"
PASS = "PASS: smoke PostgreSQL contract"
FAIL = "FAIL: smoke PostgreSQL contract rejected"

# The PostgreSQL image's bootstrap role only, and no application user settings.
EXPECTED = {"roles": "1", "users": "0"}


def expected_report():
    entries = len(json.loads(JOURNAL.read_text())["entries"])
    return {**EXPECTED, "migrations": str(entries)}


def verify(report, expected):
    actual = {}
    for line in report.splitlines():
        if not line.strip():
            continue
        key, separator, value = line.strip().partition("=")
        if not separator or key in actual:
            raise ValueError(FAIL)
        actual[key] = value
    if actual != expected:
        raise ValueError(FAIL)


if __name__ == "__main__":
    try:
        verify(sys.stdin.read(), expected_report())
    except (OSError, ValueError, KeyError, TypeError):
        print(FAIL, file=sys.stderr)
        sys.exit(1)
    print(PASS)
