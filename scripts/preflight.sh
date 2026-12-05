#!/usr/bin/env bash
set -euo pipefail
root=$(cd -- "$(dirname -- "$0")/.." && pwd)
cd "$root"
(cd client && npm ci --no-audit --no-fund && npm run lint && npm run test:coverage && npm run build && npm audit)
dotnet test server/Sendie.Server.Tests --configuration Release
exec scripts/edge.sh verify preflight-local
