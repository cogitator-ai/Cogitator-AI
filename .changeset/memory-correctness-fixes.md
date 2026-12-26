---
'@cogitator-ai/memory': patch
---

Fixes in what memory keeps, finds and forgets:

- Redis: a memory file withdrawn while it was being redacted got the redacted text back. Both changes are kept now, whichever comes first.
- MongoDB takes file versions back when the connection fails right after they were added, instead of reporting a failure and leaving them published. Postgres returns a failed result when it cannot get a connection for them, and drops a connection whose transaction it could not undo.
- Qdrant writes the new vector of a source before it deletes the old ones, so a failed write loses nothing.
- `SessionManager` loses no counts or status when several changes of a session come at once in one process, and does not write a new session over one it could not read.
- Compaction (`summary`, `sliding-window`, `hybrid`) and the `recent` context never start the kept history with a tool result whose call is gone. Compaction may keep an entry or two more than `keepRecent` for that.
- `InMemoryEmbeddingAdapter.keywordSearch` finds the matches of a filter below better matches it leaves out.
- `ContextBuilderConfigSchema` keeps `timeZone` and `graphContextOptions.userId`.
- Knowledge graph: `mergeNodes` deletes nothing when the target is missing or among the sources, `traverse` reaches every node within the depth, SQLite `findShortestPath` stays within the agent, names are found in any script and case, the nodes of a user are found behind those of others, and inference no longer puts Paris in Lyon because both are in France.
