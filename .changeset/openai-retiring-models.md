---
'@cogitator-ai/models': patch
---

Mark `gpt-4o`, `gpt-4o-mini`, `gpt-4.1` and `gpt-4.1-mini` as deprecated: OpenAI turns them off on 2027-01-14 and names `gpt-6-luna` as the replacement. `excludeDeprecated`, cost routing and the model lists leave them out from now on, lookups and prices work as before. A catalogue entry that is an alias of a deprecated built-in model is now deprecated as well.
