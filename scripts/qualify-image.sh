#!/usr/bin/env bash
set -euo pipefail
root=$(cd -- "$(dirname -- "$0")/.." && pwd)
[[ $# == 3 ]] || { echo "Usage: $0 EXPECTED_RELEASE FULL_COMMIT LOCAL_EDGE_RECEIPT.json" >&2; exit 2; }
release=$1 source_commit=$2 receipt=$(realpath -e -- "$3")
cd "$root"
require_source() {
    [[ $(git rev-parse HEAD) == "$source_commit" && -z $(git status --porcelain) ]] || {
        echo 'Qualification requires a clean checkout at the independently requested full commit.' >&2
        return 1
    }
}
require_source
ids=$(node scripts/release.mjs receipt-ids "$release" "$source_commit" "$receipt")
read -r gateway server platform <<<"$ids"
source scripts/local-docker.sh
local_docker_only
for image in "$gateway" "$server"; do
    [[ $(docker image inspect --format '{{.Id}} {{.Os}}/{{.Architecture}}' "$image") == "$image $platform" ]] || {
        echo 'A gated local image is missing or has the wrong identity/platform; no substitute will be pulled.' >&2
        exit 1
    }
done
npm --offline --prefix tests/browser ls --include=dev --depth=0 playwright-core >/dev/null || {
    echo 'Install the pinned runner with npm --prefix tests/browser ci, then install its browser engines.' >&2
    exit 1
}

umask 077
work=$(mktemp -d)
container=
cleanup() {
    local status=$?
    if [[ $container ]]; then docker rm "$container" >/dev/null || status=1; fi
    find "$work" -depth -mindepth 1 -delete
    rmdir -- "$work"
    exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
mkdir "$work/spa" "$work/source"
container=$(docker create --pull=never --network none --entrypoint /bin/true "$gateway")
docker cp "$container:/usr/share/nginx/html/." "$work/spa/"
# Run the fixture from the same commit, with no client/dist present to fall back to.
git archive "$source_commit" global.json tests/browser server/Sendie.Server | tar -x -C "$work/source"
ln -s "$root/tests/browser/node_modules" "$work/source/tests/browser/node_modules"
for host in chrome firefox; do
    for guest in chrome firefox; do
        FULL_APP_DIST="$work/spa" node "$work/source/tests/browser/run.mjs" "$host" "$guest" >&2
    done
done
require_source
printf '{"release":"%s","source":"%s","gateway":"%s","server":"%s","platform":"%s","frontend":"gated-image","backend":"loopback-fixture","passed":["chrome-chrome","chrome-firefox","firefox-chrome","firefox-firefox"]}\n' \
    "$release" "$source_commit" "$gateway" "$server" "$platform"
