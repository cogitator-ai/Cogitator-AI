---
'@cogitator-ai/config': patch
'@cogitator-ai/redis': patch
'@cogitator-ai/models': patch
---

Three small fixes. A `.env` line with nothing but a comment after `=` is empty now: `OPENAI_API_KEY= # put your key here` used to give the comment as the key. `lazyConnect` works for a Redis cluster, which used to connect at once whatever the option said. A `mistral` or `mixtral` model that names no provider belongs to `mistral`, not `meta`.
