import importlib.util
from pathlib import Path
import subprocess
import sys
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / "verify-smoke-postgres.py"
spec = importlib.util.spec_from_file_location("verify_smoke_postgres", SCRIPT)
probe = importlib.util.module_from_spec(spec)
spec.loader.exec_module(probe)

WORKFLOW = SCRIPT.parents[1] / ".github/workflows/ci.yml"


def report(**changes):
    lines = {**probe.expected_report(), **{key: str(value) for key, value in changes.items()}}
    return "".join(f"{key}={value}\n" for key, value in lines.items())


class SmokePostgresTests(unittest.TestCase):
    def test_accepts_the_journal_report(self):
        probe.verify(report(), probe.expected_report())

    def test_rejects_a_partial_migration_journal(self):
        migrations = int(probe.expected_report()["migrations"])
        with self.assertRaises(ValueError):
            probe.verify(report(migrations=migrations - 1), probe.expected_report())

    def test_rejects_application_users_and_extra_roles(self):
        for changes in [{"users": 1}, {"roles": 2}, {"roles": 0}]:
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                probe.verify(report(**changes), probe.expected_report())

    def test_rejects_missing_extra_malformed_and_empty_reports(self):
        bad = [
            "",
            "roles=1\nmigrations=26\n",
            report() + "temp=1\n",
            "roles=1\nusers\nmigrations=26\n",
            "roles=1\nroles=1\nusers=0\nmigrations=26\n",
        ]
        for text in bad:
            with self.subTest(text=text), self.assertRaises(ValueError):
                probe.verify(text, probe.expected_report())

    def test_cli_prints_fixed_messages_only(self):
        for text, code, stdout, stderr in [
            (report(), 0, probe.PASS + "\n", ""),
            (report(users=3), 1, "", probe.FAIL + "\n"),
        ]:
            with self.subTest(code=code):
                result = subprocess.run(
                    [sys.executable, "-B", str(SCRIPT)],
                    input=text,
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual((result.returncode, result.stdout, result.stderr), (code, stdout, stderr))


class WiringTests(unittest.TestCase):
    def test_smoke_checks_postgres_between_startup_and_http_contracts(self):
        workflow = WORKFLOW.read_text()
        start = workflow.index("up -d --wait --wait-timeout 90")
        check = workflow.index("exec -T postgres sh -c")
        probe_step = workflow.index("exec -T -w /tmp api bun")
        self.assertLess(start, check)
        self.assertLess(check, probe_step)
        self.assertIn("psql -v ON_ERROR_STOP=1 -U \"$POSTGRES_USER\" -d \"$POSTGRES_DB\" -At", workflow)
        self.assertIn("| python3 -B scripts/verify-smoke-postgres.py", workflow)
        self.assertIn(
            "python3 -B -m unittest discover -s scripts/tests -p 'test_smoke_postgres.py'", workflow
        )


if __name__ == "__main__":
    unittest.main()
