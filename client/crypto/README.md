# Browser peer crypto

`new Worker('/pq-v2/worker.js', { type: 'module' })` creates either a **one-shot room credential generator** or **one pairwise TLS epoch**, never both. The actual loader, Wasm binary, worker and upstream licenses live in `client/public/pq-v2/`; Vite copies them without compiling C++ or downloading crypto at app startup. Serve them from the app's own origin, with a JavaScript module MIME type, `application/wasm`, and permission to load a same-origin worker and compile Wasm. No CDN, fallback cipher, or fixture mode is used.

## Room credentials

Call [`createRoomCredential(): Promise<RoomCredential>`](../src/services/roomCredential.ts) once per browser room visit, not once per channel. Its disposable worker generates a new OpenSSL ML-DSA-65 key and self-signed leaf. The room owner receives `certificate` (exact DER), `privateKey` (32-byte FIPS 204 seed), and `pin` (64 lowercase SHA-256 hex digits of those DER bytes). There is no persistent cache. Only the certificate and pin are public.

The room lifetime is still 24 hours. To tolerate clock differences between devices, the certificate is valid from 10 minutes before issuance until 24 hours and 10 minutes after issuance. The importer requires this exact 24-hour, 20-minute interval and a currently valid certificate. OpenSSL applies its normal certificate time checks during mutual TLS; the extra time on the certificate does not extend room admission.

For each new peer, make `privateKey = room.privateKey.slice()` and post `{id, op: 'identity', value: {certificate: room.certificate, privateKey}}` **with `[privateKey.buffer]` as the transfer list**. Never transfer the room owner's seed; clear any undetached copy if posting throws. The worker verifies the complete canonical DER, current validity, self-signature, key type and key/certificate match before installing the credential in a new TLS context. It clears the import seed copies and returns only the identical public DER. Only the signing identity is reused: each handshake creates its own ephemeral hybrid key exchange, exporter and SFrame state.

Keep the owner’s seed only in same-origin memory. Do not put it in a URL, application store persisted to disk, server message, log or diagnostic. On leave, termination, or cancellation of a late generation result, wipe `room.privateKey.fill(0)` and release it; terminate the peer workers. A new visit must mint a new identity even if the previous leaf has not expired. This is not a hardware-backed or non-extractable browser key.

## Interface

Send `{id, op, value}`; success is `{id, result}`, failure is `{id, error}`. Events are `{event, value}`. Terminate the worker and discard pending requests when its peer connection closes or fails. Never reuse it for another room, transport or identity.

| Operation | Value | Effect |
| --- | --- | --- |
| `room-identity` | omitted | One-shot generator; transfers `{certificate, privateKey}` to the owner. No peer channel can be opened in this worker. |
| `identity` | `{certificate: Uint8Array, privateKey: Uint8Array}` | Checks encoded-transform support and the compiled RFC 9605 vector, imports the room identity, and returns its exact DER. No private key is returned. |
| `identity` | omitted | Isolated diagnostic: the same checks, but generate a fresh peer-only key and return only its ephemeral certificate DER. |
| `pin` | `{cert: Uint8Array, code: string}` | Match the **full** SHA-256 fingerprint authorized by the invitation or authenticated room introduction (independent comparison for isolated diagnostics). Never derive the expected pin from the untrusted certificate. Hex case, whitespace, hyphens and colons are immaterial; no truncation. Once per identity. |
| `start` | `{host: boolean, context: string}` | Use **only** the pinned certificate. Host means TLS client, not moderator. The caller binds its independently validated room, ordered roles/IDs and bundled DTLS transport fingerprints into the same UTF-8 string on both endpoints. |
| `wire` | `Uint8Array` of 1–16,384 bytes | Feed the one reliable, ordered RTC channel into OpenSSL's memory BIO. A `wire` event carries one complete outbound TLS record, at most 16,384 bytes. Preserve order. |
| `send` | `{kind: 'data' \| 'chat', data: string \| ArrayBuffer}` | Only after `ready`; at most 128 KiB of UTF-8 or binary. `message` delivers the same `{kind, data}` type to the peer, never a partial message. |

TLS is restricted to 1.3, `X25519MLKEM768`, ML-DSA-65 peer signatures, and `TLS_AES_256_GCM_SHA384`. Both sides require certificates, validate the exact pinned leaf digest, disable session resumption, and check the negotiated profile. Inside TLS they exchange different 32-byte RFC 8446 exporter proofs (`EXPORTER-Sendie-v2-{client,server}-confirmation`) over the exact context above. A reflected proof or an unequal context fails. The only profile event is `ready`, whose value contains `protocol`, `group`, `cipher`, `signature`, `sframe` and `provider`. A `failure` value is a diagnostic string; that worker can no longer dispatch data or media.

The TLS plaintext is a byte stream: one-byte type, four-byte unsigned big-endian payload length, then exactly that many bytes. Types are confirmation (1), data UTF-8/binary (2/3), and chat UTF-8/binary (4/5). Only a single confirmation of exactly 32 bytes is legal before readiness, and none after. Reassembly holds one bounded payload and a five-byte header, accepts TLS stream fragmentation/coalescing, rejects invalid UTF-8, and never releases a truncated payload. This framing is not another encryption scheme.

## Media

Attach `new RTCRtpScriptTransform(worker, {direction, source, keyId})` **before enabling or rendering the track**. `direction` is `send` or `receive`; the ordered source codes are `mic`, `camera`, `screen`, `screen-audio` (0–3). Allocate monotonically increasing, unique positive key IDs for each sender in this epoch: TLS client odd (1, 3, …), responder even (2, 4, …), maximum 32767. Send each source mapping inside confirmed TLS, then install its exact ID at the receiver. An installed transform survives `replaceTrack` with the same counter. A new transform for the same direction/source requires a higher ID; it retires the old transform/key. Exhaustion requires a new independently confirmed epoch.

If an authenticated mapping can arrive after `ontrack`, create the Chromium peer connection with `encodedInsertableStreams: true`. Its [native receiver](https://github.com/chromium/chromium/blob/main/third_party/blink/renderer/modules/peerconnection/rtc_rtp_receiver.cc) otherwise schedules a transform short-circuit. In Chrome 158 a delayed assignment left a **non-null** `receiver.transform` and rising inbound RTP stats but delivered no frames to that worker. Requiring encoded streams at PC creation delivered authenticated frames in the same loopback test. A setter or packet counter is not evidence of protected playback; wait for the matching `receive` breadcrumb before exposing playout. Do not replace the transform with pass-through when unsupported.

Cisco SFrame protects the entire encoded frame with suite 5, `AES_GCM_256_SHA512`. The base secret is a TLS exporter (`EXPORTER-Sendie-v2-SFrame-AES-256-GCM`) with context `epoch[32] || sender-role[1] || source[1] || key-id[2, big-endian]`. `epoch` is itself a fresh TLS exporter (`EXPORTER-Sendie-v2-SFrame-epoch`) bound to the full connection context; the TLS client role byte is 1. Neither base secrets nor media keys leave Wasm. Each source/direction keeps one active key. The receiver checks the configured ID against the upstream SFrame header parser and maintains a 64-counter replay window **per key**, advancing only on successful authentication. Reordered unseen frames pass; duplicates/too-old frames and empty browser gap frames drop. Wrong ID or bad authentication terminates the peer.

The worker drops frames before `ready`; there is no pass-through path. Scratch space is shared across transforms and grows on demand up to two frame buffers (16 MiB plaintext plus at most 33 bytes overhead each); Wasm has a 96 MiB heap limit. `media` reports only `{direction, source, keyId, inputBytes, outputBytes}` once after each transform's first successful frame. It does not log keys, certificates, frames, frame hashes, fingerprints, or plaintext.

## Build and validation

From the repository root, with Docker, Bash, curl, sha256sum and Node 24 (including native ML-DSA TLS support):

```sh
bash client/crypto/build-provider.sh    # generate the release files
bash client/crypto/validate.sh          # clean compile, compare bytes/licenses, KAT, native + worker tests
```

The build checks the source archive digests for [OpenSSL 3.5.10](https://github.com/openssl/openssl/releases/tag/openssl-3.5.10) (Apache-2.0) and [Cisco SFrame `6a37f061`](https://github.com/cisco/sframe/tree/6a37f061f4eda0c6594c91ecf99b5ff498c8c124) (BSD-2-Clause). Digest-pinned Emscripten 4.0.23 compiles offline with a fixed build timestamp. `build/pq-v2/` is a disposable local build cache, not release input. The aggregate check recompiles from verified archives independently of cached libraries and compares with the distributable bytes. Every link and every production worker identity executes the suite-5 known-answer and altered-tag check.

The tests use the **release worker/Wasm** with a Node implementation of the browser event ports, plus a native Node/OpenSSL TLS peer that verifies the exporter and app framing. The tests import a room credential into independent links and check that neither a TLS record nor an SFrame from one link opens on the other. Separate worker clocks exercise both ends of the room lifetime; malformed DER, damaged signatures and mismatched keys must fail. A [disposable certificate helper](tests/interop/keygen.go) uses a pinned Go builder, not a Go application runtime. Sendie maintainers own advisory tracking for these source pins. The [browser journeys](../../tests/browser/README.md) separately exercise real playout and refusal; neither suite is an independent cryptographic audit.
