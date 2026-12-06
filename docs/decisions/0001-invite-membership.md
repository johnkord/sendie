# 1. Invite membership and file consent

**Accepted for v3.** A complete private link allows its holder to request admission without a guest account or a mandatory code. Each sender offers files. The recipient can accept, decline or explicitly enable automatic receipt. Peers may compare their safety codes through a trusted channel.

We considered mandatory guest accounts, a compulsory comparison code and automatically accepting every sender's files. Accounts add identity data and exclude anonymous guests. A code adds a second interaction to every join. Automatic receipt gives the sender control of someone else's storage.

A forwarded invite can admit an unintended person. An invite alone cannot identify a human. A fresh default offer costs one prompt per recipient. Revisit if a documented use case needs verified human identity or trials identify a consent flow people cannot reliably understand. [Threat model](../threat-model.md)
