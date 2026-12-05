#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p build/native/{go-cache,work}
docker run --rm --network none --user "$(id -u):$(id -g)" -e GOCACHE=/out/go-cache -e GOTMPDIR=/out/work -e TMPDIR=/out/work \
    -e GOPROXY=off -e GOTOOLCHAIN=local -e CGO_ENABLED=0 \
    -v "$PWD/keygen.go:/src/keygen.go:ro" -v "$PWD/build/native:/out" \
    golang:1.27.4-bookworm@sha256:ce59b41415e2524ae99926fe1f37ce48ba8c194dcbd2a56a65436cdcefa2bd34 \
    go build -trimpath -o /out/keygen /src/keygen.go
