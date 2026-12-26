---
'@cogitator-ai/core': patch
'@cogitator-ai/rag': patch
'@cogitator-ai/a2a': patch
'create-cogitator-app': patch
---

Requests that must stay on the public internet no longer reach IPv6 addresses that lead to private ones: 6to4 (`2002::/16`, so `2002:7f00:1::` for 127.0.0.1), Teredo, IPv4-translated (`::ffff:0:0:0/96`), local NAT64 (`64:ff9b:1::/48`) and the old site-local range (`fec0::/10`). This covers the web tools of core, the web loader of rag, a2a webhooks and the generated `fetch_url` tool, which also checks NAT64 addresses now.
