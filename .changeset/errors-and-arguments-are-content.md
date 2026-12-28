---
'@cogitator-ai/core': minor
'@cogitator-ai/types': patch
---

Spans no longer carry what a tool was given and the text of errors unless content is captured: `tool.arguments`, `tool.error` and the `error` of a failed run, workflow or swarm come with `telemetry: { captureContent: true }`, or for one observer with its own `captureContent: true`. An error may quote a query or a connection string with its password. `error.type` still says what failed.
