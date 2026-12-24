---
'@cogitator-ai/core': minor
---

Move the Anthropic backend to `@anthropic-ai/sdk` 1.x and the API version `2026-10-21`.

- That version refuses `temperature` and `top_p` on every model. Claude models before 4.7 still take them on `2023-06-01`, so a request that carries one goes out with that version and keeps its effect.
- The SDK now sends the key as `Authorization: Bearer`. The backend keeps sending `X-Api-Key`, which gateways and proxies in front of the API read. `providers.anthropic.headers` can replace both, and `anthropic-version` too.
- A `client` given to `anthropicCompactionSummarizer` should come from `@anthropic-ai/sdk` 1.x.
