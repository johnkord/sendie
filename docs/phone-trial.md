# Phone-to-desktop acceptance trial

**Awaiting a physical tester.** The project README records a previous bidirectional iPhone–PC transfer. Its browser versions, networks, consent, integrity checks and network-change behavior were not recorded. Desktop CI exercises room recovery and byte accuracy on loopback. The rows below need observations from physical devices.

Use two current browsers and a disposable, non-personal file on each device. Record the app commit, browser/OS versions, network class and direction. Keep each file's length and SHA-256 locally for comparison. Leave invites, IP addresses, device names, account IDs, filenames, screenshots containing room details and safety codes out of the report.

| Network and direction | Consent, exact bytes and receipt | Displayed stage and next action | Recovery |
| --- | --- | --- | --- |
| Home Wi-Fi, phone → desktop and desktop → phone | Pending | Pending | Pending |
| Phone cellular, desktop on home network, both directions | Pending | Pending | Pending |
| Authorized restrictive network, both directions | Pending | Pending | Pending |
| Switch the phone between home Wi-Fi and cellular during an offer, both directions | Pending | Pending | Pending |

1. Keep the original host tab open. On the phone try **Share**, then **Copy**, and verify both open the intended room. Note the path used and any manual steps.
2. With default consent, decline once. Check that nothing downloads. Send again, accept once, compare the downloaded bytes with the source, and check the sender receipt. Repeat with the devices reversed.
3. Watch the local status through connection, admission and an outstanding file offer. Use **Copy diagnostic** once. Its only fields are the room protocol and a fixed stage. Copying is optional.
4. Switch networks during an outstanding offer. If the same tab rejoins, confirm a new authenticated peer, exchange chat and repeat decline, accept and integrity checks. If recovery fails, record the last observed stage and the action that worked. A timeout alone does not identify the cause.
5. If the website fails before loading, record the browser's error class and whether it supports the required hybrid TLS handshake. The room card cannot appear until the website loads.

The tester owns completing these rows. Repeated direct-connect failures on authorized networks can support a separate opt-in relay proposal covering privacy, abuse limits, bandwidth cost and public TLS compatibility. A QR handoff needs evidence of a specific sharing problem and a successful on-device comparison.
