---
'@cogitator-ai/sandbox': patch
'@cogitator-ai/types': patch
---

`*` in `allowedDomains` of the OS sandbox stands for host names: an IP address such as the metadata endpoint `169.254.169.254` goes through only when it is listed itself, else it is decided as any unknown host. List the addresses your commands call directly. `*` in `deniedDomains` covers addresses as before.
