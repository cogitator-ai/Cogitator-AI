---
'@cogitator-ai/core': minor
'@cogitator-ai/types': minor
---

`withCache` takes `scope: 'user'`, which gives each user only the answers of their own calls, told apart by the `userId` of the run. A run without one goes past the cache. The default stays a cache shared by everyone.
