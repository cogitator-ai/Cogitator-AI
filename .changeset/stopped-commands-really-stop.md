---
'@cogitator-ai/sandbox': patch
---

A command stopped for passing `maxStreamBytes` in a remote sandbox no longer keeps running when its output was read before the id of its process group.
