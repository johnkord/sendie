#!/usr/bin/env bash
# Verify BuildKit's *actual* context transfer with isolated sentinels, not git ignore rules.
set -euo pipefail
root=$(cd -- "$(dirname -- "$0")/.." && pwd)
source "$root/scripts/local-docker.sh"
local_docker_only
[[ $# == 1 && ! -e $1 ]] || { echo "Usage: $0 NEW_SCRATCH_DIRECTORY" >&2; exit 2; }
mkdir -m 700 -- "$1"
work=$(cd "$1" && pwd)
trap 'find "$work" -depth -mindepth 1 -delete; rmdir -- "$work"' EXIT
node_image=$(awk '$1=="FROM" {print $2; exit}' "$root/client/Dockerfile")
for dir in client server/Sendie.Server; do
    context="$work/${dir##*/}"
    mkdir "$context"
    cp "$root/$dir/.dockerignore" "$context/"
    for bad in .env .env.production .git/config operator.key local.pfx data/keys/key.xml \
        src/hidden.key src/deep/.env dist/bundle.js node_modules/pkg/index.ts \
        public/unexpected.js public/pq-v2/local.key obj/Generated.cs bin/app.dll data/Secret.cs \
        src/node_modules/pkg/index.ts src/.private/hidden.ts Services/Nested/obj/Leak.cs; do
        mkdir -p "$context/$(dirname "$bad")"
        printf 'synthetic, do not send\n' >"$context/$bad"
    done
    if [[ $dir == client ]]; then
        mkdir -p "$context/src/deep"
        touch "$context/src/deep/example.ts" "$context/public/robots.txt"
        expected='public/robots.txt src/deep/example.ts'
    else
        mkdir -p "$context/Services/Nested"
        touch "$context/Program.cs" "$context/Services/Nested/Service.cs"
        expected='Program.cs Services/Nested/Service.cs'
    fi
    if ! docker build --builder default --no-cache --output type=cacheonly --network none --progress plain \
        --build-arg "BASE=$node_image" --build-arg "EXPECTED=$expected" -f - "$context" >"$work/log" 2>&1 <<'DOCKER'
ARG BASE=scratch
FROM ${BASE}
ARG EXPECTED
COPY . /ctx
RUN cd /ctx && actual="$(find . -type f | sed 's!^\./!!' | sort | xargs)" && \
    { test "$actual" = "$EXPECTED" || { echo "Unexpected synthetic context: $actual"; exit 1; }; }
DOCKER
    then cat "$work/log" >&2; exit 1; fi
done
echo 'Both Docker contexts admitted only the expected source assets.'
