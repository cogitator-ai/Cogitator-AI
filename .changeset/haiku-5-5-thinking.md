---
'@cogitator-ai/core': patch
---

Follow the rules of Claude Haiku 5.5: `reasoning` becomes adaptive thinking with an effort instead of a thinking budget, which the model answers with a 400, and a forced tool choice is sent as it is instead of falling back to `auto`. Without the registry, the context window of Haiku 5 and of Gemini Helium is taken as a million tokens.
