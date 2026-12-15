#!/usr/bin/env python3
"""Check resolved CI Compose input or image volume declarations without starting services."""

import argparse
import json
from pathlib import Path
import re
import sys


DATA_TARGETS = {"postgres": "/var/lib/postgresql/data", "redis": "/data"}
SERVICES = {"postgres", "redis", "api", "web"}
DISABLED_FLAGS = (
    "RSS_MANUAL_PAUSE_ENABLED",
    "RSS_LIFECYCLE_DRY_RUN_ENABLED",
    "SYNC_SCHEDULER_ENABLED",
    "JELLYFIN_COLLECTION_SCHEDULER_ENABLED",
)
EMPTY_SETTINGS = (
    "RSS_NAS_ALLOWED_ORIGINS",
    "RSS_FEED_ALLOWED_ORIGINS",
    "HTTP_PROXY",
    "HTTPS_PROXY",
)


def require(condition, message):
    if not condition:
        raise ValueError(message)


def check_image_volumes(service, declarations):
    require(service in SERVICES, "Unknown smoke service")
    require(declarations is None or isinstance(declarations, dict), "Invalid volume declaration")
    allowed = {DATA_TARGETS[service]} if service in DATA_TARGETS else set()
    require(set(declarations or {}) <= allowed, "Image declares an uncovered volume")


def check_compose(config, data_root):
    require(isinstance(config, dict), "Invalid Compose object")
    project = config.get("name")
    require(isinstance(project, str) and re.fullmatch(r"rss-smoke-[0-9]+-[0-9]+", project), "Invalid CI project")
    services = config.get("services", {})
    require(isinstance(services, dict) and set(services) == SERVICES, "Unexpected service set")
    require(not config.get("volumes"), "Named volumes are forbidden")
    networks = config.get("networks", {})
    require(set(networks) == {"default"}, "Unexpected network set")
    require(networks["default"].get("internal") is True, "Smoke network must be internal")
    require(not networks["default"].get("external"), "External networks are forbidden")

    root = Path(data_root)
    require(root.is_absolute() and root.is_dir(), "Smoke data root must exist and be absolute")
    require(root.resolve() == root, "Smoke data root must be canonical")
    for name, service in services.items():
        require(service.get("container_name") == f"{project}-{name}", "Container must belong to this smoke run")
        if name in {"api", "web"}:
            require(service.get("image") == f"trakt-{name}:{project}", "Application image must belong to this smoke run")
        require(not service.get("ports"), "Published host ports are forbidden")
        require(service.get("restart") == "no", "Smoke services must not restart automatically")
        health = service.get("healthcheck")
        require(isinstance(health, dict) and not health.get("disable"), "Healthcheck is required")
        test = health.get("test")
        require(isinstance(test, list) and len(test) > 1 and test[0] in {"CMD", "CMD-SHELL"}
                and all(isinstance(part, str) and part for part in test), "Healthcheck must be enabled")
        require(not service.get("network_mode"), "Network mode overrides are forbidden")
        require(set(service.get("networks", {})) == {"default"}, "Service must use internal network")
        require(not service.get("privileged"), "Privileged services are forbidden")
        require(not service.get("volumes_from"), "Inherited volumes are forbidden")
        mounts = service.get("volumes", [])
        if name not in DATA_TARGETS:
            require(not mounts, "Application services must not mount host data")
            continue
        require(len(mounts) == 1, "Database must have exactly one bind mount")
        mount = mounts[0]
        require(mount.get("type") == "bind", "Only host bind mounts are permitted")
        require(mount.get("target") == DATA_TARGETS[name], "Unexpected data mount target")
        # Compose's normalized JSON may omit false-valued bind options.
        require(mount.get("bind", {}).get("create_host_path", False) is False, "Automatic directory creation is forbidden")
        source = Path(mount.get("source", ""))
        expected = root / name
        require(source == expected and source.is_dir(), "Data mount is outside this smoke run")
        require(source.resolve() == expected, "Symlink data mounts are forbidden")
        require(not any(source.iterdir()), "Smoke data directories must be empty before startup")
        require(not mount.get("read_only"), "Synthetic database bind must be writable")

    environment = services["api"].get("environment", {})
    for key in DISABLED_FLAGS:
        require(environment.get(key) == "false", "Smoke execution flags must be explicitly false")
    for key in EMPTY_SETTINGS:
        require(environment.get(key) == "", "Smoke allowlists and proxies must be empty")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--compose", action="store_true")
    mode.add_argument("--image", choices=sorted(SERVICES))
    parser.add_argument("--data-root")
    args = parser.parse_args()
    try:
        data = json.load(sys.stdin)
        if args.compose:
            require(bool(args.data_root), "Smoke data root is required")
            check_compose(data, args.data_root)
        else:
            check_image_volumes(args.image, data)
    except (ValueError, TypeError, KeyError, AttributeError, OSError):
        # Never echo resolved configuration: it includes even the synthetic DB credentials.
        print("FAIL: smoke configuration or volume contract rejected", file=sys.stderr)
        return 1
    print("PASS: smoke configuration contract")
    return 0


if __name__ == "__main__":
    sys.exit(main())
