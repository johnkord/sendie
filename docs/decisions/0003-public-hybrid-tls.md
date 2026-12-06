# 3. Require hybrid TLS on the public Azure endpoint

**Accepted for the public Azure deployment.** The public gateway requires TLS 1.3 with X25519MLKEM768 before serving the app, provider or hub. The deployment gate must exercise both a successful hybrid handshake and rejection of a classical-only client. The browser still uses normal public certificate validation.

A classical fallback on the same or an alternate hostname would allow a visitor to receive the trusted application over a weaker connection. Older browsers may get only the browser's connection error. The operator must publish compatibility help separately from the application.

Revisit when browser support or standards change and a reviewed replacement preserves the public endpoint policy. Any change needs an explicit deployment decision and independent handshake checks. [Operator guide](../../deploy/README.md)
