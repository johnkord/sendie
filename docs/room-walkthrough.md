# Try a Sendie room

Use non-sensitive test data. The [local two-window demo](../README.md#try-the-full-application-locally) needs no account. To test your deployed site, use normal public certificate validation and sign in as a real, allow-listed Discord account. A person without an account should be able to **join by invite**, not create a room.

1. In the host window choose **Create new session**. Keep that tab open. Copy its complete invite and open it in a signed-out browser. No code entry should appear; both peer tiles should say **Encrypted · joined by invite**. Optionally compare the matching safety code out of band.
2. Drop a test file. Decline it once, resend and accept, then open the result and compare it with the original. A browser receipt is not a promise that the recipient saved the file to durable storage. Send a chat message both ways.
3. Start a microphone and camera. Confirm that Mute silences the remote listener. Share a tab with optional audio if supported; stop sharing and check that the screen and its audio stop while the camera continues.
4. In **Watch together** try forwarding a small video, then play/pause/seek. Try local-file sync with the same file on both sides; it should not send another copy.
5. Have a guest retain a file, then switch to **Only the host can send**. Guest offers and guest-hosted watch-party forwarding stop; a late joiner should not get that file. Host files and chat still work.
6. Join a third browser and check guest-to-guest communication. Lock the room and verify a new guest is refused. Kick a guest; the old invite must stop working and the remaining guests should get a replacement. Click **Leave** on the host: capture and peer access stop locally, without waiting for the server. Old `/s/…` and `/v2/s/…` invites are not upgrades or fallbacks.

For compatibility feedback, report browser/OS, the failed step, and the status text. Use another network when assessing WAN connectivity. Never include real invite URLs, safety codes, cookies, transferred data or private screenshots in a public issue. Use [private reporting](../SECURITY.md) for security concerns.

On a phone, use **Share** to open the device's share sheet or **Copy** to copy the complete invite. **Copy diagnostic** on the room status card copies the protocol and the current observed stage. It does not contact an operator. For a browser error before the site opens, see [privacy and compatibility](privacy-and-limits.md). Run the [phone trial](phone-trial.md) to record a physical-device result.
