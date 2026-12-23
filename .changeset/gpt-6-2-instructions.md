---
'@cogitator-ai/core': minor
'@cogitator-ai/types': patch
---

Send the system prompt of GPT-6.2 and later as `developer` messages that open the input. These models read the top-level `instructions` after the input, so the system prompt was billed in full on every request. With prompt caching on, the default for runs, the end of the agent's instructions is marked as a cache breakpoint, so runs with different input share them. Tokens OpenAI wrote to its cache are now reported as `cacheWriteTokens` and priced as such, they counted as plain input before.
