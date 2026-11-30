#!/usr/bin/env bash
set -Eeuo pipefail

project="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
server_user="${SERVER_USER:-deploy}"
server_host="${SERVER_HOST:-89.117.48.70}"
remote="${REMOTE_DIR:-/var/www/market-graph}"

[[ "$server_user" =~ ^[a-z_][a-z0-9_-]*$ ]] || exit 2
[[ "$server_host" =~ ^[a-zA-Z0-9][a-zA-Z0-9.-]*$ ]] || exit 2
[[ "$remote" =~ ^/[a-zA-Z0-9_/-]+$ && "$remote" != / ]] || exit 2
target="$server_user@$server_host"

if [[ "${1:-}" == --rollback && "$#" == 2 && "$2" =~ ^[0-9]{8}T[0-9]{6}Z-[0-9]+$ ]]; then
    ssh "$target" bash -s -- "$remote" "$2" rollback < "$project/scripts/activate-release.sh"
    exit 0
fi
if [[ "$#" != 0 && ( "$#" != 1 || ( "$1" != --check && "$1" != --prepare ) ) ]]; then
    echo 'Uso: ./scripts/deploy.sh [--check | --prepare | --rollback ID]' >&2
    exit 2
fi

release_id="$(date -u +%Y%m%dT%H%M%SZ)-$$${RANDOM}"
archive="$(mktemp "${TMPDIR:-/tmp}/zsolver-market-graph.XXXXXX")"
trap 'rm -f "$archive"' EXIT
git -C "$project" archive --format=tar.gz --output="$archive" HEAD
if [[ "${1:-}" == --check ]]; then
    tar -tzf "$archive"
    exit 0
fi

mode=deploy
if [[ "${1:-}" == --prepare ]]; then mode=prepare; fi
echo "Market Graph: $mode su $target, release $release_id"
ssh "$target" "test -f '$remote/production.env' && mkdir -p '$remote/releases' && mkdir '$remote/releases/$release_id'"
scp "$archive" "${target}:$remote/releases/$release_id/app.tar.gz"
ssh "$target" bash -s -- "$remote" "$release_id" "$mode" < "$project/scripts/activate-release.sh"
