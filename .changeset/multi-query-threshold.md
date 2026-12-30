---
"@cogitator-ai/rag": patch
---

Pass `threshold` to the multi-query retriever in `createRetriever` and forward `defaultThreshold` when a retrieve call omits `threshold`.
