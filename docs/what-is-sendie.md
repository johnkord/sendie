# Privacy and limits

**Room content:** File offers and bytes, chat, live audio/video and watch-party data travel on authenticated browser-to-browser connections, not via the HTTP/signaling service. A recipient can keep, copy or record anything they legitimately receive. A kick cannot revoke delivered data.

**Membership:** The host signs in with Discord; the service uses the immutable account ID for creation and admin authorization. A direct invite needs no guest account. Anyone who gets the complete invite can present it while the original host is available and the room accepts new members. Share it privately. The host is trusted to introduce the intended room members. An optional out-of-band safety-code comparison is available.

| Where | Data and lifetime |
|---|---|
| Signaling server | Room membership, connection IDs, session timing, SDP/ICE and the server admission token are part of setup. Room state is ephemeral and is lost on restart. The second, browser-only invite secret is not sent to this service by the client. |
| Operator's durable storage | Configured admins and allowed Discord accounts, runtime allow-list records (including who added an entry and when), and ASP.NET Data Protection keys for sign-in cookies. Backups may include this data. Control access, retention and restore procedures accordingly. |
| Browser and recipient device | The invite can remain in history, clipboard, messages or local diagnostics. Downloads, temporary browser storage and playback preferences/history may persist. Leaving ends the room connection; it does not securely erase a device. |
| External services and network | Discord sees the host login. Configured STUN servers (public Google endpoints by default) assist with address discovery. Peers can see each other's IP addresses. Operators and intermediaries can observe connection times, IPs and traffic volume; diagnostic logging depends on deployment. |

**Trust limit:** The website supplies the JavaScript. A compromised origin or endpoint can change what is sent before encryption. Hybrid key establishment does not make ordinary browser CA signatures post-quantum. Neither Sendie nor its test results imply anonymity, regulatory compliance or an independent cryptographic audit.

**Compatibility:** Use a browser that supports the required hybrid website handshake, WebRTC encoded transforms and the same-origin Wasm worker. Older devices may fail before an explanation can load. Mobile screen capture and media codecs vary. STUN-only direct connections are not guaranteed across every NAT. [User walkthrough](full-app-validation.md) · [Protocol trust boundaries](threat-model.md)
