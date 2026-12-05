#!/usr/bin/env bash
# Dedicated Ubuntu VM. Install this reviewed tool and its siblings independently.
set +x
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C
umask 077
readonly node_image=node:24.22.3-alpine3.24@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5
usage() {
    cat <<'USAGE'
promote.sh verify    PROFILE RELEASE COMMIT BUNDLE TRUST.pem
promote.sh up-cached PROFILE RELEASE COMMIT BUNDLE TRUST.pem TLS_DIR SERVER_ENV
promote.sh up        PROFILE RELEASE COMMIT BUNDLE TRUST.pem TLS_DIR SERVER_ENV DOCKER_CONFIG_DIR
promote.sh replace-cached PROFILE NEW_RELEASE NEW_COMMIT NEW_BUNDLE TRUST.pem TLS_DIR SERVER_ENV OLD_RELEASE OLD_COMMIT OLD_BUNDLE
promote.sh replace        PROFILE NEW_RELEASE NEW_COMMIT NEW_BUNDLE TRUST.pem TLS_DIR SERVER_ENV OLD_RELEASE OLD_COMMIT OLD_BUNDLE DOCKER_CONFIG_DIR
Run as root on the explicitly selected Linux/amd64 host. Install release.mjs and
compose.yaml beside this script. Use canonical absolute paths; provision the profile
and ML-DSA-65 SPKI independently, never from the bundle. Authorize the release ID
and full commit out of band. No signing key, checkout or host Node on the VM.
Preload the pinned verifier below (no pull); verify never contacts a registry.
up-cached requires the admitted repository digests locally; up pulls only those
digests with an explicitly supplied root-only, pull-only Docker config.
up/up-cached refuse occupied resources. Only explicit replace/replace-cached may
recreate the verified old gateway and server, on the same profile and external
volume. No volume removal, automatic upgrades or rollback. See README.md.
USAGE
    printf 'Pinned offline verifier: %s\n' "$node_image"
}
refuse() { printf 'VM promotion refused: %s\n' "$1" >&2; exit 1; }

load_admissions() {
    local verified current extra prefix digest_re='sha256:[a-f0-9]{64}'
    verified=$(admit "$release" "$source_id" "$bundle") || refuse 'new release failed independently pinned host admission'
    read -r target hostname project volume bind gateway_repo server_repo gateway_ref gateway_config server_ref server_config extra <<<"$verified"
    [[ $verified != *$'\n'* && -z $extra && -n $gateway_repo && -n $server_repo &&
        $gateway_ref == "$gateway_repo@"* && ${gateway_ref#*@} =~ ^$digest_re$ &&
        $server_ref == "$server_repo@"* && ${server_ref#*@} =~ ^$digest_re$ &&
        $gateway_config =~ ^$digest_re$ && $server_config =~ ^$digest_re$ ]] || refuse 'invalid verifier output'
    if [[ $replacing == true ]]; then
        current=$(admit "$old_release" "$old_source" "$old_bundle") || refuse 'current signed release failed independent admission'
        prefix="$target $hostname $project $volume $bind $gateway_repo $server_repo "
        [[ $current != *$'\n'* && $current == "$prefix"* ]] || refuse 'different current host policy'
        read -r old_gateway_ref old_gateway_config old_server_ref old_server_config extra <<<"${current#"$prefix"}"
        [[ -z $extra && $old_gateway_ref == "$gateway_repo@"* && ${old_gateway_ref#*@} =~ ^$digest_re$ &&
            $old_server_ref == "$server_repo@"* && ${old_server_ref#*@} =~ ^$digest_re$ &&
            $old_gateway_config =~ ^$digest_re$ && $old_server_config =~ ^$digest_re$ ]] || refuse 'invalid current image admission'
    fi
}

check_container() {
    local cid=$1 ref=$2 config=$3 observed
    observed=$("${dock[@]}" container inspect --format '{{.Config.Image}} {{.Image}}' "$cid") ||
        refuse 'cannot inspect container image'
    [[ $observed == "$ref $config" || $observed == "$ref ${ref#*@}" ]] || refuse 'running image differs from admission'
}

check_incumbent() {
    local id=$1 role=$2 ref=$3 config=$4 labels mounts expected env_key observed
    labels=$("${dock[@]}" container inspect --format '{{.Name}} {{.State.Running}} {{index .Config.Labels "com.docker.compose.project"}} {{index .Config.Labels "com.docker.compose.service"}} {{index .Config.Labels "com.docker.compose.project.working_dir"}} {{index .Config.Labels "com.docker.compose.project.config_files"}}' "$id") ||
        refuse 'cannot establish current Compose ownership'
    [[ $labels == "/$project-$role-1 true $project $role $here $here/compose.yaml" ]] ||
        refuse 'not the running service from this project and installed recipe'
    check_container "$id" "$ref" "$config"
    mounts=$("${dock[@]}" container inspect --format '{{range .Mounts}}{{if eq .Type "bind"}}{{println "bind" .Source .Destination .RW}}{{else if eq .Type "volume"}}{{println "volume" .Name .Destination .RW}}{{else if ne .Type "tmpfs"}}{{println "unexpected"}}{{end}}{{end}}' "$id" | sed '/^$/d' | sort) ||
        refuse 'cannot inspect persistent mounts'
    if [[ $role == server ]]; then
        expected="volume $volume /app/data true"
        env_key=AllowedHosts
    else
        expected=$(printf 'bind %s/%s.pem /run/sendie-tls/%s.pem false\n' "$tls" ca ca "$tls" chain chain "$tls" key key)
        env_key=SENDIE_HOST
    fi
    [[ $mounts == "$expected" ]] || refuse 'persistent mounts differ from the explicitly selected storage or TLS'
    # Select only the public hostname, never print or collect the server's secrets.
    observed=$("${dock[@]}" container inspect --format "{{range .Config.Env}}{{if eq (index (split . \"=\") 0) \"$env_key\"}}{{println .}}{{end}}{{end}}" "$id") ||
        refuse 'cannot inspect service hostname'
    [[ $observed == "$env_key=$hostname" ]] || refuse 'service hostname differs from the approved profile'
}

check_namespace_users() {
    # A container using container:<id-or-name> has no separate bridge endpoint.
    local gateway=$1 server=$2 listing modes id mode other
    local -a ids
    listing=$("${dock[@]}" ps -aq --no-trunc) || refuse 'cannot enumerate namespace users'
    mapfile -t ids <<<"$listing"
    for id in "${ids[@]}"; do [[ $id =~ ^[0-9a-f]{64}$ ]] || refuse 'invalid container inventory'; done
    modes=$("${dock[@]}" container inspect --format '{{.Id}} {{.HostConfig.NetworkMode}}' "${ids[@]}") ||
        refuse 'cannot inspect namespace users'
    while read -r id mode; do
        if [[ $id != "$server" && $mode == container:* ]]; then
            other=$("${dock[@]}" container inspect --format '{{.Id}}' -- "${mode#container:}") || refuse 'unresolved namespace owner'
            [[ $other =~ ^[0-9a-f]{64}$ && $other != "$gateway" && $other != "$server" ]] ||
                refuse 'another container shares the current stack namespace'
        fi
    done <<<"$modes"
}

# Called under the host promotion lock, after verifying signatures, images, TLS and env.
start_admitted_stack() {
    local users containers networks owned g s net facts selection=--no-recreate
    local hex='^[0-9a-f]{64}$' project_filter="label=com.docker.compose.project=$project"
    facts=$("${dock[@]}" volume inspect --format '{{.Name}} {{.Driver}} {{.Scope}} {{if .Options}}options{{else}}0{{end}}{{with .Labels}}{{with index . "com.docker.compose.project"}} {{.}}{{end}}{{end}}' "$volume") ||
        refuse 'cannot inspect selected external volume'
    [[ $facts == "$volume local local 0" || $facts == "$volume local local 0 $project" ]] ||
        refuse 'wrong volume, driver, mount options or Compose project owner'
    users=$("${dock[@]}" ps -aq --no-trunc --filter "volume=$volume") || refuse 'cannot inspect volume users'
    containers=$("${dock[@]}" ps -aq --no-trunc --filter "$project_filter") || refuse 'cannot inspect project'
    networks=$("${dock[@]}" network ls -q --no-trunc --filter "name=^${project}_edge$") || refuse 'cannot inspect network'
    owned=$("${dock[@]}" network ls -q --no-trunc --filter "$project_filter") || refuse 'cannot inspect project networks'
    if [[ $replacing == false ]]; then
        [[ -z $users && -z $containers && -z $networks && -z $owned ]] || refuse 'project, network or volume is in use; nothing replaced'
    else
        g=$("${dock[@]}" ps -aq --no-trunc --filter "$project_filter" --filter 'label=com.docker.compose.service=gateway') || refuse 'cannot inspect old gateway'
        s=$("${dock[@]}" ps -aq --no-trunc --filter "$project_filter" --filter 'label=com.docker.compose.service=server') || refuse 'cannot inspect old server'
        [[ $g =~ $hex && $s =~ $hex && $g != "$s" && $users == "$s" &&
            ( $containers == "$g"$'\n'"$s" || $containers == "$s"$'\n'"$g" ) ]] ||
            refuse 'expected only the old pair in the project and only its server using the volume'
        net=$networks
        [[ $net =~ $hex && $owned == "$net" ]] || refuse 'missing, foreign or extra project network'
        facts=$("${dock[@]}" network inspect --format '{{.Name}} {{.Driver}} {{.Scope}} {{index .Labels "com.docker.compose.project"}} {{index .Labels "com.docker.compose.network"}} {{range $id, $_ := .Containers}}{{$id}}{{end}}' "$net") ||
            refuse 'cannot inspect network ownership and endpoints'
        [[ $facts == "${project}_edge bridge local $project edge $g" ]] || refuse 'foreign network or attached endpoint'
        facts=$("${dock[@]}" ps -aq --no-trunc --filter "network=$net") || refuse 'cannot inspect network users'
        [[ $facts == "$g" || $facts == "$s"$'\n'"$g" || $facts == "$g"$'\n'"$s" ]] ||
            refuse 'network is used by another container'
        check_incumbent "$g" gateway "$old_gateway_ref" "$old_gateway_config"
        check_incumbent "$s" server "$old_server_ref" "$old_server_config"
        facts=$("${dock[@]}" container inspect --format '{{index .Config.Labels "com.sendie.target"}}' "$g") ||
            refuse 'cannot inspect old target'
        [[ $facts == "$target" ]] || refuse 'old target differs from the approved profile'
        facts=$("${dock[@]}" port "$g") || refuse 'cannot inspect old gateway port'
        [[ $facts == "443/tcp -> $bind:443" ]] || refuse 'old gateway bind differs from profile'
        facts=$("${dock[@]}" container inspect --format '{{if .HostConfig.PortBindings}}ports{{else}}0{{end}} {{.HostConfig.NetworkMode}}' "$s") ||
            refuse 'cannot inspect old server namespace'
        [[ $facts == "0 container:$g" ]] || refuse 'old server is not isolated with the admitted gateway'
        check_namespace_users "$g" "$s"
        selection=--force-recreate
    fi
    # A refusal above must never stop the incumbent (or an unrelated workload).
    trap cleanup EXIT
    trap 'exit 130' INT
    trap 'exit 143' TERM
    compose up --detach --no-build --pull never "$selection" --wait --wait-timeout 120 gateway server >/dev/null 2>&1 ||
        refuse 'Compose could not start a healthy signed gateway and backend'
}

# The synthetic harness sources only the stack checks, never the root/Docker entry point.
if [[ ${BASH_SOURCE[0]} != "$0" ]]; then return 0; fi
if [[ $# == 1 && $1 == --help ]]; then usage; exit; fi
case ${1:-}:$# in verify:6|up-cached:8|up:9|replace-cached:11|replace:12) ;; *) usage >&2; exit 2;; esac
op=$1 profile=$2 release=$3 source_id=$4 bundle=$5 trust=$6
pins() { [[ $1 =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$ && $2 =~ ^([a-f0-9]{40}|[a-f0-9]{64})$ ]]; }
pins "$release" "$source_id" || refuse 'invalid independently authorized release ID or commit'
replacing=false old_bundle=
if [[ $op == replace || $op == replace-cached ]]; then
    replacing=true old_release=$9 old_source=${10} old_bundle=${11}
    pins "$old_release" "$old_source" && [[ $release != "$old_release" ]] || refuse 'expected distinct release IDs and valid current pins'
fi
[[ $(id -u) == 0 && $(uname -sm) == 'Linux x86_64' ]] || refuse 'root on the designated Linux/amd64 VM required'
here=$(cd -P -- "$(dirname -- "$0")" && pwd)

safe_path() {
    [[ $1 =~ ^/[A-Za-z0-9._/-]+$ && $1 == "$(realpath -e -- "$1" 2>/dev/null)" ]]
}
external() {
    safe_path "$1" && [[ $1 != "$bundle" && $1 != "$bundle/"* &&
        ( -z $old_bundle || ( $1 != "$old_bundle" && $1 != "$old_bundle/"* ) ) ]]
}
if [[ $replacing == true ]]; then
    [[ -d $old_bundle ]] && safe_path "$old_bundle" && [[ $bundle != "$old_bundle" && $bundle != "$old_bundle/"* && $old_bundle != "$bundle/"* ]] ||
        refuse 'expected separate old and new bundle directories'
fi
[[ -d $bundle ]] && safe_path "$bundle" && external "$here" && external "$trust" && external "$profile" ||
    refuse 'expected canonical paths to tools and independent trust outside the bundle'

root_controlled() {
    local p=$1 mode
    while :; do
        [[ ! -L $p && -e $p && $(stat -c %u -- "$p") == 0 ]] || return 1
        mode=$(stat -c %a -- "$p") && (( (8#$mode & 022) == 0 )) || return 1
        [[ $p != / ]] || return 0
        p=$(dirname -- "$p")
    done
}
mount_input() {
    [[ -f $1 && -s $1 ]] && root_controlled "$1" || refuse 'required verifier file is absent or not root-controlled'
    mounts+=(--mount "type=bind,src=$1,dst=$2,readonly")
}

# No inherited Docker contexts, Compose overrides, project .env, or remote daemon.
dock=(env -i "PATH=$PATH" HOME=/nonexistent LC_ALL=C docker --host unix:///var/run/docker.sock)
verifier=(run --rm --pull=never --platform linux/amd64 --network none --user 0:0 --read-only
    --cap-drop ALL --security-opt no-new-privileges --pids-limit 64 --entrypoint node)
[[ $("${dock[@]}" version --format '{{.Server.Os}}/{{.Server.Arch}}' 2>/dev/null) == linux/amd64 ]] ||
    refuse 'local Linux/amd64 Docker Engine required'
admit() {
    local dir=$3 f
    local -a mounts=()
    mount_input "$here/release.mjs" /tool/release.mjs
    mount_input "$here/compose.yaml" /tool/compose.yaml
    mount_input "$trust" /trust/operator.pem
    mount_input "$profile" /policy/profile.json
    for f in release.json release.sig {gateway,server}.{manifest,config}.json; do mount_input "$dir/$f" "/bundle/$f"; done
    for f in {gateway,server}.{index,source,source-platform}.json; do
        if [[ -e $dir/$f || -L $dir/$f ]]; then mount_input "$dir/$f" "/bundle/$f"; fi
    done
    "${dock[@]}" "${verifier[@]}" "${mounts[@]}" "$node_image" /tool/release.mjs admit-host \
        /policy/profile.json "$1" "$2" /bundle /trust/operator.pem "$(uname -n)" 2>/dev/null
}
# Serialize this kit's starts on the host without creating or changing a lock file.
if [[ $op != verify ]]; then
    exec 9</run
    flock -xn 9 || refuse 'another promotion is in progress'
fi
load_admissions
if [[ $op == verify ]]; then echo 'VM, profile, release and image evidence verified; no deployment.'; exit; fi
tls=$7 envfile=$8
external "$envfile" && root_controlled "$envfile" && [[ -f $envfile && $(stat -c '%u:%g:%a:%h' "$envfile") == 0:0:600:1 ]] ||
    refuse 'server.env must be a root:root regular file, mode 0600, in a root-controlled directory'
external "$tls" && [[ -d $tls ]] && root_controlled "$tls" || refuse 'expected independent root-controlled TLS directory'
for f in chain ca key; do
    resolved="$tls/$f.pem"
    external "$resolved" && [[ -f $resolved && -s $resolved ]] && root_controlled "$resolved" ||
        refuse 'expected independent regular root-controlled TLS files'
    if [[ $f == key ]]; then
        [[ $(stat -c '%u:%g:%a:%h' "$resolved") == 0:65532:640:1 ]] || refuse 'TLS key must be root:65532 mode 0640'
    else
        case $(stat -c '%u:%g:%a' "$resolved") in 0:0:644|0:65532:644|0:65532:640) ;;
            *) refuse 'TLS chain and CA must be root-owned, gateway-readable and not group/world writable';;
        esac
    fi
done
"${dock[@]}" "${verifier[@]}" --mount "type=bind,src=$here/release.mjs,dst=/tool/release.mjs,readonly" \
    --mount "type=bind,src=$envfile,dst=/input/server.env,readonly" "$node_image" /tool/release.mjs \
    check-env /input/server.env >/dev/null 2>&1 || refuse 'invalid server.env (check raw allowlist and required keys)'
for ca in /etc/ssl/certs/ca-certificates.crt "$tls/ca.pem"; do
    openssl verify -no-CApath -no-CAstore -CAfile "$ca" -untrusted "$tls/chain.pem" -purpose sslserver \
        -verify_hostname "$hostname" "$tls/chain.pem" >/dev/null 2>&1 || refuse 'invalid certificate, hostname, time or chain'
done
cert_pub=$(openssl x509 -in "$tls/chain.pem" -noout -pubkey 2>/dev/null) &&
    key_pub=$(openssl pkey -in "$tls/key.pem" -passin pass: -pubout 2>/dev/null) &&
    [[ -n $cert_pub && $cert_pub == "$key_pub" ]] || refuse 'TLS key unreadable or not paired with the leaf'
unset key_pub cert_pub

compose() {
    env -i "PATH=$PATH" HOME=/nonexistent LC_ALL=C SENDIE_GATEWAY_IMAGE="$gateway_ref" SENDIE_SERVER_IMAGE="$server_ref" \
        SENDIE_TARGET="$target" SENDIE_PROJECT="$project" SENDIE_DATA_VOLUME="$volume" SENDIE_HOST="$hostname" \
        SENDIE_HTTPS_BIND="$bind" SENDIE_TLS_DIR="$tls" SENDIE_SERVER_ENV="$envfile" \
        docker --host unix:///var/run/docker.sock compose --profile signed-start --project-name "$project" --env-file /dev/null \
        --project-directory "$here" -f "$here/compose.yaml" "$@"
}
compose config --quiet >/dev/null 2>&1 || refuse 'invalid VM Compose configuration (Compose v2.30+ required)'
auth=
if [[ $op == up || $op == replace ]]; then
    if [[ $op == up ]]; then auth=$9; else auth=${12}; fi
    external "$auth" && [[ -d $auth && -f $auth/config.json ]] && root_controlled "$auth/config.json" &&
        [[ $(stat -c '%u:%a' "$auth") == 0:700 && $(stat -c '%u:%a:%h' "$auth/config.json") == 0:600:1 ]] ||
        refuse 'pull requires an independent root-only Docker config directory (0700) and config.json (0600)'
fi

check_image() {
    local ref=$1 config=$2 observed id platform repos hash
    if [[ -n ${3:-} ]]; then
        "${dock[@]}" --config "$3" image pull --platform linux/amd64 "$ref" >/dev/null 2>&1 || refuse 'pull by signed ACR digest failed'
    fi
    observed=$("${dock[@]}" image inspect --format '{{.Id}} {{.Os}}/{{.Architecture}} {{range .RepoDigests}}{{.}} {{end}}' \
        "$ref" 2>/dev/null) || refuse 'missing signed local repository digest'
    read -r id platform repos <<<"$observed"
    [[ $platform == linux/amd64 && " $repos " == *" $ref "* ]] || refuse 'actual repository digest or platform mismatch'
    if [[ $id != "$config" ]]; then
        # Containerd can report the distribution digest as .Id. Verify actual config
        # bytes too, streaming the single-image archive with no layer extraction.
        [[ $id == "${ref#*@}" ]] || refuse 'actual Docker image identity differs from the signed image'
        hash=$("${dock[@]}" image save "$ref" 2>/dev/null | tar -xOf - "blobs/sha256/${config#sha256:}" 2>/dev/null | sha256sum) ||
            refuse 'expected config blob missing from this local image'
        [[ ${hash%% *} == "${config#sha256:}" ]] || refuse 'actual image config digest mismatch'
    fi
}
if [[ $replacing == true ]]; then
    check_image "$old_gateway_ref" "$old_gateway_config"
    check_image "$old_server_ref" "$old_server_config"
fi
check_image "$gateway_ref" "$gateway_config" "$auth"
check_image "$server_ref" "$server_config" "$auth"

cleanup() {
    local status=$?
    if ((status != 0)); then
        if compose stop --timeout 10 gateway server >/dev/null 2>&1; then
            echo 'Failed project stopped; inspect its containers and external volume before retry.' >&2
        else
            echo 'Cannot confirm the failed deployment stopped; isolate TCP 443 and inspect this project.' >&2
        fi
    fi
}
start_admitted_stack
gateway=$(compose ps -q gateway) && server=$(compose ps -q server) && [[ -n $gateway && -n $server ]] ||
    refuse 'missing deployed containers'
check_incumbent "$gateway" gateway "$gateway_ref" "$gateway_config"
check_incumbent "$server" server "$server_ref" "$server_config"
[[ $("${dock[@]}" inspect --format '{{.State.Health.Status}}' "$gateway") == healthy &&
    $("${dock[@]}" port "$gateway") == "443/tcp -> $bind:443" &&
    $("${dock[@]}" inspect --format '{{if .HostConfig.PortBindings}}ports{{else}}0{{end}} {{.HostConfig.NetworkMode}}' "$server") == \
        "0 container:$("${dock[@]}" inspect --format '{{.Id}}' "$gateway")" ]] || refuse 'incorrect running gateway, port or backend namespace'
"${dock[@]}" exec "$server" awk '$4=="0A" && $2~/:1F90$/ {if ($2=="0100007F:1F90") localonly++; else other++}
    END {exit !(localonly==1 && !other)}' /proc/net/tcp /proc/net/tcp6 >/dev/null 2>&1 ||
    refuse 'Kestrel must listen only on 127.0.0.1:8080'
echo "Healthy signed release $release at the VM gateway; public access and DNS were not changed."
