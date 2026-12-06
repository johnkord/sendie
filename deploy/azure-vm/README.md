# Azure VM self-host reference

For one dedicated Linux/amd64 VM in Azure public cloud. No subscription, ingress,
project or startup is selected by default. Use the promotion helper: raw Compose
does **not** verify signatures.

## Choose the infrastructure and policy

1. Review and deploy `main.bicep` into a **new dedicated resource group**.
   Supply `vmHostname`, Trusted Launch–compatible x64 `vmSize`, exact Ubuntu 24.04
   `ubuntuImageVersion`, `adminUsername` and `provisioningPublicKey`. Adjust location
   and network CIDRs if needed. Only the static IPv4 is output; no identities or
   grants. The NSG denies all inbound traffic, including VNet SSH. Arrange secure
   control-plane administration separately; no password login or public SSH.
2. Adapt [`profile.example.json`](profile.example.json): choose a unique target,
   TLS hostname, VM hostname (`uname -n`), ACR login server (`*.azurecr.io`), two
   distinct repositories, project, volume and HTTPS bind (`127.0.0.1` or `0.0.0.0`).
   `release.mjs` accepts the reserved example offline; publisher and host refuse it.
3. Provision this profile independently on publisher, signer and VM. Independently
   authorize the release ID/full commit and distribute the verifier's ML-DSA-65
   SPKI. **Never take trust or pins from the bundle.** Keep the owner-only PKCS#8
   key offline. Trusted files must be single-link, outside the bundle, with
   operator- or root-controlled ancestry (no symlinks or group/other writes).

## Publish, sign, verify

Set `KIT=deploy/azure-vm` in the reviewed checkout; supply all other paths and
pins below. Use Node 24 with ML-DSA-65. The publisher needs Linux/amd64 Docker
(API 1.46+), buildx, Bash, tar and repository-scoped credentials. Use new output
paths outside the checkout. Send the unsigned bundle to the offline signer, the
original clean gate separately over an authenticated channel, and only the signed
bundle to the VM.

```sh
# Publisher, from the authorized clean commit:
scripts/edge.sh verify "$RELEASE" "$GATE"
scripts/qualify-image.sh "$RELEASE" "$COMMIT" "$GATE"
node "$KIT/publish.mjs" publish "$PROFILE" "$RELEASE" "$COMMIT" "$GATE" "$BUNDLE"
# Alternative: collect existing role repo@sha256 digests without pushing.
# node "$KIT/publish.mjs" collect "$PROFILE" "$RELEASE" "$COMMIT" "$GATE" "$GATEWAY_REF" "$SERVER_REF" "$BUNDLE"

# Offline signer; then separate verifier with independent trust:
node "$KIT/release.mjs" sign "$PROFILE" "$RELEASE" "$COMMIT" "$GATE" "$BUNDLE" "$PRIVATE_KEY"
node "$KIT/release.mjs" verify "$PROFILE" "$RELEASE" "$COMMIT" "$BUNDLE" "$TRUST"
```

`publish` pushes tested IDs without rebuilding; upload tags are never admission
inputs. The signature binds target, hostname, normalized profile, release/commit,
clean receipt, Compose recipe and both image identities. The verifier reconstructs
role refs from the profile and raw bytes, checking the root, selected linux/amd64
manifest, config digest and link to the tested ID.

## Prepare and start the host

- Install trusted `promote.sh`, `release.mjs` and `compose.yaml` together,
  Docker Engine with system-wide Compose v2.30+, Bash, GNU utilities and OpenSSL 3. Preload
  the pinned verifier printed by `promote.sh --help`; it runs without network or
  socket access. Stage the bundle separately. Use root-controlled, canonical
  absolute paths without spaces.
- Supply regular TLS files outside the bundle: `chain.pem` (leaf first) and
  `ca.pem` (root:root 0644 or root:65532 0640/0644), and matching unencrypted `key.pem`
  (root:65532 0640). The chain must verify against both `ca.pem` and Ubuntu's
  trust store. Supply a separate root:root 0600 raw application env file:

  ```dotenv
  Ice__Disabled=true
  # Supply these required entries privately before startup:
  # Discord__ClientId=
  # Discord__ClientSecret=
  # AccessControl__Admins__0=
  ```

  This secret-free example is intentionally incomplete and refused as-is. Only
  allowlisted Discord, access-control and ICE entries are accepted; no default `.env`.
- Prepare and back up the named external local volume (no driver options or
  foreign project label, writable by UID/GID 1654). The helper never creates or deletes it.

```sh
# As root in an exclusive maintenance window, KIT points to the installed tools:
"$KIT/promote.sh" verify "$PROFILE" "$RELEASE" "$COMMIT" "$BUNDLE" "$TRUST"
# Explicit startup with cached admitted digests:
"$KIT/promote.sh" up-cached "$PROFILE" "$RELEASE" "$COMMIT" "$BUNDLE" "$TRUST" "$TLS_DIR" "$SERVER_ENV"
```

Alternatively use `up` instead of `up-cached` and append `"$DOCKER_CONFIG_DIR"`
(0700, `config.json` 0600, pull-only access). Both refuse an occupied project/network
or attached volume, verify actual images and check gateway health and backend
loopback (`127.0.0.1:8080`). Neither implicitly replaces or auto-restarts a stack.

### Replace a running release on the same profile

Retain the first signed bundle and its independently authorized release/commit.
Publish and sign the second release as above, with a distinct ID, the **same
profile, verifier key and reviewed Compose recipe**. Use the updated `promote.sh`
in the original installed kit directory; no re-signing of the first bundle is
needed. Back up the external volume,
close ingress and use an exclusive maintenance window. With both releases'
admitted images cached on the VM:

```sh
"$KIT/promote.sh" verify "$PROFILE" "$NEW_RELEASE" "$NEW_COMMIT" "$NEW_BUNDLE" "$TRUST"
"$KIT/promote.sh" replace-cached "$PROFILE" "$NEW_RELEASE" "$NEW_COMMIT" "$NEW_BUNDLE" \
  "$TRUST" "$TLS_DIR" "$SERVER_ENV" "$OLD_RELEASE" "$OLD_COMMIT" "$OLD_BUNDLE"
```

To pull the **new** signed images instead, use `replace` with the same arguments
and append `"$DOCKER_CONFIG_DIR"`. Both commands verify both bundles, recheck
the old images/containers against the installed project, target, hostname, TLS
mounts, network and exclusive data volume, then recreate **only gateway and
server**. A mismatch refuses before either is stopped. No `down`, volume deletion,
prune or key rotation: the new server mounts the same `/app/data` (allow-list and
Data Protection keys), and the gateway gets the same read-only TLS files.

Expect downtime. After cutover starts, a startup/health failure can leave the
services stopped. Inspect before retrying; there is no automatic rollback or
guarantee that a new application version won't migrate its data. A changed
profile/recipe or ambiguous existing stack needs a separate operator migration.

Keep ingress closed through checks. To serve users, select the external HTTPS bind
**before signing**, configure DNS/OAuth and explicitly permit `httpsSourcePrefixes`
on TCP 443. VM name matching is not hardware attestation. Egress, admin access,
credentials, certificate renewal, backups, maintenance, rollback and hosted
acceptance are yours.

**Local checks** (here, without Azure access):
`az bicep build --file main.bicep --no-restore --stdout >/dev/null`,
`bash -n promote.sh`, `node --test release.test.mjs` (throwaway keys, mocked ACR;
also parses the Compose model if Docker CLI is installed, without a daemon).
