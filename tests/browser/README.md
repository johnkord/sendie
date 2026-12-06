# Full application browser tests

The runner builds the .NET 10 [fixture project](host/FixtureHost.csproj) once into private temporary output, then starts a fresh loopback server for each journey. It opens two independent browser processes and drives the **built React room**. It uses the production hub and authorization policies, ephemeral test-only cookies issued over private process pipes, synthetic data and isolated browser profiles. It never accepts live credentials or a URL to test. It does not bypass peer admission or replace WebRTC, TLS or SFrame. No helper is part of either shipping image.

Prerequisites: Node 24.22.3+ (24.x), .NET 10 SDK and the browsers below. Media and watch-party journeys also require `ffmpeg` with libvpx. On headless Linux, Firefox Web Audio needs a running audio server with a clocked output; a PulseAudio null sink is sufficient and requires no speakers. The [CI workflow](../../.github/workflows/ci.yml) shows the setup. `--open` requires a desktop display; `--launch-smoke` and automated journeys run headless.

```sh
npm --prefix client ci && npm --prefix client run build
npm --prefix tests/browser ci
(cd tests/browser && npx --no-install playwright-core install chromium firefox)
npm --prefix tests/browser run smoke          # normal, uninstrumented create → anonymous join
npm --prefix tests/browser run demo           # two real interactive windows, no Discord app needed
node tests/browser/run.mjs chrome firefox --cases=admission,mesh,wrong-pin,wrong-secret
node tests/browser/run.mjs firefox chrome     # full suite in the other direction
npm --prefix tests/browser run test:audit
```

`chrome` selects Playwright's Chromium unless `CHROME_BIN` explicitly points to a system Chrome binary. Use `PLAYWRIGHT_BROWSERS_PATH` consistently for installation and execution if overriding Playwright's cache. For local experiments, `FULL_APP_DIST` can override the built frontend. For release evidence, use [the receipt-bound image qualification command](../../deploy/README.md#qualify-an-image-pair-locally): it extracts the exact gateway assets and runs all four pairings. Tests are serial within each runner.

The journeys cover ordinary (zero-code) admission, wrong host pin and wrong guest bearer, legacy-link rejection, allow-listed creation, three-party mesh and host loss, kick/rotation, file offers and byte-identical downloads, same-document reconnect with fresh file consent, chat, live media, watch-party sync, a three-person movie with one failed decoder, teardown, and missing worker/transform/WASM refusal. `identity-recovery` forces each endpoint's first native DTLS identity setup to fail once, then requires fresh real transports, full peer authentication and two-way chat. The driver checks that private invite material is not sent to the server or written to application logs, without recording its values. Keep debug tracing off. The separate native/worker tests are described in [browser crypto](../../client/crypto/README.md).

What this does **not** test: a real Discord exchange, physical device permission pickers, all mobile devices, cross-NAT connectivity, a qualified public origin, or independent crypto certification. For a deployed site, use the [operator checks](../../deploy/README.md) followed by the [user walkthrough](../../docs/room-walkthrough.md).

Run the optional Chromium [forwarding benchmark](../../docs/preview-measurements.md) with `node tests/browser/run.mjs --benchmark-forwarding` from the checkout root.

The `late-media` journey delays the late viewer's ordered data-channel delivery independently of signaling. An active sender's media offer may arrive before invite acceptance on the other path: no receiver should be exposed early, and the viewer must still hear the protected tone after admission.

## Reviewing a room transition

When changing consent, moderation or resource ownership, pick one ordinary event that can overlap the action: a disconnect, expiry, cancellation or late reply. **If the action never succeeds, who is still waiting, who releases them, and what can they actually do next?** Then let the old completion arrive. It must not revive a retired permission or undo a newer decision.

| Arrange the overlap | Check the result on the other side | Smallest useful evidence |
|---|---|---|
| Two viewers accept a movie; one player cannot decode it. | The host stops waiting, the other viewer can play, and the failed viewer can still chat. A byte receipt alone proves none of these. | `node tests/browser/run.mjs chrome firefox --cases=watch-unplayable` |
| Host signaling drops during a kick; the old call later succeeds or fails. | Admissions stay paused. The host sees a usable recovery action, not a pending spinner or an unverified new invite. | `npm --prefix client test -- --run roomSession.test.ts` |
| A room expires before its connection leaves. | The same connection can join a fresh room immediately; delayed cleanup cannot evict its new membership. Don't call a cleanup-triggering getter to make the test pass. | `dotnet test server/Sendie.Server.Tests -c Release --filter FullyQualifiedName~LeavingAnExpiredRoomReleasesTheConnectionForANewRoom` |

For a regression, run the same observation on the base and candidate when practical. Use the real built app for user-visible claims; keep a deterministic clock or deferred reply for an exact ordering. Record which layer passed and which wasn't tested. Keep diagnostics synthetic and allowlisted; never attach raw SDP, invites, cookies, account IDs or personal files.
