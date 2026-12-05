#!/usr/bin/env bash
# Includes a clean compiler check, not just tests against an existing binary.
set -euo pipefail
cd "$(dirname "$0")/../.."
bash client/crypto/build-provider.sh --check
bash client/crypto/tests/interop/build.sh
node --test client/crypto/tests/*.test.mjs
