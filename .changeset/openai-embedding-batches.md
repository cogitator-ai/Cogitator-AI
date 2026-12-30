---
'@cogitator-ai/memory': patch
---

`OpenAIEmbeddingService.embedBatch` splits a large batch into several requests. The API takes at most 2,048 texts and 300,000 tokens in one, so ingesting a book or a large export with OpenAI embeddings failed as a whole.
