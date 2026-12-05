#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
case ${1:-} in
    verify-release) shift; exec node scripts/release.mjs verify "$@" ;;
    stage-local|stage-down) exec scripts/edge.sh "$@" ;;
    *) echo 'No implicit deployment. This entry point verifies releases and stages only on loopback.' >&2
       echo 'Use scripts/edge.sh verify RELEASE_ID; see deploy/README.md for public hosting requirements.' >&2
       exit 2 ;;
esac
