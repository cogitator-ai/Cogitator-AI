---
'@cogitator-ai/neuro-symbolic': patch
'@cogitator-ai/memory': patch
'@cogitator-ai/types': patch
---

`mergeNodes` keeps the properties of the node merged into and takes from the duplicates only those it lacks. In `neuro-symbolic` a duplicate overwrote them, in `memory` what only a duplicate knew was lost.
