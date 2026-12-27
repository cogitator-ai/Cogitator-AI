---
'@cogitator-ai/memory': patch
---

`PostgresGraphAdapter` gives embeddings as arrays of numbers: with `includeEmbedding` it returned pgvector's text form, such as `"[1,0,0]"`. A node without a description and an edge without a label no longer carry `null` in their place, as with SQLite.
