---
'@cogitator-ai/workflows': patch
'@cogitator-ai/types': patch
---

Workflows: triggers, approvals, timers and recovery do what they say

- cron triggers fire an occurrence once: a failed run, a false `condition` or a skipped one was fired again every minute, and `maxConcurrent` above 1 never let a second run start
- the trigger manager refuses a trigger it could never fire before storing it, keeps one registered with `enabled: false` quiet, and `stop()` stops event triggers too
- webhook triggers take a delivery again that they answered with 400 or 500
- a human node waits for the delegate of a delegated request, before it took the hand-over for the decision. `DELEGATED` and `isDelegation` are exported
- `FileApprovalStore` hears answers given in other processes while it polls, and its `cleanup` removes requests
- `recoverRuns()` queues the scheduled runs of a stopped process again (`queued` in its result), and resumes a run from its newest checkpoint, not from the one of an earlier pause
- a scheduled run that cannot be read no longer takes up a slot of `maxConcurrency` for good
- timeouts and waits over 24.8 days no longer end at once
- skipped subworkflows count neither as successes nor hide a failure behind them, and a race and the wait before a retry stop with the parent run
- `idempotent` runs an operation once with a slow store, and does not record a success as failed when it cannot be stored
- a circuit breaker with `halfOpenMax` below `successThreshold` can close again
- a compensation that succeeded after a retry reports no error
- `cronMatchesDate` knows `L`, `1#2` and the weekday of the time zone
- metrics keep labels with commas and colons, count runs that have labels of their own, and give histograms the configured labels
- `groupBy` groups under names like `constructor`, and baggage that is not percent-encoded no longer throws
