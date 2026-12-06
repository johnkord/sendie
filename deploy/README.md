# Deploying Sendie

For a two-browser demo use the [loopback fixture](../tests/browser/README.md). For a deployment use the actual **gateway and server images**, not the fixture. Only the gateway may accept public connections. It terminates TLS 1.3 with `X25519MLKEM768` as its only key agreement, serves the SPA/worker/WASM and proxies same-origin API and WebSocket requests to Kestrel on loopback. A CDN, ingress, old hosting hostname or load balancer that accepts classical-only connections before this gateway defeats that guarantee.

## Qualify an image pair locally

On Linux with Git, OpenSSL, Docker Engine, BuildKit, Docker Compose v2 and a local daemon:

```sh
scripts/edge.sh verify my-preview deploy/local/build/my-preview.json
```

This uses a disposable loopback listener (default TCP 18443), CA and data volume. It checks the actual image identities, contents of Docker build contexts, container hardening, negotiated group and rejected alternatives, API and SignalR, worker execution under CSP and the OAuth challenge/callback. It does **not** follow the challenge into Discord or contact a live Sendie site. Only a clean checkout can yield a signable receipt; a receipt is not a signature. Reuse a release ID only for the same version, and never overwrite a previous receipt.

Before publishing, install the [browser runner prerequisites](../tests/browser/README.md), then run:

```sh
scripts/qualify-image.sh my-preview "$COMMIT" deploy/local/build/my-preview.json
```

Supply the independently chosen full commit and the **trusted local** receipt from the edge gate. This command requires a clean matching checkout and both immutable images already present. It copies the SPA from the stopped gateway image container, never rebuilds the frontend, and runs all four Chromium/Firefox pairings against the same-commit **fixture backend**. Journey logs go to stderr; stdout gets a JSON summary only after every pairing passes. This is not an image signature, a live Discord exchange or a phone trial. No signing, registry push, cloud credentials or deployment are involved.

For interactive self-host rehearsal, make an owner-only server environment file using [the example](server.env.example) and a disposable localhost certificate with `scripts/local-certs.sh NEW_DIRECTORY`. Set absolute `SENDIE_TLS_DIR` and `SENDIE_SERVER_ENV` paths before `scripts/edge.sh dev-up`; use `scripts/edge.sh dev-down` to stop it. `SENDIE_OFFLINE=true` is the default. Real Discord needs outbound connectivity (`SENDIE_OFFLINE=false`), **your own** redirect URI and explicit secrets. Do not install the disposable CA as a system-wide trust root. [Local Compose contract](local/compose.yaml)

## Public Azure host

Follow the [Azure reference kit](azure-vm/README.md). You supply the subscription, profile, domain, private registry, signing trust, application secrets, storage and backups. No command in the default verification flow targets an existing deployment. Make registry image references immutable, independently provision the operator's **public** verification key, verify the exact image digests/Compose recipe on the host, and keep the signing key off the VM. Local receipts identify Docker configurations; a public pull also needs the registry repository, index and platform manifest. They are not interchangeable.

Use normal public certificate validation, renew the certificate without opening a classical-only HTTP endpoint, and allow Internet inbound **TCP 443 only**. Configure the real Discord redirect as `https://YOUR_HOST/signin-discord`. Persist the data-protection key ring and runtime access list outside either image. Test restore and renewal, and retain a verified rollback bundle. Never roll back to a weaker public route. The single-instance backend does not preserve active rooms after a restart.

From a Node 24 build with OpenSSL 3.5+, explicitly verify a hostname **you operate**:

```sh
node deploy/check/probe.mjs --public sendie.example.org
```

Then run the packaged Chromium and Firefox check (`node /check/browser.mjs --public sendie.example.org` inside an image built from `deploy/check`) for trusted page load, real worker/WASM and secure WebSocket; complete [the user walkthrough](../docs/room-walkthrough.md) on separate devices. A synthetic browser check cannot validate a Discord account, WAN connectivity or a mobile permission picker.

## Migration

Old invitations, the previous hub/API, and the former App Service/Kubernetes entry points are not supported by this preview. Create new rooms; there is no compatibility listener. For already-public project history, see the [previous source tree](https://github.com/johnkord/sendie/tree/09f270464f3b81359a834d971a9b447907821ed4). Do not check operator profiles, secrets, backups or live receipts into a fork.
