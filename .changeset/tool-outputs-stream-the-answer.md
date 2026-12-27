---
'@cogitator-ai/openai-compat': patch
---

A run started without `stream` and resumed with `submitToolOutputsStream` streams its answer in `thread.message.delta` events. It came only whole, in `thread.message.completed`.
