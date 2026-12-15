#!/usr/bin/env python3
"""Verify a locally built API or Web image without credentials, mounts, or external networking."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time

ROOT = Path(__file__).resolve().parents[1]
SOURCES = ("apps/api/src/services/sync.ts", "apps/api/src/services/sync-history.ts")
DIAGNOSTIC = "Invalid API_STARTUP_MODE: expected normal or health-only"
ID = re.compile(r"sha256:[0-9a-f]{64}")
CONTAINER_ID = re.compile(r"[0-9a-f]{64}")
# Nothing listens on the API upstream inside the probe, so the proxy locations must answer 502
# where the SPA fallback would answer 200. The status line alone is evidence: the image's
# BusyBox wget exits 1 on a 4xx/5xx reply, not the 8 GNU wget uses.
WEB_ROUTES = {"/": 200, "/history": 200, "/api/health": 502, "/auth/callback": 502,
              "/rss-extension/probe": 502}
# Shipped files that only a readable image lets the unprivileged nginx worker serve.
WEB_REQUIRED = ("index.html", "sw.js", "manifest.json")
WEB_CHECK = f"""
for path in {' '.join(WEB_ROUTES)}; do
    echo "@@ $path"; wget -q -S -O /dev/null "http://127.0.0.1$path" 2>&1
done
echo "@@ conf"; sha256sum /etc/nginx/conf.d/default.conf
cd /usr/share/nginx/html
find . -type f | LC_ALL=C sort | while read -r file; do
    echo "@@ ${{file#./}}"
    wget -q -S -O /dev/null "http://127.0.0.1/${{file#./}}" 2>&1; sha256sum "$file"
done
"""
WEB_ASSET_LINE = re.compile(r"[0-9a-f]{64}  \./.+")
WEB_STATUS = re.compile(r"HTTP/[0-9.]+ ([0-9]{3})")
WEB_POLICY = re.compile(r'^\s*add_header\s+(\S+)\s+"([^"]*)"\s+always;', re.M)
PROBE = """
const base = 'http://127.0.0.1:3001';
const options = {redirect:'error', signal:AbortSignal.timeout(2000)};
const health = await fetch(base + '/health', options);
if (health.status !== 200) throw new Error('health status');
const status = await health.json();
if (status?.ok !== true || status.mode !== 'health-only') throw new Error('health mode');
for (const [method, path] of [
    ['POST', '/health'], ['GET', '/auth/callback'], ['POST', '/auth/trakt/device/poll'],
    ['GET', '/api/trakt'], ['POST', '/api/sync'], ['GET', '/missing'],
]) {
    const response = await fetch(base + path, {...options, method});
    if (response.status !== 503) throw new Error('non-health route was not blocked');
    await response.body?.cancel();
}
"""


def docker(*args, timeout=10, **streams):
    return subprocess.run(
        ["docker", *args],
        **({"capture_output": True} if not streams else streams),
        text=True, timeout=timeout, check=False,
    )


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def output(*args):
    result = docker(*args)
    require(result.returncode == 0, "Docker command failed")
    return result.stdout.strip()


def state(container):
    return json.loads(output("inspect", "--type=container", "--format={{json .State}}", container))


def last_lines(container, reason):
    """Failure reason followed by the container's last log lines."""
    logs = docker("logs", "--tail", "3", container)
    return f"{reason}: " + " | ".join((logs.stdout + logs.stderr).splitlines())[-300:]


def verify(image):
    require(ID.fullmatch(image), "expected an immutable local image ID")
    entry, volumes = output(
        "image", "inspect", "--format={{json .Config.Entrypoint}}\n{{json .Config.Volumes}}", image,
    ).splitlines()
    require(json.loads(entry) == ["./docker-entrypoint.sh"], "unexpected image entrypoint")
    require(json.loads(volumes) in (None, {}), "image declares volumes")
    created = []

    def create(mode):
        container = output(
            "create", "--pull=never", "--network=none", "--read-only", "--cap-drop=ALL",
            "--security-opt=no-new-privileges", "--no-healthcheck",
            "-e", f"API_STARTUP_MODE={mode}", "-e", "API_PORT=3001",
            "-e", "NODE_ENV=production", "-e", "API_SECRET=synthetic-image-probe-not-a-production-secret",
            "-e", "DATABASE_URL=", "-e", "REDIS_URL=redis://127.0.0.1:1",
            "-e", "SYNC_SCHEDULER_ENABLED=true", "-e", "RSS_LIFECYCLE_DRY_RUN_ENABLED=true",
            image,
        )
        require(CONTAINER_ID.fullmatch(container), "unexpected container ID")
        created.append(container)
        return container

    try:
        invalid = create("health-only ")
        docker("start", "--attach", invalid)
        stopped = state(invalid)
        require(stopped["Status"] == "exited" and stopped["ExitCode"] == 1,
                "invalid startup mode did not exit with status 1")
        logs = docker("logs", invalid)
        require(logs.returncode == 0 and (logs.stdout + logs.stderr).strip() == DIAGNOSTIC,
                "invalid startup performed work or did not emit the expected diagnostic")

        cold = create("health-only")
        output("start", cold)
        deadline = time.monotonic() + 15
        while True:
            require(state(cold)["Running"], "health-only container stopped")
            ready = docker("exec", cold, "curl", "--fail", "--silent", "--max-time", "1",
                           "http://127.0.0.1:3001/health")
            if ready.returncode == 0:
                break
            require(time.monotonic() < deadline, "health-only readiness timed out")
            time.sleep(0.25)
        output("exec", cold, "bun", "--no-env-file", "-e", PROBE)

        paths = [f"/app/{path}" for path in SOURCES]
        checksums = output("exec", cold, "sha256sum", *paths).splitlines()
        expected = [f"{hashlib.sha256((ROOT / path).read_bytes()).hexdigest()}  /app/{path}"
                    for path in SOURCES]
        require(checksums == expected, "image history sources differ from the checkout")
        return expected
    finally:
        # Only containers created by the probe. Attempt all removals before reporting failure.
        failures = []
        for container in reversed(created):
            try:
                if docker("rm", "--force", container).returncode != 0:
                    failures.append(container)
            except (OSError, subprocess.SubprocessError):
                failures.append(container)
        require(not failures, "failed to remove probe containers")


def verify_target(image, target):
    return verify(image) if target == "api" else verify_web(image)


def verify_web(image):
    require(ID.fullmatch(image), "expected an immutable local image ID")
    policy = {name.lower(): value for name, value in
              WEB_POLICY.findall((ROOT / "apps/web/nginx.conf").read_text())}
    entry, command, ports, volumes = output(
        "image", "inspect",
        "--format={{json .Config.Entrypoint}}\n{{json .Config.Cmd}}\n{{json .Config.ExposedPorts}}\n"
        "{{json .Config.Volumes}}",
        image,
    ).splitlines()
    require(json.loads(entry) == ["/docker-entrypoint.sh"]
            and json.loads(command) == ["nginx", "-g", "daemon off;"], "unexpected image command")
    require(json.loads(ports) == {"80/tcp": {}}, "unexpected exposed ports")
    require(json.loads(volumes) in (None, {}), "image declares volumes")
    # nginx resolves the upstream host while starting, so the probe names the loopback as the API.
    # Production runs this image with the default root filesystem and capabilities (it binds a
    # privileged port and switches users); the API probe's hardening is not used here.
    web = output("create", "--pull=never", "--network=none", "--no-healthcheck",
                 "--add-host", "api:127.0.0.1", image)
    require(CONTAINER_ID.fullmatch(web), "unexpected container ID")
    try:
        output("start", web)
        deadline = time.monotonic() + 15
        while True:
            status = state(web)
            if not status["Running"]:
                raise ValueError(last_lines(web, f"nginx container stopped: exit {status.get('ExitCode')}"))
            if docker("exec", web, "wget", "-q", "-O", "/dev/null", "http://127.0.0.1/").returncode == 0:
                break
            if time.monotonic() >= deadline:
                raise ValueError(last_lines(web, "nginx readiness timed out"))
            time.sleep(0.25)
        listing = docker("exec", web, "sh", "-c", WEB_CHECK, timeout=60)
        require(listing.returncode == 0, "Docker command failed")
        report = web_report(listing.stdout.strip())
        expected = (f"{hashlib.sha256((ROOT / 'apps/web/nginx.conf').read_bytes()).hexdigest()}"
                    "  /etc/nginx/conf.d/default.conf")
        require(report.pop("conf", []) == [expected], "image nginx configuration differs from the checkout")
        # Every file under the web root is requested through nginx, as its unprivileged worker serves it.
        files = {path: (web_status(block), block[-1]) for path, block in report.items()
                 if block and WEB_ASSET_LINE.fullmatch(block[-1])}
        require(all(line.endswith(f"  ./{path}") for path, (_, line) in files.items()),
                "unexpected static asset listing")
        routes = {path: web_status(block) for path, block in report.items() if path not in files}
        require(routes == WEB_ROUTES, f"web routes differ: {routes}")
        missing = sorted(set(WEB_REQUIRED) - files.keys())
        require(not missing, f"shipped files are missing: {missing}")
        wrong = {path: status for path, (status, _) in files.items()
                 if status != (404 if path.endswith(".map") else 200)}
        require(not wrong, "static files are not served as expected: "
                + str({path: wrong[path] for path in list(wrong)[:6]}))
        headers = {line.strip().partition(":")[0].lower(): line.strip().partition(":")[2].strip()
                   for line in report["/"] if line.startswith("  ") and ":" in line}
        require(policy and all(headers.get(name) == value for name, value in policy.items()),
                "security headers differ: " + str({name: headers.get(name) for name in policy}))
        listing = "\n".join(line for _, (_, line) in sorted(files.items()))
        return [expected, f"{hashlib.sha256(listing.encode()).hexdigest()}  /usr/share/nginx/html"]
    finally:
        # Only the container created by this probe.
        require(docker("rm", "--force", web).returncode == 0, "failed to remove probe container")


def web_report(text):
    """Split the probe output into the blocks introduced by an '@@ label' line."""
    blocks, label = {}, None
    for line in text.splitlines():
        if line.startswith("@@ "):
            label = line[3:]
            require(label not in blocks, f"duplicated probe block: {label}")
            blocks[label] = []
        elif label is not None:
            blocks[label].append(line)
    return blocks


def web_status(block):
    """Final HTTP status of one `wget -S` reply. The exit code is not evidence."""
    codes = [match[1] for line in block if (match := WEB_STATUS.search(line))]
    require(codes, f"no HTTP status line: {block[:2]}")
    return int(codes[-1])


def private_directory(path):
    info = path.lstat()
    require(path.resolve() == path.absolute() and path.is_dir()
            and info.st_uid == os.getuid() and info.st_mode & 0o777 == 0o700,
            "archive directory must be canonical, owned and mode 0700")


def archive_digest(file):
    digest = hashlib.sha256()
    for chunk in iter(lambda: file.read(1024 * 1024), b""):
        digest.update(chunk)
    return digest.hexdigest()


def save_verified(image, directory, target="api"):
    private_directory(directory.parent)
    hashes = verify_target(image, target)
    directory.mkdir(mode=0o700)  # Exclusive; a failed save never replaces a candidate.
    archive = directory / "image.tar"
    with os.fdopen(os.open(archive, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as file:
        result = docker("image", "save", image, stdout=file, stderr=subprocess.PIPE, timeout=900)
        require(result.returncode == 0 and file.tell() > 0, "Docker image save failed")
        os.fsync(file.fileno())
    with archive.open("rb") as file:
        digest = archive_digest(file)
    manifest = {"imageId": image, "archiveSha256": digest, "sourceChecksums": hashes}
    # A bundle is usable only after the manifest has been published.
    temporary = directory / ".manifest.pending"
    with os.fdopen(os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as file:
        json.dump(manifest, file, indent=2)
        file.write("\n")
        file.flush()
        os.fsync(file.fileno())
    temporary.rename(directory / "manifest.json")
    for path in (directory, directory.parent):
        fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
    return manifest


def load_verified(directory):
    private_directory(directory)
    manifest = json.loads((directory / "manifest.json").read_text())
    image = manifest["imageId"]
    require(ID.fullmatch(image), "invalid manifest image ID")
    require(not output("image", "ls", "--all", "--quiet", "--no-trunc"),
            "restore requires an empty isolated Docker image store")
    with (directory / "image.tar").open("rb") as file:
        digest = archive_digest(file)
        require(digest == manifest["archiveSha256"], "archive checksum mismatch")
        file.seek(0)
        result = docker("image", "load", stdin=file, stdout=subprocess.PIPE,
                        stderr=subprocess.PIPE, timeout=900)
        require(result.returncode == 0, "Docker image load failed")
    require(output("image", "inspect", "--format={{.Id}}", image) == image,
            "loaded image ID does not match the verified image")
    return manifest


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("image", nargs="?", help="immutable local image ID")
    parser.add_argument("--target", choices=("api", "web"), default="api", help="image contract to verify")
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--archive-dir", type=Path, help="new directory under an approved private 0700 parent")
    modes.add_argument("--load-archive", type=Path, help="verify and load the bundle on a clean isolated daemon")
    args = parser.parse_args()
    if bool(args.image) == bool(args.load_archive):
        parser.error("provide the image ID or --load-archive, not both")
    label = {"api": "API", "web": "Web"}[args.target]
    try:
        if args.load_archive:
            manifest = load_verified(args.load_archive)
        elif args.archive_dir:
            manifest = save_verified(args.image, args.archive_dir, args.target)
        else:
            manifest = {"imageId": args.image, "sourceChecksums": verify_target(args.image, args.target)}
    except subprocess.SubprocessError:
        print(f"FAIL: {label} image contract: Docker command did not complete", file=sys.stderr)
        sys.exit(1)
    except (OSError, ValueError, KeyError, TypeError) as error:
        print(f"FAIL: {label} image contract: {error}", file=sys.stderr)
        sys.exit(1)
    print(f"PASS: {label} image contract: {manifest['imageId']}")
    if "archiveSha256" in manifest:
        print(f"Archive SHA-256: {manifest['archiveSha256']}")
    print("\n".join(manifest["sourceChecksums"]))
