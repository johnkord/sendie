#!/usr/bin/env bash
# Disposable localhost CA/leaf. Never adds trust to the OS or browser.
set -euo pipefail
[[ $# == 1 && ! -e $1 ]] || { echo "Usage: $0 NEW_DIRECTORY" >&2; exit 2; }
umask 077
mkdir -m 700 -- "$1"
cd -- "$1"
trap 'rm -f -- ca-key.pem request.csr extensions' EXIT
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 3 -sha256 \
    -subj '/CN=Sendie disposable loopback CA' -addext 'basicConstraints=critical,CA:TRUE' \
    -addext 'keyUsage=critical,keyCertSign' -keyout ca-key.pem -out ca.pem
openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes \
    -subj '/CN=localhost' -keyout key.pem -out request.csr
printf '%s\n' 'subjectAltName=DNS:localhost,IP:127.0.0.1' 'basicConstraints=critical,CA:FALSE' \
    'keyUsage=critical,digitalSignature' 'extendedKeyUsage=serverAuth' >extensions
openssl x509 -req -in request.csr -CA ca.pem -CAkey ca-key.pem -set_serial 1 -days 2 \
    -sha256 -extfile extensions -out chain.pem
chmod 444 ca.pem chain.pem
