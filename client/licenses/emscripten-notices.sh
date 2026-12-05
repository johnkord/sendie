#!/usr/bin/env bash
# From the repository root: bash client/licenses/emscripten-notices.sh > client/public/pq-v2/LICENSE.emscripten.txt
set -euo pipefail
client=$(cd "$(dirname "$0")/.." && pwd)
source "$client/../scripts/local-docker.sh"
local_docker_only
builder=$(sed -n 's/^builder=//p' "$client/crypto/build-provider.sh")
[[ $builder =~ ^emscripten/emsdk:[0-9.]+@sha256:[a-f0-9]{64}$ ]]
docker run --rm -i --pull=never --read-only --network none --entrypoint sh "$builder" -seu -- "$builder" <<'SDK'
    export LC_ALL=C
    cd /emsdk/upstream/emscripten
    printf "%s\n" "Notices for the Emscripten-generated tls.mjs/tls.wasm and its SDK runtime libraries." \
        "Source image: $1" "Reproduce with: bash client/licenses/emscripten-notices.sh" \
        "These are SDK license files, not a list of the individual objects linked into this build."
    for file in LICENSE system/lib/libc/musl/COPYRIGHT system/lib/compiler-rt/LICENSE.TXT \
        system/lib/libcxx/LICENSE.TXT system/lib/libcxxabi/LICENSE.TXT system/lib/libunwind/LICENSE.TXT \
        system/lib/llvm-libc/LICENSE.TXT; do
        printf "\n=== /emsdk/upstream/emscripten/%s ===\n\n" "$file"
        cat "$file"
    done
    # musl/COPYRIGHT refers to separate notices in the sources (e.g. qsort, libm, TRE).
    # Preserve distinct legal comments from its generic C sources and headers, not other CPU ports.
    awk '
        BEGIN { RS="\\*/" }
        {
            start=index($0, "/*"); if (!start) next
            block=substr($0, start) "*/"
            if (tolower(block) !~ /copyright|public domain|permission (is|to)|redistribution and use|spdx-license-identifier|this software is provided/) next
            if (!seen[block]++) printf "\n=== Notice from /emsdk/upstream/emscripten/%s ===\n\n%s\n", FILENAME, block
        }
    ' system/lib/libc/musl/src/*/*.[ch]
SDK
