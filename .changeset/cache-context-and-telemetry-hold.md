---
'@cogitator-ai/core': patch
'@cogitator-ai/types': patch
---

The tool cache, context compression, the logger and the telemetry exporters hold when something around them fails:

- Tool cache: a Redis that fails no longer fails the tool, a semantic lookup finds answers of the same tool only, storing a key again evicts nothing and is counted once, `Map`, `Set` and bigint parameters get keys of their own, and changing an answer does not change the cached one.
- Context compression counts tool call arguments, falls back to its own summary when the model gives an empty one, cuts a summary to the room left, and `truncate` keeps the question when the instructions fill the window, as the other strategies do.
- The logger prints circular and bigint values, takes `LOG_LEVEL=silent`, and logs to the console while its file cannot be written.
- The OTLP exporter sends one batch at a time, waits for it on close, leaves a failing collector alone for 5 seconds and gives it 10 seconds to answer. Langfuse spans keep their times, their parent and their failure.
- `cog.close()` closes everything it opened even when one part fails to close.
