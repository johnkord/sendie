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

`chrome` selects Playwright's Chromium unless `CHROME_BIN` explicitly points to a system Chrome binary. Use `PLAYWRIGHT_BROWSERS_PATH` consistently for installation and execution if overriding Playwright's cache. `FULL_APP_DIST` can point to assets extracted from the **exact gated gateway image**, without rebuilding the frontend. Run all four Chromium/Firefox pairings before a release. Tests are serial within each runner.

The journeys cover ordinary (zero-code) admission, wrong host pin and wrong guest bearer, legacy-link rejection, allow-listed creation, three-party mesh and host loss, kick/rotation, file offers and byte-identical downloads, same-document reconnect with fresh file consent, chat, live media, watch-party sync, a three-person movie with one failed decoder, teardown, and missing worker/transform/WASM refusal. `identity-recovery` forces each endpoint's first native DTLS identity setup to fail once, then requires fresh real transports, full peer authentication and two-way chat. The driver checks that private invite material is not sent to the server or written to application logs, without recording its values. Keep debug tracing off. The separate native/worker tests are described in [browser crypto](../../client/crypto/README.md).

What this does **not** test: a real Discord exchange, physical device permission pickers, all mobile devices, cross-NAT connectivity, a qualified public origin, or independent crypto certification. For a deployed site, use the [operator checks](../../deploy/README.md) followed by the [user walkthrough](../../docs/room-walkthrough.md).

Run the optional Chromium [forwarding benchmark](../../docs/preview-measurements.md) with `node tests/browser/run.mjs --benchmark-forwarding` from the checkout root.

The `late-media` journey delays the late viewer's ordered data-channel delivery independently of signaling. An active sender's media offer may arrive before invite acceptance on the other path: no receiver should be exposed early, and the viewer must still hear the protected tone after admission.
