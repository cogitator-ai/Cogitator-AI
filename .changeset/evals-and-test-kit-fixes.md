---
'@cogitator-ai/evals': patch
'@cogitator-ai/test-utils': patch
---

Evals stop passing a limit on nothing: `cost()` and `tokenUsage()` are `NaN` with a `count` of 0 when no run reported usage, so `threshold('cost', 0.01)` fails instead of reading the runs as free, and `saveBaseline()` refuses to save such a figure. The same goes for a statistical metric of your own that returns no `values`. The CSV report quotes metric names, so one with a comma no longer shifts the columns, and gets an `error` column when a case errored or a metric failed.

`MockMemoryAdapter` now keeps the contract of the built-in adapters: `createThread` on an existing id keeps its entries, `addEntry` keeps `createdAt` and `type` and refuses a missing thread or an id in use, reads return copies and leave tool calls out unless asked, bad limits and filters are refused. `withTimeout()` clears its timer, so a finished test no longer holds the process open, and the memory conformance kit no longer fails a correct adapter whose ids happen to contain `4111`.
