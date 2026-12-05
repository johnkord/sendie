#!/usr/bin/env bash
set -euo pipefail
if [[ $# != 0 ]]; then
    echo 'Refusing a remote target: this smoke test creates its own isolated loopback HTTPS origin.' >&2
    exit 2
fi
exec "$(dirname -- "$0")/edge.sh" verify smoke-local
