import hashlib
import importlib.util
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

SCRIPT = Path(__file__).resolve().parents[1] / "verify-api-image.py"
spec = importlib.util.spec_from_file_location("verify_api_image", SCRIPT)
probe = importlib.util.module_from_spec(spec)
spec.loader.exec_module(probe)

IMAGE = "sha256:" + "a" * 64
INVALID = "b" * 64
COLD = "c" * 64
WEB = "d" * 64


def reply(stdout="", stderr="", code=0):
    return subprocess.CompletedProcess([], code, stdout, stderr)


class ApiImageTests(unittest.TestCase):
    def setUp(self):
        self.commands = []
        self.volumes = None
        self.invalid_exit = 1
        self.invalid_log = probe.DIAGNOSTIC
        self.probe_exit = 0
        self.drift = False
        self.cleanup_failure = False
        self.expected_hashes = [
            f"{hashlib.sha256((probe.ROOT / name).read_bytes()).hexdigest()}  /app/{name}"
            for name in probe.SOURCES
        ]
        patcher = patch.object(probe, "docker", side_effect=self.docker)
        patcher.start()
        self.addCleanup(patcher.stop)

    def docker(self, *args):
        self.commands.append(args)
        command = args[0]
        if args[:2] == ("image", "inspect"):
            return reply('["./docker-entrypoint.sh"]\n' + json.dumps(self.volumes))
        if command == "create":
            for flag in ("--pull=never", "--network=none", "--read-only"):
                self.assertIn(flag, args)
            self.assertTrue(set(args).isdisjoint({"--volume", "--mount", "--publish", "--privileged"}))
            self.assertEqual(args[-1], IMAGE)
            return reply(INVALID if "API_STARTUP_MODE=health-only " in args else COLD)
        if command == "start":
            return reply(code=self.invalid_exit if args[-1] == INVALID else 0)
        if command == "inspect":
            if args[-1] == INVALID:
                return reply(json.dumps({"Status": "exited", "ExitCode": self.invalid_exit}))
            self.assertEqual(args[-1], COLD)
            return reply('{"Running":true}')
        if command == "logs":
            return reply(stderr=self.invalid_log)
        if command == "exec":
            self.assertEqual(args[1], COLD)
            if args[2] == "sha256sum":
                return reply("wrong\n" if self.drift else "\n".join(self.expected_hashes))
            return reply(code=self.probe_exit if args[2] == "bun" else 0)
        if command == "rm":
            return reply(code=int(self.cleanup_failure and args[-1] == COLD))
        raise AssertionError(f"unexpected command: {command}")

    def removed(self):
        return [args[-1] for args in self.commands if args[0] == "rm"]

    def test_only_local_immutable_image_accepted(self):
        for image in ("latest", "api:dev", "registry.invalid/api@" + IMAGE):
            with self.assertRaisesRegex(ValueError, "immutable"):
                probe.verify(image)
        self.assertEqual(self.commands, [])

    def test_rejects_image_declaring_volume_before_running_it(self):
        self.volumes = {"/state": {}}
        with self.assertRaisesRegex(ValueError, "volumes"):
            probe.verify(IMAGE)
        self.assertEqual([args[0] for args in self.commands], ["image"])

    def test_accepts_verified_image_and_removes_both_probes(self):
        self.assertEqual(probe.verify(IMAGE), self.expected_hashes)
        self.assertEqual(self.removed(), [COLD, INVALID])

    def test_rejects_invalid_mode_with_startup_side_effects(self):
        self.invalid_log = "Running database migrations...\n" + probe.DIAGNOSTIC
        with self.assertRaisesRegex(ValueError, "performed work"):
            probe.verify(IMAGE)
        self.assertEqual(self.removed(), [INVALID])

    def test_rejects_failed_http_probe_and_cleans_up(self):
        self.probe_exit = 1
        with self.assertRaisesRegex(ValueError, "Docker command failed"):
            probe.verify(IMAGE)
        self.assertEqual(self.removed(), [COLD, INVALID])

    def test_rejects_source_drift_and_cleans_up(self):
        self.drift = True
        with self.assertRaisesRegex(ValueError, "history sources differ"):
            probe.verify(IMAGE)
        self.assertEqual(self.removed(), [COLD, INVALID])

    def test_cleanup_failure_does_not_skip_other_probe(self):
        self.cleanup_failure = True
        with self.assertRaisesRegex(ValueError, "remove probe containers"):
            probe.verify(IMAGE)
        self.assertEqual(self.removed(), [COLD, INVALID])


class WebImageTests(unittest.TestCase):
    def setUp(self):
        self.commands = []
        self.volumes = None
        self.command = ["nginx", "-g", "daemon off;"]
        self.running, self.ready, self.log = True, True, ""
        self.statuses = dict(probe.WEB_ROUTES)
        self.files = {"assets/app.js": 200, "assets/app.js.map": 404, "icon-192.png": 200,
                      "index.html": 200, "manifest.json": 200, "sw.js": 200}
        self.unanswered = self.mislabelled = None
        policy = probe.WEB_POLICY.findall((probe.ROOT / "apps/web/nginx.conf").read_text())
        self.headers = [f"{name}: {value}" for name, value in policy]
        digest = hashlib.sha256((probe.ROOT / "apps/web/nginx.conf").read_bytes()).hexdigest()
        self.conf = f"{digest}  /etc/nginx/conf.d/default.conf"
        self.conf_drift = False
        patcher = patch.object(probe, "docker", side_effect=self.docker)
        patcher.start()
        self.addCleanup(patcher.stop)

    def checksum(self, path):
        return f"{hashlib.sha256(path.encode()).hexdigest()}  ./{path}"

    def docker(self, *args, **options):
        self.commands.append(args)
        command = args[0]
        if args[:2] == ("image", "inspect"):
            return reply('["/docker-entrypoint.sh"]\n' + json.dumps(self.command)
                         + '\n{"80/tcp":{}}\n' + json.dumps(self.volumes))
        if command == "create":
            for flag in ("--pull=never", "--network=none", "--add-host", "api:127.0.0.1"):
                self.assertIn(flag, args)
            self.assertTrue(set(args).isdisjoint({"--volume", "--mount", "--publish", "--privileged"}))
            self.assertEqual(args[-1], IMAGE)
            return reply(WEB)
        if command == "start":
            return reply()
        if command == "inspect":
            self.assertEqual(args[-1], WEB)
            return reply(json.dumps({"Running": self.running, "ExitCode": 0 if self.running else 1}))
        if command == "logs":
            self.assertEqual(args[-1], WEB)
            return reply(stderr=self.log)
        if command == "exec":
            self.assertEqual(args[1], WEB)
            if args[2] == "wget":
                return reply(code=0 if self.ready else 1)
            self.assertEqual(args[2:4], ("sh", "-c"))
            return reply(self.transcript())
        if command == "rm":
            return reply()
        raise AssertionError(f"unexpected command: {command}")

    def transcript(self):
        """Probe output when wget replies as configured; 4xx/5xx replies repeat their status."""
        refused = "wget: can't connect to remote host (127.0.0.1): Connection refused"
        lines = []
        for path, status in self.statuses.items():
            lines.append("@@ " + path)
            if path == self.unanswered:
                lines.append(refused)
                continue
            lines.append(f"  HTTP/1.1 {status} Reason")
            if status >= 400:
                lines.append(f"wget: server returned error: HTTP/1.1 {status} Reason")
            if path == "/":
                lines += ["  " + header for header in self.headers]
        for path, status in self.files.items():
            lines.append("@@ " + path)
            if path == self.unanswered:
                lines.append(refused)
            else:
                lines.append(f"  HTTP/1.1 {status} Reason")
                if status >= 400:
                    lines.append(f"wget: server returned error: HTTP/1.1 {status} Reason")
            lines.append(self.checksum("index.html" if path == self.mislabelled else path))
        conf = "0" * 64 + self.conf[64:] if self.conf_drift else self.conf
        return "\n".join([*lines, "@@ conf", conf])

    def removed(self):
        return [args[-1] for args in self.commands if args[0] == "rm"]

    def test_accepts_verified_web_image_and_removes_probe(self):
        # BusyBox wget exits 1 on 4xx/5xx and repeats the code in its error text; neither decides.
        self.assertEqual(probe.verify_web(IMAGE), [
            self.conf,
            f"{hashlib.sha256(chr(10).join(self.checksum(p) for p in sorted(self.files)).encode()).hexdigest()}"
            "  /usr/share/nginx/html",
        ])
        self.assertEqual(self.removed(), [WEB])

    def test_rejects_proxy_route_falling_through_to_spa(self):
        self.statuses["/api/health"] = 200
        with self.assertRaisesRegex(ValueError, "web routes differ.*'/api/health': 200"):
            probe.verify_web(IMAGE)
        self.assertEqual(self.removed(), [WEB])

    def test_rejects_proxy_route_that_does_not_answer_502(self):
        for status in (403, 404, 503):
            self.statuses["/auth/callback"] = status
            with self.assertRaisesRegex(ValueError, "web routes differ.*'/auth/callback': " + str(status)):
                probe.verify_web(IMAGE)
        self.assertEqual(self.removed(), [WEB] * 3)

    def test_rejects_spa_route_without_index_fallback(self):
        self.statuses["/history"] = 404
        with self.assertRaisesRegex(ValueError, "web routes differ.*'/history': 404"):
            probe.verify_web(IMAGE)
        self.assertEqual(self.removed(), [WEB])

    def test_rejects_files_the_unprivileged_worker_cannot_read(self):
        # A private build context leaves public/ files at 0600 unless the image normalizes them.
        self.files.update({"sw.js": 403, "icon-192.png": 403, "manifest.json": 403})
        with self.assertRaisesRegex(ValueError, r"static files are not served as expected: "
                                                r"\{'icon-192\.png': 403, 'manifest\.json': 403, 'sw\.js': 403\}"):
            probe.verify_web(IMAGE)
        self.assertEqual(self.removed(), [WEB])

    def test_rejects_served_source_map(self):
        self.files["assets/app.js.map"] = 200
        with self.assertRaisesRegex(ValueError, r"static files are not served as expected.*app\.js\.map': 200"):
            probe.verify_web(IMAGE)
        self.assertEqual(self.removed(), [WEB])

    def test_rejects_missing_service_worker_or_manifest(self):
        for path in ("sw.js", "manifest.json"):
            del self.files[path]
            with self.assertRaisesRegex(ValueError, "shipped files are missing.*" + path.replace(".", r"\.")):
                probe.verify_web(IMAGE)
        self.assertEqual(self.removed(), [WEB] * 2)

    def test_rejects_reply_without_a_status_line(self):
        for path in ("/rss-extension/probe", "sw.js"):
            self.unanswered = path
            with self.assertRaisesRegex(ValueError, "no HTTP status line.*Connection refused"):
                probe.verify_web(IMAGE)
        self.assertEqual(self.removed(), [WEB] * 2)

    def test_rejects_checksum_recorded_for_another_file(self):
        self.mislabelled = "sw.js"
        with self.assertRaisesRegex(ValueError, "unexpected static asset listing"):
            probe.verify_web(IMAGE)
        self.assertEqual(self.removed(), [WEB])

    def test_rejects_home_page_with_a_changed_security_policy(self):
        for headers in (self.headers[1:], self.headers[:-1] + [self.headers[-1] + " https:"]):
            self.headers = headers
            with self.assertRaisesRegex(ValueError, "security headers differ"):
                probe.verify_web(IMAGE)
        self.assertEqual(self.removed(), [WEB] * 2)

    def test_rejects_nginx_configuration_drift(self):
        self.conf_drift = True
        with self.assertRaisesRegex(ValueError, "nginx configuration differs"):
            probe.verify_web(IMAGE)
        self.assertEqual(self.removed(), [WEB])

    def test_rejects_nginx_that_stops_and_reports_its_last_log_lines(self):
        self.running = False
        self.log = "/docker-entrypoint.sh: Configuration complete\nnginx: [emerg] socket() [::]:80 failed"
        with self.assertRaisesRegex(ValueError, r"nginx container stopped: exit 1: .*\[emerg\] socket\(\)"):
            probe.verify_web(IMAGE)
        self.assertEqual(self.removed(), [WEB])

    def test_rejects_nginx_that_never_answers_and_cleans_up(self):
        self.ready, self.log = False, "2026/11/26 13:00:00 [error] upstream could not bind"
        with patch.object(probe.time, "monotonic", side_effect=[0, 0, 16]), \
                patch.object(probe.time, "sleep"):
            with self.assertRaisesRegex(ValueError, "nginx readiness timed out: .*could not bind"):
                probe.verify_web(IMAGE)
        self.assertEqual(self.removed(), [WEB])

    def test_rejects_image_that_does_not_start_nginx(self):
        self.command = ["sh", "-c", "sleep 1"]
        with self.assertRaisesRegex(ValueError, "unexpected image command"):
            probe.verify_web(IMAGE)
        self.assertEqual([args[0] for args in self.commands], ["image"])


class CandidateArchiveTests(unittest.TestCase):
    payload = b"synthetic archive\x00\xff"

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.bundle = Path(temp.name).resolve() / "candidate"
        self.calls = []
        self.existing_images = ""
        self.saved_id = IMAGE
        self.save_status = 0
        patcher = patch.object(probe, "docker", side_effect=self.docker)
        patcher.start()
        self.addCleanup(patcher.stop)

    def docker(self, *args, **options):
        self.calls.append(args)
        if args[:2] == ("image", "save"):
            self.assertEqual(args[2:], (IMAGE,))
            options["stdout"].write(self.payload)
            return reply(code=self.save_status)
        if args[:2] == ("image", "ls"):
            return reply(self.existing_images)
        if args == ("image", "load"):
            self.assertEqual(options["stdin"].read(), self.payload)
            return reply()
        if args == ("image", "inspect", "--format={{.Id}}", IMAGE):
            return reply(self.saved_id)
        raise AssertionError(f"unexpected command: {args}")

    def save_bundle(self):
        with patch.object(probe, "verify", return_value=["synthetic source checksum"]) as verify:
            result = probe.save_verified(IMAGE, self.bundle)
            verify.assert_called_once_with(IMAGE)
        return result

    def test_retains_exact_verified_image_and_reloads_checked_archive(self):
        manifest = self.save_bundle()
        self.assertEqual(manifest["archiveSha256"], hashlib.sha256(self.payload).hexdigest())
        self.assertEqual((self.bundle / "image.tar").stat().st_mode & 0o777, 0o600)
        self.assertEqual(probe.load_verified(self.bundle), manifest)
        self.assertIn(("image", "load"), self.calls)

    def test_failed_save_does_not_publish_manifest_or_replace_candidate(self):
        self.save_status = 1
        with self.assertRaisesRegex(ValueError, "save failed"):
            self.save_bundle()
        self.assertFalse((self.bundle / "manifest.json").exists())
        with self.assertRaises(FileExistsError):
            self.save_bundle()
        self.assertEqual(self.calls, [("image", "save", IMAGE)])

    def test_corrupt_archive_is_not_loaded(self):
        self.save_bundle()
        (self.bundle / "image.tar").write_bytes(b"wrong")
        with self.assertRaisesRegex(ValueError, "checksum mismatch"):
            probe.load_verified(self.bundle)
        self.assertNotIn(("image", "load"), self.calls)

    def test_refuses_nonempty_destination_store_before_load(self):
        self.save_bundle()
        self.existing_images = IMAGE
        with self.assertRaisesRegex(ValueError, "empty isolated"):
            probe.load_verified(self.bundle)
        self.assertNotIn(("image", "load"), self.calls)

    def test_rejects_mismatched_loaded_image_id(self):
        self.save_bundle()
        self.saved_id = "sha256:" + "f" * 64
        with self.assertRaisesRegex(ValueError, "loaded image ID"):
            probe.load_verified(self.bundle)
