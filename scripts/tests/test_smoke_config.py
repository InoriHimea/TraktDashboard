import copy
import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts/verify-smoke-config.py"
spec = importlib.util.spec_from_file_location("smoke_config", SCRIPT)
smoke = importlib.util.module_from_spec(spec)
spec.loader.exec_module(smoke)


class SmokeConfigTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="rss-smoke-test-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        project = "rss-smoke-123-1"
        services = {name: {
            "container_name": f"{project}-{name}",
            "restart": "no",
            "healthcheck": {"test": ["CMD", "synthetic-healthcheck"]},
            "networks": {"default": None},
        } for name in smoke.SERVICES}
        for name in ["api", "web"]:
            services[name]["image"] = f"trakt-{name}:{project}"
        for name, target in smoke.DATA_TARGETS.items():
            source = self.root / name
            source.mkdir()
            services[name]["volumes"] = [{
                "type": "bind", "source": str(source), "target": target,
                "bind": {"create_host_path": False},
            }]
        services["api"]["environment"] = {
            **dict.fromkeys(smoke.DISABLED_FLAGS, "false"),
            **dict.fromkeys(smoke.EMPTY_SETTINGS, ""),
        }
        self.config = {"name": project, "services": services, "networks": {"default": {"internal": True}}}

    def test_accepts_fresh_internal_bind_configuration(self):
        smoke.check_compose(self.config, str(self.root))

    def test_accepts_normalized_json_with_omitted_false_bind_options(self):
        for service in smoke.DATA_TARGETS:
            self.config["services"][service]["volumes"][0].pop("bind")
        smoke.check_compose(self.config, str(self.root))

    def test_requires_ci_project_and_scoped_container_names(self):
        for name in [None, "", "trakt-dashboard", "rss-smoke-123-1\n", 123]:
            config = copy.deepcopy(self.config)
            config["name"] = name
            with self.subTest(name=name), self.assertRaises(ValueError):
                smoke.check_compose(config, str(self.root))
        for service in smoke.SERVICES:
            for name in [None, "trakt-api", "rss-smoke-456-1-" + service]:
                config = copy.deepcopy(self.config)
                config["services"][service]["container_name"] = name
                with self.subTest(service=service, name=name), self.assertRaises(ValueError):
                    smoke.check_compose(config, str(self.root))

    def test_rejects_shared_application_image_tags(self):
        for service in ["api", "web"]:
            for image in [None, f"trakt-{service}:smoke", f"trakt-{service}:rss-smoke-456-1"]:
                config = copy.deepcopy(self.config)
                config["services"][service]["image"] = image
                with self.subTest(service=service, image=image), self.assertRaises(ValueError):
                    smoke.check_compose(config, str(self.root))

    def test_rejects_host_port_publication_for_every_service(self):
        for service in smoke.SERVICES:
            config = copy.deepcopy(self.config)
            config["services"][service]["ports"] = [{"target": 80, "published": "80"}]
            with self.subTest(service=service), self.assertRaises(ValueError):
                smoke.check_compose(config, str(self.root))

    def test_requires_enabled_healthchecks_and_no_restart(self):
        for service in smoke.SERVICES:
            for healthcheck in [None, {}, {"disable": True}, {"test": ["NONE"]},
                                {"test": []}, {"test": "exit 0"},
                                {"test": ["CMD", ""]}, {"test": ["CMD", "true"], "disable": True}]:
                config = copy.deepcopy(self.config)
                config["services"][service]["healthcheck"] = healthcheck
                with self.subTest(service=service, healthcheck=healthcheck), self.assertRaises(ValueError):
                    smoke.check_compose(config, str(self.root))
            config = copy.deepcopy(self.config)
            config["services"][service]["restart"] = "unless-stopped"
            with self.subTest(service=service), self.assertRaises(ValueError):
                smoke.check_compose(config, str(self.root))

    def test_rejects_named_volumes(self):
        self.config["volumes"] = {"old_data": {}}
        with self.assertRaises(ValueError):
            smoke.check_compose(self.config, str(self.root))

    def test_rejects_network_escape(self):
        for change in [
            lambda c: c["networks"]["default"].update(internal=False),
            lambda c: c["networks"]["default"].update(external=True),
            lambda c: c["services"]["api"].update(network_mode="host"),
            lambda c: c["services"]["api"].update(networks={"external": None}),
            lambda c: c["services"]["api"].update(privileged=True),
            lambda c: c["services"]["api"].update(volumes_from=["other"]),
        ]:
            config = copy.deepcopy(self.config)
            change(config)
            with self.subTest(config=config), self.assertRaises(ValueError):
                smoke.check_compose(config, str(self.root))

    def test_rejects_unexpected_services_and_application_mounts(self):
        for change in [
            lambda c: c["services"].update(extra={}),
            lambda c: c["services"].pop("web"),
            lambda c: c["services"]["api"].update(volumes=[{"type": "bind"}]),
            lambda c: c["services"]["web"].update(volumes=[{"type": "volume"}]),
        ]:
            config = copy.deepcopy(self.config)
            change(config)
            with self.subTest(config=config), self.assertRaises(ValueError):
                smoke.check_compose(config, str(self.root))

    def test_rejects_unsafe_bind_properties(self):
        for patch in [
            {"type": "volume"},
            {"target": "/other"},
            {"source": str(self.root)},
            {"source": "./postgres"},
            {"bind": {"create_host_path": True}},
            {"bind": {"create_host_path": "false"}},
            {"read_only": True},
        ]:
            config = copy.deepcopy(self.config)
            config["services"]["postgres"]["volumes"][0].update(patch)
            with self.subTest(patch=patch), self.assertRaises(ValueError):
                smoke.check_compose(config, str(self.root))

    def test_rejects_symlink_data_directory(self):
        (self.root / "postgres").rmdir()
        (self.root / "postgres").symlink_to(self.root / "redis", target_is_directory=True)
        with self.assertRaises(ValueError):
            smoke.check_compose(self.config, str(self.root))

    def test_rejects_existing_database_contents(self):
        (self.root / "postgres" / "PG_VERSION").write_text("16")
        with self.assertRaises(ValueError):
            smoke.check_compose(self.config, str(self.root))

    def test_requires_all_execution_flags_explicitly_false(self):
        for key in smoke.DISABLED_FLAGS:
            for value in [None, True, "true", "False", ""]:
                config = copy.deepcopy(self.config)
                config["services"]["api"]["environment"][key] = value
                with self.subTest(key=key, value=value), self.assertRaises(ValueError):
                    smoke.check_compose(config, str(self.root))

    def test_requires_empty_allowlists_and_proxies(self):
        for key in smoke.EMPTY_SETTINGS:
            config = copy.deepcopy(self.config)
            config["services"]["api"]["environment"][key] = "https://example.invalid"
            with self.subTest(key=key), self.assertRaises(ValueError):
                smoke.check_compose(config, str(self.root))

    def test_allows_only_covered_image_volume_declarations(self):
        for service in smoke.SERVICES:
            smoke.check_image_volumes(service, None)
            smoke.check_image_volumes(service, {})
            with self.subTest(service=service), self.assertRaises(ValueError):
                smoke.check_image_volumes(service, {"/unexpected": {}})
        for service, target in smoke.DATA_TARGETS.items():
            smoke.check_image_volumes(service, {target: {}})
        for value in [[], "volume", True]:
            with self.subTest(value=value), self.assertRaises(ValueError):
                smoke.check_image_volumes("api", value)

    def test_cli_fails_without_echoing_configuration(self):
        for payload in ['{"secret":"synthetic-do-not-print"}', 'not-json']:
            result = subprocess.run(
                [sys.executable, "-B", str(SCRIPT), "--compose", "--data-root", str(self.root)],
                input=payload, text=True, capture_output=True, check=False,
            )
            self.assertEqual(result.returncode, 1)
            self.assertNotIn("synthetic-do-not-print", result.stdout + result.stderr)
            self.assertNotIn("Traceback", result.stderr)

    def test_cli_accepts_resolved_configuration(self):
        result = subprocess.run(
            [sys.executable, "-B", str(SCRIPT), "--compose", "--data-root", str(self.root)],
            input=json.dumps(self.config), text=True, capture_output=True, check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)


class WiringTests(unittest.TestCase):
    def test_deployment_requires_preexisting_binds_and_default_off_rss(self):
        compose = (ROOT / "docker-compose.yml").read_text()
        self.assertNotIn("\nvolumes:\n", compose)
        self.assertEqual(compose.count("create_host_path: false"), 2)
        for key in ["POSTGRES_DATA_DIR", "REDIS_DATA_DIR"]:
            self.assertIn("${" + key + ":?", compose)
        example = (ROOT / ".env.example").read_text()
        for key in smoke.DISABLED_FLAGS[:2]:
            self.assertIn(key + ': "${' + key + ':-false}"', compose)
            self.assertIn(key + "=false\n", example)

    def test_ci_uses_override_and_validates_before_start(self):
        workflow = (ROOT / ".github/workflows/ci.yml").read_text()
        override = (ROOT / "docker-compose.ci.yml").read_text()
        self.assertIn("COMPOSE_FILE: docker-compose.yml:docker-compose.ci.yml", workflow)
        self.assertIn("internal: true", override)
        for key in smoke.DISABLED_FLAGS:
            self.assertIn(key + ': "false"', override)
        for key in smoke.EMPTY_SETTINGS:
            self.assertIn(key + ': ""', override)
        start = workflow.index("--env-file /dev/null up -d")
        self.assertLess(workflow.index("verify-smoke-config.py --compose"), start)
        self.assertLess(workflow.index('verify-smoke-config.py --image "$SERVICE"'), start)
        self.assertNotIn("down -v", workflow)
        self.assertNotIn("node-version: 20", workflow)
        self.assertIn("python3 -m unittest discover", workflow)
        self.assertIn("up -d --wait --wait-timeout 90", workflow)
        self.assertNotIn("sort -u", workflow)
        smoke_workflow = workflow.split("    smoke-test:\n", 1)[1].split("    # N6", 1)[0]
        self.assertNotIn("http://localhost", smoke_workflow)
        self.assertNotIn(".State.Health.Status", workflow)
        self.assertIn('exec -T -w /tmp api bun - --run "$MAP_PATH"', workflow)
        self.assertIn('< scripts/verify-smoke-http.mjs', workflow)
        self.assertIn("node --test scripts/tests/smoke-http.test.mjs", workflow)
        self.assertIn('test -n "$MAP_PATH"', workflow)
        self.assertIn("timeout-minutes: 20", workflow)
        self.assertEqual(override.count("ports: !reset []"), 4)
        for service in smoke.SERVICES:
            self.assertIn("${COMPOSE_PROJECT_NAME:?Set a unique CI project name}-" + service, override)
        self.assertEqual(override.count('restart: "no"'), 4)
        self.assertIn('docker build -t "$API_IMAGE"', workflow)
        self.assertIn('docker build -t "$WEB_IMAGE"', workflow)
        self.assertNotIn("trakt-api:smoke", workflow)
        self.assertNotIn("trakt-web:smoke", workflow)
        for line in workflow.splitlines():
            if "docker compose " in line and not line.lstrip().startswith("#") and "echo " not in line:
                self.assertIn("docker compose --env-file /dev/null ", line)


if __name__ == "__main__":
    unittest.main()
