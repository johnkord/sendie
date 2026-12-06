# Sendie

Sendie is a developer preview of a browser-based collaboration room: share files, chat, make a call, share a screen, or watch a video together. Room content travels directly between browsers. A small .NET server handles Discord sign-in, access control and WebRTC signaling.

## Use a room

Follow the [room walkthrough](docs/room-walkthrough.md) for your first transfer, consent prompt and receipt.

**Create → copy invite → guest opens link.** Only allow-listed Discord accounts can create rooms. Guests need the complete private link, not an account or a code to type. Keep the original host tab open. A forwarded link can admit its holder, including to live shares and retained file offers. Receiving a file still requires consent unless the recipient explicitly opts into auto-receive.

## Try the full application locally

No Azure account, Discord app, certificate installation, or signing key is needed for this demo. On a desktop with **Node 24.22.3+ (24.x), npm, .NET 10 SDK and a display**, run from the checkout root:

```sh
npm --prefix client ci
npm --prefix client run build
npm --prefix tests/browser ci
(cd tests/browser && npx --no-install playwright-core install chromium firefox)
npm --prefix tests/browser run demo
```

On a fresh Linux machine, Playwright may also need OS libraries: use `playwright-core install --with-deps chromium firefox` in the browser-test directory. The demo opens two isolated browser windows on loopback. Click **Create new session** in the signed-in window, copy the room link and paste it into the guest window. Both should say **Encrypted · joined by invite**. Try sending a file, declining a second offer and starting/stopping a call. Close a window to stop the fixture. On a headless machine use `npm --prefix tests/browser run smoke` instead.

These are the real client, API and hub. Only the host's Discord login is replaced by an ephemeral test cookie delivered over a private pipe. There is **no** test-login endpoint in the app or deployment images. [Walkthrough](docs/room-walkthrough.md) · [Browser checks, including failure cases](tests/browser/README.md)

## Operate a Sendie instance

For local development with Discord, register `http://localhost:5000/signin-discord` in **your own** Discord application. Supply `Discord__ClientId`, `Discord__ClientSecret` and `AccessControl__Admins__0` (your immutable Discord account ID) to the server process, not to Vite. See the [configuration example](deploy/server.env.example); the server reads environment variables, not an implicit `.env` file.

```sh
dotnet run --project server/Sendie.Server   # Terminal 1, port 5000
npm --prefix client run dev               # Terminal 2; open http://localhost:5173
```

An admin can allow-list other **account IDs**, not mutable usernames. The hosted [development instance](https://sendie.curlyquote.com/) is for testing; this release does not promise its availability. For your own host, follow the [deployment guide](deploy/README.md). A public endpoint must reject classical-only TLS before serving a page. Do not expose Vite, Kestrel or a weaker alternate hostname.

## What is protected

- The v3 invite pins the host browser's ephemeral certificate and carries a separate browser-only membership secret. The host introduces admitted guests to each other. Each pair establishes its own hybrid TLS 1.3 channel (`X25519MLKEM768`, ML-DSA-65 peer signatures, AES-256-GCM) inside WebRTC. SFrame protects mic, camera, screen and optional screen audio. Unsupported protection fails closed.
- There is no manual verification step. An optional matching **safety code** can be compared using another trusted channel. An invitation identifies a room and grants membership; it does not prove a human's identity. Locking and kicking control future access, not copies already delivered.
- Files do not go through the signaling server. That is **not** a promise of anonymity, zero metadata, zero disk storage, or audited security. Direct WebRTC reveals network addresses to peers. Discord account IDs in the allow-list and cookie-protection keys must persist. [Privacy and limits](docs/privacy-and-limits.md) · [Threat model](docs/threat-model.md)
- The mesh is capped at ten participants; this is not a performance guarantee. There is no bundled TURN relay. A restrictive NAT/firewall can prevent peers connecting even when the website loads. Desktop Chrome/Firefox are the automated test targets. One real iPhone ↔ PC transfer worked both ways; that does not certify all mobile media, screen capture or network combinations.

**Migration:** create new rooms. Old `/s/…` and `/v2/s/…` links are retired; no weaker fallback exists. The room protocol version is not a claim of a stable 3.0 product.

## Contributing and reporting issues

Start with the [repository atlas](docs/repo-atlas.md) for the owner and focused test for each room action. Use Node 24 and .NET 10. Run `npm --prefix client run lint`, `npm --prefix client run test:coverage`, `npm --prefix client run build`, `npm --prefix client audit`, and `dotnet test sendie.sln -c Release`. Audit the build tools too: they produce the JavaScript that browsers trust. Changes to the crypto provider also need the [pinned-source rebuild and interop tests](client/crypto/README.md). The [CI workflow](.github/workflows/ci.yml) has no deploy or signing credentials.

Report ordinary bugs with the app version, browser/OS, step and status text. Use [private security reporting](SECURITY.md) for sensitive issues. Never attach a real invitation, certificate private key, cookie, account export, or personal file.

Sendie's own code is [MIT-licensed](LICENSE). The shipped client serves `/LICENSE.txt`, `/THIRD-PARTY-NOTICES.txt` and the upstream license files for StreamSaver and the crypto provider. The server image also carries the [license for its Discord OAuth adapter](server/Sendie.Server/licenses/AspNet.Security.OAuth.Discord.txt), from the [upstream revision listed in its NuGet package](https://github.com/aspnet-contrib/AspNet.Security.OAuth.Providers/blob/e46a0ccf80fd0e336088ffc4dcd44303f5acebcd/LICENSE). Keep these with any redistributed build.
