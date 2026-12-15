#!/bin/sh
set -eu

if [ "$#" -lt 1 ] || [ "$#" -gt 2 ] || [ -z "${1%/}" ]; then
    printf 'FAIL: nonempty APK mirror and optional runtime branch required\n' >&2
    exit 64
fi
mirror=${1%/}
branch=${2:-}

if [ -n "$branch" ]; then
    # grep validates individual lines, so reject whitespace before matching the URL.
    case "$mirror" in
        *[!A-Za-z0-9._~:/-]*)
            printf 'FAIL: v3.22 requires a single HTTPS APK mirror base URL\n' >&2
            exit 64
            ;;
    esac
    if [ "$branch" != v3.22 ] || ! printf '%s\n' "$mirror" | LC_ALL=C grep -Exq 'https://[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?(:[0-9]{1,5})?(/[A-Za-z0-9_~-][A-Za-z0-9_.~-]*)*'; then
        printf 'FAIL: v3.22 requires a single HTTPS APK mirror base URL\n' >&2
        exit 64
    fi
    release=$(cat /etc/alpine-release)
    case "$release" in
        3.22.*) patch=${release#3.22.} ;;
        *) patch= ;;
    esac
    case "$patch" in
        ''|*[!0-9]*)
            printf 'FAIL: API runtime requires an Alpine 3.22 base image\n' >&2
            exit 64
            ;;
    esac
fi

run_stage() {
    stage=$1
    limit=$2
    shift 2
    started=$(date +%s)
    printf 'APK_STAGE_START %s limit_seconds=%s started_epoch=%s\n' "$stage" "$limit" "$started"
    # BusyBox timeout forwards the command/signal status; do not assume GNU's exit 124.
    if busybox timeout -s TERM -k 10 "$limit" "$@"; then
        status=0
    else
        status=$?
    fi
    elapsed=$(( $(date +%s) - started ))
    printf 'APK_STAGE_END %s exit=%s elapsed_seconds=%s limit_seconds=%s\n' \
        "$stage" "$status" "$elapsed" "$limit"
    return "$status"
}

if [ -n "$branch" ]; then
    repositories=$(mktemp "${TMPDIR:-/tmp}/td021-apk-repositories.XXXXXX")
    trap 'rm -f "$repositories"' EXIT
    printf '%s\n' "$mirror/$branch/main" > "$repositories"
    run_stage runtime-packages 180 apk --repositories-file "$repositories" --no-cache add curl postgresql17-client
else
    run_stage curl 180 apk add --no-cache curl
    run_stage postgres-client 300 apk add --no-cache \
        --repository "$mirror/v3.21/main" \
        --repository "$mirror/v3.21/community" \
        postgresql17-client
fi
run_stage postgres-tools 15 sh -ec 'pg_dump --version; pg_restore --version; psql --version'
