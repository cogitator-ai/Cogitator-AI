---
'@cogitator-ai/types': minor
'@cogitator-ai/core': minor
'@cogitator-ai/openai-compat': patch
---

Model turns can wait in OpenAI's queue for a cheaper answer: `completionWindow: '2h'` costs 30% less, `'8h'` 40% less, on a run or an agent.

- The window is per model turn. A run whose model has no windows fails with `CONFIGURATION_ERROR` before it asks, fallback models answer at once at their usual price.
- Such a run has no default timeout, and `stepMs`, `chunkMs` and `llm.retry.requestTimeout` do not hold for it. `timeouts.totalMs` does.
- Costs and budgets count the discount (`usage.discount` of a model response).
- With `durable` the answer is stored at OpenAI (`store: true`) and its id kept in the journal, so a recovered run fetches it instead of ordering it again. Everything else keeps `store: false`.
- Backends of your own offer this with `supportsCompletionWindow` and `ChatRequest.queued`.
- `openai` is now `^7.82.1`.
