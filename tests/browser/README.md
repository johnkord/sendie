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

The 15 journeys cover ordinary (zero-code) admission, wrong host pin and wrong guest bearer, legacy-link rejection, allow-listed creation, three-party mesh and host loss, kick/rotation, file offers and byte-identical downloads, same-document reconnect with fresh file consent, chat, live media, watch-party sync, a three-person movie with one failed decoder, teardown, and missing worker/transform/WASM refusal. The driver checks that private invite material is not sent to the server or written to application logs, without recording its values. Keep debug tracing off. The separate native/worker tests are described in [browser crypto](../../client/crypto/README.md).

What this does **not** test: a real Discord exchange, physical device permission pickers, all mobile devices, cross-NAT connectivity, a qualified public origin, or independent crypto certification. For a deployed site, use the [operator checks](../../deploy/README.md) followed by the [user walkthrough](../../docs/room-walkthrough.md).

Run the optional Chromium [forwarding benchmark](../../docs/preview-measurements.md) with `node tests/browser/run.mjs --benchmark-forwarding` from the checkout root.
