#!/usr/bin/env bash
# Builds a ZIP for `az webapp deploy --type zip`. Needs the .NET 10 SDK and the Node version in .nvmrc.
set -euo pipefail

[[ $# == 1 && $1 == *.zip ]] || { echo "Usage: $0 OUTPUT.zip" >&2; exit 2; }
output=$(realpath -m -- "$1")
[[ ! -e $output ]] || { echo "$output already exists." >&2; exit 2; }
root=$(cd -- "$(dirname -- "$0")/../.." && pwd)
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT

(cd "$root/client" && npm ci --no-audit --no-fund && npm run build)
dotnet publish "$root/server/Sendie.Server/Sendie.Server.csproj" -c Release -o "$work/app" --nologo
dotnet publish "$root/deploy/azure-app-service/hosting/Sendie.ClientHosting.csproj" -c Release -o "$work/hosting" --nologo
cp "$work/hosting/Sendie.ClientHosting.dll" "$work/hosting/Sendie.ClientHosting.deps.json" "$work/app/"
mkdir -p "$work/app/wwwroot"
cp -R "$root/client/dist/." "$work/app/wwwroot/"

python3 - "$work/app" "$output" <<'PY'
import os, sys, zipfile
source, output = sys.argv[1:]
with zipfile.ZipFile(output, "x", zipfile.ZIP_DEFLATED) as archive:
    for folder, _, files in os.walk(source):
        for name in sorted(files):
            path = os.path.join(folder, name)
            archive.write(path, os.path.relpath(path, source))
PY
echo "Wrote $output"
