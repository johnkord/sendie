#!/usr/bin/env bash
# No default deployment target, implicit project .env, registry push, or cluster commands.
set -euo pipefail
root=$(cd -- "$(dirname -- "$0")/.." && pwd)
cd "$root"
usage() {
    echo "Usage: $0 verify RELEASE_ID [NEW_MANIFEST.json] | dev-up | dev-down | stage-local RELEASE_ID MANIFEST SIG TRUST.pem | stage-down" >&2
    exit 2
}
op=${1:-}
case $op in
    verify) [[ $# -ge 2 && $# -le 3 && $2 =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$ ]] || usage ;;
    stage-local) [[ $# == 5 ]] || usage ;;
    dev-up|dev-down|stage-down) [[ $# == 1 ]] || usage ;;
    *) usage ;;
esac
source "$root/scripts/local-docker.sh"
local_docker_only
umask 077
mkdir -p deploy/local/build
run_id=$(cat /proc/sys/kernel/random/uuid)
work="$root/deploy/local/build/$run_id"
mkdir -m 700 "$work"
project=sendie-v2-dev
case $op in verify) project="sendie-check-$run_id";; stage-*) project=sendie-v2-stage;; esac
compose() {
    docker compose --env-file /dev/null --project-directory "$root/deploy/local" \
        --project-name "$project" -f "$root/deploy/local/compose.yaml" "$@"
}
started=false
cleanup() {
    local ec=$?
    if [[ $started == true && $op == verify ]]; then
        compose down --timeout 5 --volumes || ec=1  # unique, disposable test volume only
    elif [[ $started == true && $ec != 0 ]]; then
        compose down --timeout 5 || ec=1           # preserve self-host durable state
    fi
    find "$work" -depth -mindepth 1 -delete
    rmdir -- "$work"
    exit "$ec"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
node_image=$(awk '$1=="FROM" {print $2; exit}' client/Dockerfile)
release_node() {
    docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges \
        --user "$(id -u):$(id -g)" -v "$root/scripts:/tool/scripts:ro" \
        -v "$root/deploy/local/compose.yaml:/tool/deploy/local/compose.yaml:ro" \
        "$@"  # callers supply explicit remaining mounts, image, and node arguments
}
build_image() {
    local name=$1 path=$2
    if ! docker build --builder default --progress plain --iidfile "$work/$name.id" "$path" >"$work/$name.build" 2>&1; then
        tail -n60 "$work/$name.build" >&2
        return 1
    fi
}
export SENDIE_HOST=${SENDIE_HOST:-localhost} SENDIE_PORT=${SENDIE_PORT:-8443}
export SENDIE_OFFLINE=${SENDIE_OFFLINE:-true}
build_source=$root
if [[ $op == *-down ]]; then
    touch "$work/unused.env"
    export SENDIE_GATEWAY_IMAGE=unused SENDIE_SERVER_IMAGE=unused SENDIE_SERVER_ENV="$work/unused.env"
    export SENDIE_TLS_DIR="$work" SENDIE_UID=65532 SENDIE_GID=65532
    compose down --timeout 10
    exit
fi
if [[ -n $(docker ps -aq --filter "label=com.docker.compose.project=$project") ]]; then
    echo "Project $project already exists; stop that local stack explicitly before replacing it." >&2
    exit 1
fi
if [[ $op == verify ]]; then
    cmp LICENSE client/public/LICENSE.txt
    cmp LICENSE server/Sendie.Server/LICENSE.txt
    output=${3:-}
    [[ ! $output || ( ! -e $output && ! -L $output ) ]] || { echo "Refusing to overwrite $output" >&2; exit 1; }
    export SENDIE_HOST=localhost SENDIE_PORT=${SENDIE_TEST_PORT:-18443} SENDIE_OFFLINE=true
    export SENDIE_TLS_DIR="$work/tls" SENDIE_SERVER_ENV="$work/server.env"
    "$root/scripts/local-certs.sh" "$SENDIE_TLS_DIR"
    if [[ $(id -u) == 0 ]]; then chown 65532:65532 "$SENDIE_TLS_DIR/key.pem"; fi
    printf '%s\n' 'Discord__ClientId=offline-check' 'Discord__ClientSecret=not-a-discord-credential' \
        'Ice__Disabled=true' >"$SENDIE_SERVER_ENV"
    source_commit=$(git rev-parse HEAD)
    source_state=clean
    [[ -z $(git status --porcelain) ]] || source_state=dirty
    if [[ $source_state == clean ]]; then
        build_source="$work/source"
        mkdir "$build_source"
        # The parent work directory stays private. Preserve normal source readability
        # inside Docker images, which run under a different, non-root UID.
        git archive "$source_commit" client server/Sendie.Server deploy/check | (umask 022; tar -xf - -C "$build_source")
    fi
    "$root/scripts/context-test.sh" "$work/contexts"
    mkdir "$work/sign-test"
    release_node -v "$work/sign-test:/test:rw" -e SENDIE_SIGN_TEST_DIR=/test \
        "$node_image" node --test /tool/scripts/release.test.mjs
else
    : "${SENDIE_TLS_DIR:?Set the explicit TLS directory}" "${SENDIE_SERVER_ENV:?Set an explicit server environment file}"
    SENDIE_TLS_DIR=$(realpath -e "$SENDIE_TLS_DIR")
    SENDIE_SERVER_ENV=$(realpath -e "$SENDIE_SERVER_ENV")
fi
[[ $SENDIE_HOST =~ ^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$ && $SENDIE_PORT =~ ^[1-9][0-9]{0,4}$ \
   && $SENDIE_PORT -le 65535 && $SENDIE_PORT != 8080 && $SENDIE_OFFLINE =~ ^(true|false)$ ]] || usage
for f in "$SENDIE_SERVER_ENV" "$SENDIE_TLS_DIR"/{key,chain,ca}.pem; do
    [[ -f $f ]] || { echo "Missing local configuration: $f" >&2; exit 1; }
done
[[ $((8#$(stat -c %a "$SENDIE_SERVER_ENV") & 077)) == 0 ]] || { echo 'Server configuration must be owner-only.' >&2; exit 1; }
# The env file configures the application, not Kestrel bindings, forwarded
# header trust, debug middleware, admission bypasses, or alternate hosts.
while IFS= read -r entry || [[ -n $entry ]]; do
    [[ ! $entry || $entry == \#* || $entry =~ ^(Discord__(ClientId|ClientSecret)|AccessControl__(Admins|InitialAllowList)__[0-9]+|Ice__Disabled|Ice__StunUrls__[0-9]+)= ]] || {
        echo 'Unsupported server environment key; see deploy/README.md.' >&2; exit 1;
    }
done <"$SENDIE_SERVER_ENV"
export SENDIE_UID SENDIE_GID
SENDIE_UID=$(stat -c %u "$SENDIE_TLS_DIR/key.pem")
SENDIE_GID=$(stat -c %g "$SENDIE_TLS_DIR/key.pem")
[[ $SENDIE_UID != 0 && $((8#$(stat -c %a "$SENDIE_TLS_DIR/key.pem") & 077)) == 0 ]] || {
    echo 'The TLS key must be owned by a non-root UID and owner-readable only.' >&2; exit 1;
}
export SENDIE_GATEWAY_IMAGE SENDIE_SERVER_IMAGE
if [[ $op == stage-local ]]; then
    verified=$(release_node \
        -v "$(realpath -e "$3"):/input/manifest:ro" -v "$(realpath -e "$4"):/input/signature:ro" \
        -v "$(realpath -e "$5"):/trust/operator.pem:ro" "$node_image" node /tool/scripts/release.mjs \
        verify-ids "$2" /input/manifest /input/signature /trust/operator.pem)
    read -r SENDIE_GATEWAY_IMAGE SENDIE_SERVER_IMAGE platform <<<"$verified"
else
    build_image gateway "$build_source/client"
    build_image server "$build_source/server/Sendie.Server"
    SENDIE_GATEWAY_IMAGE=$(<"$work/gateway.id")
    SENDIE_SERVER_IMAGE=$(<"$work/server.id")
    platform=$(docker version --format '{{.Server.Os}}/{{.Server.Arch}}')
fi
for image in "$SENDIE_GATEWAY_IMAGE" "$SENDIE_SERVER_IMAGE"; do
    [[ $image =~ ^sha256:[a-f0-9]{64}$ && $(docker image inspect --format '{{.Id}} {{.Os}}/{{.Architecture}}' "$image") == "$image $platform" ]] || {
        echo 'Missing or mismatched immutable local image; refusing to pull a substitute.' >&2; exit 1;
    }
done
started=true
if [[ $SENDIE_OFFLINE == true ]]; then
    # Docker internal bridges suppress even loopback port publication on some
    # engines. Remove WAN routes from *this disposable namespace* before the
    # app starts; never change the host/daemon's routes, capabilities or firewall.
    compose up --detach --no-build --no-deps gateway
    ns=$(compose ps -q gateway)
    if [[ ! $ns ]]; then
        echo 'Gateway exited before namespace isolation; refusing to start the backend.' >&2
        compose logs --tail 20 gateway >&2
        exit 1
    fi
    docker run --rm --user 0:0 --read-only --cap-drop ALL --cap-add NET_ADMIN \
        --security-opt no-new-privileges --network "container:$ns" --entrypoint /bin/sh \
        "$SENDIE_GATEWAY_IMAGE" -ec 'ip -4 route del default; test -z "$(ip -4 route show default)"; test -z "$(ip -6 route show default)"'
fi
compose up --detach --no-build --wait --wait-timeout 90
gateway=$(compose ps -q gateway)
server=$(compose ps -q server)
[[ ${ns:-$gateway} == "$gateway" && $(docker inspect --format '{{.Image}}' "$gateway") == "$SENDIE_GATEWAY_IMAGE" \
   && $(docker inspect --format '{{.Image}}' "$server") == "$SENDIE_SERVER_IMAGE" \
   && $(docker inspect --format '{{len .HostConfig.PortBindings}}' "$server") == 0 \
   && $(docker inspect --format '{{len .HostConfig.PortBindings}}' "$gateway") == 1 \
   && $(docker port "$gateway") == "$SENDIE_PORT/tcp -> 127.0.0.1:$SENDIE_PORT" ]] || {
    echo 'Runtime image or published origin differs from the requested contract.' >&2; exit 1;
}
docker exec -i "$server" /bin/sh <scripts/verify-server.sh
docker exec "$server" cat /app/LICENSE.txt | cmp - LICENSE
docker exec "$server" cat /app/licenses/AspNet.Security.OAuth.Discord.txt | cmp - server/Sendie.Server/licenses/AspNet.Security.OAuth.Discord.txt
docker run --rm --network host --read-only --cap-drop ALL --security-opt no-new-privileges \
    --user "$(id -u):$(id -g)" -e SENDIE_PORT -e SENDIE_HOST -v "$SENDIE_TLS_DIR/ca.pem:/trust/ca.pem:ro" \
    -v "$root/deploy/check/target.mjs:/check/target.mjs:ro" \
    -v "$root/deploy/check/probe.mjs:/check/probe.mjs:ro" "$node_image" node /check/probe.mjs --published-only
if [[ $op != verify ]]; then
    echo "Local $project is healthy at https://$SENDIE_HOST:$SENDIE_PORT (loopback only)."
    exit
fi
build_image check "$build_source/deploy/check"
check=$(<"$work/check.id")
runner=(docker run --rm --read-only --cap-drop ALL --security-opt no-new-privileges
    --shm-size 512m --tmpfs /run/check:rw,nosuid,nodev,mode=1777,size=256m
    -e TMPDIR=/run/check -e HOME=/run/check -e SENDIE_PORT
    -v "$SENDIE_TLS_DIR/ca.pem:/trust/ca.pem:ro" -v "$SENDIE_TLS_DIR/chain.pem:/trust/chain.pem:ro")
"${runner[@]}" --network "container:$gateway" "$check" node /check/probe.mjs
"${runner[@]}" --network "container:$gateway" "$check" node /check/browser.mjs
[[ -z $(git status --porcelain) && $(git rev-parse HEAD) == "$source_commit" ]] || source_state=dirty
release_node "$node_image" node /tool/scripts/release.mjs candidate "$2" "$source_commit" \
    "$source_state" "$platform" "$SENDIE_GATEWAY_IMAGE" "$SENDIE_SERVER_IMAGE" >"$work/passed.json"
if [[ $output ]]; then (set -o noclobber; cat "$work/passed.json" >"$output"); fi
cat "$work/passed.json"
echo 'Local edge gate passed. Nothing was signed, pushed, or opened publicly.'
