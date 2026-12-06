# 4. Binary watch-party forwarding

**Proposed.** A future protocol version could reuse the ordinary file binary frame codec for movie content. The current implementation continues to send v3 watch chunks as protected JSON. The [browser comparison](../preview-measurements.md) found a repeatable byte saving and mixed timing results.

A new version would identify a watch transfer explicitly, bind the transfer ID to the authenticated sender and watch session, and route accepted bytes to the player’s storage sink. Preserve a separate media prompt, host-only policy, cancellation and exact-length checks. A file receipt covers delivery. The watch host waits for a separate reply after the follower opens the movie in a decoder.

Changing the meaning of an existing v3 binary frame could send a movie to an ordinary download or bypass the watch consent UI. Keep existing v3 rooms interoperable. Introduce a versioned invite/channel and require support at both ends before using the new format. A mixed-version encounter should explain how to open a compatible room before any bytes are offered.

Adoption costs another supported protocol during migration. Revisit after a prototype demonstrates correct consent and cancellation, byte accuracy, player readiness and consistent benefits across Chromium, Firefox and a real phone at two and three peers.
