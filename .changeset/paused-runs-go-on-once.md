---
'@cogitator-ai/core': patch
---

Paused, durable and delegated runs go on as they were left:

- Two resumes of one paused run at the same time no longer run its approved calls twice: the second fails with `RUN_NOT_PAUSED`.
- A durable run whose process dies right after a resume goes on with its paused delegate and the answers it was given, and a decision for every call no longer carries arguments over after the crash. A pause that could not be saved keeps the durable checkpoint.
- A run stopped at its budget is no longer listed as paused, a pause before the closing answer asks for it once, and a checkpoint a newer version wrote is refused from a store too.
- With `limits.maxConcurrentRuns` a delegate goes on in the slot of the run that waits for it instead of waiting until the timeout.
- Several handoffs in one step: the first counts and the model reads that the others did not happen. `maxParallelToolCalls: NaN` no longer skips the calls.
- Structured output reads a list of one in prose as a list, and a schema with an optional field under a property named `required` or `enum` is no longer sent as strict.
