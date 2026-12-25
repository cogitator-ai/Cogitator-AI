---
'@cogitator-ai/neuro-symbolic': patch
'@cogitator-ai/self-modifying': patch
---

Graph query strings read lists in parentheses: `FILTER(?p.name in ("Alice", "Bob"))` used to keep only the first value and match nothing. A single value after `in` or `notIn` counts as a list of one. The header of `formatProofTree` is a straight box again. The README of `self-modifying` shows the `payload` the default constraints check, without it `ModificationValidator` rejects every tool request.
