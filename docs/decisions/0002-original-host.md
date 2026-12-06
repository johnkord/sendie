# 2. The original host introduces members

**Accepted for v3.** Each guest pins the original host's ephemeral certificate from the invite. The host checks the membership secret and introduces other admitted members over its authenticated channel. Each pair establishes its own keys.

Letting the signaling server introduce peers would give it authority over the content roster. Electing another guest automatically would let a different tab exercise the creator's authority. The original design costs availability when the creator closes or loses the tab. A new room and invite recover that situation.

Revisit for a concrete requirement for host handover, with a reviewed delegation and revocation design, explicit user consent and mixed-version tests. [Transition review](../transition-review.md)
