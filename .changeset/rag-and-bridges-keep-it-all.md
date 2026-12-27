---
'@cogitator-ai/rag': patch
'@cogitator-ai/ai-sdk': patch
'@cogitator-ai/openai-compat': patch
'@cogitator-ai/studio': patch
'@cogitator-ai/core': patch
---

Keep what was lost between a document, a model and the reader

**rag**, security:

- `rag_ingest` with `allowedRoots` refuses files dressed as URLs (`x://../../secret.txt`) and symlinks reached through a folder that does not exist
- `WebLoader` no longer sends `Authorization`, `Cookie` and other custom headers on when a redirect leads to another site

**rag**, results:

- `SemanticChunker` keeps the text between two equal sentences
- `chunkOverlap` of `RecursiveChunker` works on ordinary prose and on text without separators
- A removed source is no longer found by multi-query retrieval over a local keyword index
- An emoji is not cut in half, a list inside a JSON file keeps its content, a byte order mark is dropped, a selector that matches nested elements takes their text once, and the charset of an HTML `<meta>` is used

Sources chunked by `SemanticChunker`, or by `RecursiveChunker` with an overlap, are embedded again the next time they are ingested.

**ai-sdk**: `fromAISDK` fails a stream that ends without its finish part instead of taking the text for a whole answer, cancels the model's stream when the reader stops early, and keeps the message of an error a provider sends as a plain object.

**openai-compat**:

- `usage` of a request that answers function calls, or whose server tool was declined, counts only its own model calls
- Function outputs can be sent again when the request that carried them failed
- Assistants runs honour `tool_choice: 'required'` and a named function
- `POST /v1/threads/runs` answers 400 to a message without content and leaves no thread behind, and a file over the limit is an `invalid_request_error`

**studio**: a project that changes again while it reloads leaves no old process running, failed and stopped runs show what they spent, no approval waits in a run that ended with a restart, a token with any characters works in the printed URL, and broken JSON gets a 400.

**core**: a paused run reports its cached, cache write and reasoning tokens too.
