#!/usr/bin/env bash
# Verify upstream inputs, compile offline, exercise the linked KAT, then publish.
set -euo pipefail
src=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$src/../.." && pwd)
adapter="$src/provider.cpp"
out="$src/../public/pq-v2"
cache="$root/build/pq-v2"
mode=build
if [[ ${1:-} == --check && $# == 1 ]]; then
    mode=check
elif [[ $# != 0 ]]; then
    echo "Usage: $0 [--check]" >&2; exit 2
fi
version=3.5.10
sframe=6a37f061f4eda0c6594c91ecf99b5ff498c8c124
builder=emscripten/emsdk:4.0.23@sha256:86537645c51e44899812d29820ee3b64b96c321ebb2aba4416a04ceeb1bcde62
mkdir -p "$cache" "$out"
work="$cache/compiler-build"
out_mount="$out:/fixture/out"
if [[ $mode == check ]]; then
    work=$(mktemp -d "$cache/compiler-check.XXXXXXXX")
    trap 'find "$work" -depth -mindepth 1 -delete; rmdir -- "$work"' EXIT
    out_mount="$out_mount:ro"
else
    mkdir -p "$work"
fi
archive() {
    local file=$1 digest=$2 url=$3
    if [[ ! -f $cache/$file ]]; then
        curl --fail --location --retry 2 --output "$cache/$file.part" "$url"
        mv "$cache/$file.part" "$cache/$file"
    fi
    printf '%s  %s\n' "$digest" "$cache/$file" | sha256sum --check
}
archive "openssl-$version.tar.gz" 809c73022dfbda5dc7c6c6908cb838d59cbbace61c02f4e6b5cbf0b3c456ca03 \
    "https://github.com/openssl/openssl/releases/download/openssl-$version/openssl-$version.tar.gz"
archive "sframe-$sframe.tar.gz" 91528ae4a8dbb2c39915b5335d8d382d4daa8e41961da20341955992090dc388 \
    "https://codeload.github.com/cisco/sframe/tar.gz/$sframe"
docker run --rm --network none --user "$(id -u):$(id -g)" \
    -v "$cache/openssl-$version.tar.gz:/fixture/openssl.tar.gz:ro" -v "$cache/sframe-$sframe.tar.gz:/fixture/sframe.tar.gz:ro" \
    -v "$work:/fixture/build" -v "$src:/fixture/src:ro" -v "$adapter:/fixture/provider.cpp:ro" \
    -v "$out_mount" -w /fixture "$builder" bash -eu -c '
    cd build
    export TMPDIR="$PWD/scratch" SOURCE_DATE_EPOCH=0 LC_ALL=C TZ=UTC
    mkdir -p "$TMPDIR" generated
    ssl="$PWD/openssl-$1"
    sf="$PWD/sframe-$2"
    if [[ ! -f "$ssl/.built-emsdk-4.0.23-epoch0" ]]; then
        tar -xzf /fixture/openssl.tar.gz
        cd "$ssl"
        CC=emcc AR=emar RANLIB=emranlib ./Configure linux-generic32 -Os \
            no-shared no-asm no-threads no-tests no-dso no-engine no-module \
            no-autoload-config no-sock no-quic no-ui-console --with-rand-seed=devrandom
        make -j8 build_libs
        touch .built-emsdk-4.0.23-epoch0
        cd ..
    fi
    tar -xzf /fixture/sframe.tar.gz
    emcmake cmake -S "$sf" -B sf-build -DCMAKE_BUILD_TYPE=MinSizeRel \
        -DOPENSSL_INCLUDE_DIR="$ssl/include" -DOPENSSL_CRYPTO_LIBRARY="$ssl/libcrypto.a"
    cmake --build sf-build -j4
    em++ -std=c++17 -Os -Wall -Wextra -Werror -I/fixture/src -I"$ssl/include" -I"$sf/include" -I"$sf/src" -Isf-build/include \
        /fixture/provider.cpp sf-build/libsframe.a "$ssl/libssl.a" "$ssl/libcrypto.a" \
        -sMODULARIZE -sEXPORT_ES6 -sENVIRONMENT=worker,node -sALLOW_MEMORY_GROWTH -sMAXIMUM_MEMORY=96mb \
        -sEXPORTED_RUNTIME_METHODS=HEAPU8,UTF8ToString -o generated/tls.mjs
    sed -i "1i/* eslint-disable -- Generated Emscripten runtime. */" generated/tls.mjs
    node /fixture/src/check-wasm.mjs "$PWD/generated"
    cp "$ssl/LICENSE.txt" generated/LICENSE.openssl.txt
    cp "$sf/LICENSE" generated/LICENSE.sframe.txt
    for file in tls.mjs tls.wasm LICENSE.openssl.txt LICENSE.sframe.txt; do
        if [[ "$3" == check ]]; then cmp "generated/$file" "/fixture/out/$file"
        else install -m 644 "generated/$file" "/fixture/out/$file"; fi
    done
' bash "$version" "$sframe" "$mode"
