# Security policy

Report suspected vulnerabilities privately through [GitHub Security Advisories](https://github.com/johnkord/sendie/security/advisories/new). Include the affected commit or release, environment, the boundary you expected to hold, and a minimal observation using synthetic data. Please do not open a public issue with sensitive details. Do not test against another person's room, account or infrastructure.

Never send a live room URL or fragment, session cookie, Discord secret, signing key, access list, or real file contents. If an actual credential was exposed, revoke or rotate it first; removing it from Git does not undo disclosure.

The current developer preview is the supported reporting target. Legacy invitation protocols and disabled deployment approaches are not supported fallbacks. The [threat model](docs/threat-model.md) explains guest and host trust, the difference between website and peer security, and what Sendie does not promise. These are implementation goals backed by tests, not independent certification or an uptime commitment.
