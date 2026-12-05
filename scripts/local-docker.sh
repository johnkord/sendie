# Sourced by local-only tools, before any build or changes to the Docker daemon.
local_docker_only() {
    local endpoint
    [[ $(docker context show) == default ]] || { echo 'Use the default local Docker context, not a named/remote context.' >&2; return 1; }
    endpoint=${DOCKER_HOST:-$(docker context inspect default --format '{{(index .Endpoints "docker").Host}}')}
    [[ $endpoint == unix:///* ]] || { echo 'Refusing a remote Docker daemon.' >&2; return 1; }
    [[ $(docker version --format '{{.Server.Os}}') == linux ]] || { echo 'Linux containers required.' >&2; return 1; }
    export BUILDX_BUILDER=default
}
