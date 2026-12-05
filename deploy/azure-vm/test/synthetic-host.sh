#!/usr/bin/env bash
# Called only by release.test.mjs; the daemon, Compose and volume are local fixtures.
source "$here/promote.sh"
dock=(fixture_docker)
g_id=$(printf '%064d' 1) s_id=$(printf '%064d' 2) net_id=$(printf '%064d' 3) unrelated=$(printf '%064d' 4)
admit() { "$runtime" "$here/release.mjs" admit-host "$profile" "$1" "$2" "$3" "$trust" "$machine"; }
cleanup() { if (($? != 0)); then echo unexpected-cleanup >>"$sim/actions"; fi; }
if [[ -f $sim/active ]]; then
    read -r active_project active_volume active_target active_host active_bind gr gc sr sc <"$sim/active"
fi
fixture_docker() {
    local fmt role id template_owner=$here
    case "$1 $2" in
        'volume inspect')
            [[ -d $sim/$5 ]] || return 1
            if [[ $fault == volume-owner ]]; then echo "$5 local local 0 other-project"; else echo "$5 local local 0"; fi;;
        'ps -aq')
            if [[ ! -f $sim/active ]]; then return; fi
            case "${*: -1}" in
                "volume=$active_volume") echo "$s_id"; if [[ $fault == foreign-volume-user ]]; then echo "$unrelated"; fi;;
                "label=com.docker.compose.project=$active_project")
                    printf '%s\n' "$g_id" "$s_id"; if [[ $fault == orphan ]]; then echo "$unrelated"; fi;;
                label=com.docker.compose.service=gateway) echo "$g_id";;
                label=com.docker.compose.service=server) echo "$s_id";;
                "network=$net_id") echo "$g_id";;
                --no-trunc) printf '%s\n' "$g_id" "$s_id" "$unrelated";;
                *) echo "unexpected Docker operation: $1 $2" >>"$sim/actions"; return 1;;
            esac;;
        'network ls')
            if [[ -f $sim/active ]]; then
                echo "$net_id"
                if [[ $fault == extra-network && ${*: -1} == label=* ]]; then echo "$unrelated"; fi
            fi;;
        'network inspect')
            local owner=$active_project endpoints=$g_id
            if [[ $fault == network-owner ]]; then owner=other-project; fi
            if [[ $fault == foreign-endpoint ]]; then endpoints+=$unrelated; fi
            echo "${active_project}_edge bridge local $owner edge $endpoints";;
        "port $g_id") echo "443/tcp -> $active_bind:443";;
        'container inspect')
            fmt=$4 id=$5
            if [[ $fmt == '{{.Id}} {{.HostConfig.NetworkMode}}' ]]; then
                printf '%s\n' "$g_id ${active_project}_edge" "$s_id container:$g_id"
                if [[ $fault == namespace-sharer ]]; then echo "$unrelated container:$g_id"; else echo "$unrelated other-edge"; fi
                return
            fi
            if [[ $fmt == '{{.Id}}' && $id == -- ]]; then echo "$6"; return; fi
            if [[ $id == "$g_id" ]]; then role=gateway; elif [[ $id == "$s_id" ]]; then role=server; else return 1; fi
            case "$fmt" in
                '{{.Name}}'*)
                    if [[ $fault == wrong-kit ]]; then template_owner=/other-kit; fi
                    echo "/$active_project-$role-1 true $active_project $role $template_owner $template_owner/compose.yaml";;
                '{{.Config.Image}} {{.Image}}')
                    if [[ $role == server ]]; then echo "$sr $sc"
                    elif [[ $fault == wrong-image ]]; then echo "$sr $gc"; else echo "$gr $gc"; fi;;
                *'.Mounts}}'*)
                    if [[ $role == server ]]; then
                        if [[ $fault == wrong-volume ]]; then echo 'volume other-data /app/data true'
                        else echo "volume $active_volume /app/data true"; fi
                    else
                        for pem in key ca chain; do echo "bind $tls/$pem.pem /run/sendie-tls/$pem.pem false"; done
                        if [[ $fault == wrong-tls ]]; then echo 'bind /other/key /other/key false'; fi
                    fi;;
                *'.Config.Env}}'*)
                    local key=AllowedHosts host=$active_host
                    if [[ $role == gateway ]]; then key=SENDIE_HOST; fi
                    if [[ $fault == wrong-host ]]; then host=other.example.invalid; fi
                    echo "$key=$host";;
                *com.sendie.target*) if [[ $fault == wrong-target ]]; then echo other; else echo "$active_target"; fi;;
                *HostConfig.PortBindings*) if [[ $fault == wrong-namespace ]]; then echo '0 bridge'; else echo "0 container:$g_id"; fi;;
                *) return 1;;
            esac;;
        *) return 1;;
    esac
}
compose() {
    local mode=--no-recreate
    if [[ -f $sim/active ]]; then
        mode=--force-recreate
        [[ $project == "$active_project" && $volume == "$active_volume" ]] || return 1
    fi
    if [[ $* != "up --detach --no-build --pull never $mode --wait --wait-timeout 120 gateway server" ||
        ! -f $sim/$volume/allowlist.json || ! -f $sim/$volume/keys/fixture.xml ]]; then
        echo "unexpected Compose operation: $1" >>"$sim/actions"; return 1
    fi
    echo "$mode" >>"$sim/actions"
    echo "$project $volume $target $hostname $bind $gateway_ref $gateway_config $server_ref $server_config" >"$sim/active"
}
load_admissions
start_admitted_stack
