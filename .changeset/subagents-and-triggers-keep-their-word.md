---
'@cogitator-ai/core': patch
'@cogitator-ai/channels': patch
---

Fix what tests of subagents, triggers and middleware found.

Security:

- A trigger secret that is an empty string in code (`process.env.SECRET ?? ''`) counts as not set and the route answers 503. Webhooks, GitHub deliveries and mail signed with an empty key used to be let in. A mail trigger without a secret answers 503 like the others
- A subagent's `MEMORY.md` that is a link no longer reaches its prompt, and a `.claude/agent-memory` that leads out of the project gives no notes and takes none
- `send_message` keeps the tools of the run's MCP servers from a subagent that names the server when the run that continues it may not use them

Lost work:

- The worktree of a subagent stays when git's settings hide its new files, and when its commits are only on its branch
- The answer of a subagent is kept when its MCP servers fail to close
- A change to a schedule file whose lock was taken over meanwhile is made again instead of overwriting the other, and does not remove the other's lock
- The subagents of a thread are not forgotten past 500 threads while one still runs

Triggers and schedules:

- A queued firing that cannot start is recorded as failed and the ones behind it go on. They used to wait forever
- A repeating task of a channel that is cancelled or paused while it runs stays so
- A trigger payload keeps an object it holds in several places

Runs:

- A background subagent still being set up when its run is aborted does not start
- `onToolInputStart`, `onToolInputDelta` and `onToolInputAvailable` fire with `security.pii` in `mask` mode too, with the real values
