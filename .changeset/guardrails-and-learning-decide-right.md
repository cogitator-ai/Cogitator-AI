---
'@cogitator-ai/core': patch
---

Guardrails, learning, reasoning, time travel and causal reasoning decide on what they really know:

- Guardrails: a verdict that cannot be read blocks instead of passing, a rewritten answer is offered only when it passes the filter itself, and the tool guard sees a dangerous `rm` with its flags in any order, quoted, behind `sudo` or in `bash -c`, and sensitive paths however they are written.
- Learning: candidates are compared with the current instructions as the same judge rates them, an A/B test uses a correct p-value and ends when its agent is rolled back, a repeated rollback goes further back, the critical alerts of one trace roll back once, streamed tool calls are captured, and `captureContent: false` leaves out the system prompt, demos and tool arguments too.
- Tree of Thoughts keeps the answer it found when it cannot go on from it, cancels running calls on abort and timeout, and counts what reflection costs.
- Time travel: live replays send the images of the input, keep their own instructions when a prompt version is deployed, and each finished fork is recorded. Traces hold what the model said at each step.
- Causal reasoning: `do()` on a variable with an equation, unobserved mediators and logistic equations, the frontdoor criterion and its estimate, latent variables, instruments, connections of any length, relations that would form a cycle, and plans that respect `forbidden` in their backups.
- Cost routing takes a limit of 0 as a limit.
