---
'@cogitator-ai/types': minor
'@cogitator-ai/core': minor
'@cogitator-ai/memory': patch
'@cogitator-ai/server-shared': patch
'@cogitator-ai/app-server': patch
'@cogitator-ai/studio': patch
---

Tools can go on in the background while the run continues.

- `background` on a tool: `true` leaves the step at once, `{ afterMs }` when the call takes longer than that, a function decides by the arguments. The model reads that the call goes on and gets the result before its next turn once the tool returned.
- Works with every model. Claude Opus 4.8 and the Claude 5 models get the result as a late `tool_result`, other models as a notice marked with `lateResult`.
- Next to such a tool the model gets `wait` and `task_stop`. A run that would stop waits for its calls first, one that pauses, fails or is aborted stops them, and a durable run reports the ones lost with its process.
- Memory, compaction and the permission classifier take such a result for the words of a tool, not of the user.
