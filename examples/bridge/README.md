# Bridge Examples

The agent bridge of `@cogitator-ai/bridge` (experimental): sessions of different harnesses hand each other jobs, ask questions on the way and report back, without waiting for each other.

## Prerequisites

```bash
pnpm install && pnpm build
```

Every example but the second needs no model and no API key: they show the protocol between the sessions, the tools agents call it with, how leave for a call is decided, how a job is done in a worktree of its own, what a job is handed over with, how a recipe has a job done, reviewed and fixed, how agents debate a question, and how the bridge keeps what became of jobs and chooses an agent by it, and play every side themselves. The second runs an agent on a model: Ollama with `qwen3.5:0.8b` by default (`ollama pull qwen3.5:0.8b`), or any model named in `EXAMPLE_MODEL`.

## Examples

| #   | File                 | Description                                                                                                          |
| --- | -------------------- | -------------------------------------------------------------------------------------------------------------------- |
| 01  | `01-two-sessions.ts` | A job from hand-over to report: inbox, question and answer, a held-back repeat, verification, a push                 |
| 02  | `02-hosted-agent.ts` | An agent of the runtime takes a job through the bridge: its answer comes back as the job's report                    |
| 03  | `03-tools.ts`        | The tools `cogitator bridge mcp` serves, called the way Codex and Claude Code call them                              |
| 04  | `04-permissions.ts`  | Leave for a call: decided by the rules of the project, by the agent that handed the job over, or by the person       |
| 05  | `05-worktree.ts`     | A job in a git worktree of its own: what it changed, the checks the bridge runs, and taking the work                 |
| 06  | `06-memory.ts`       | What a job is handed over with: its context, the lines of its files, the notes of the board, and what the job taught |
| 07  | `07-recipes.ts`      | A recipe: the bridge has a job done, reviewed by an agent of another harness and fixed, and reports once             |
| 08  | `08-debate.ts`       | A debate: two agents answer each other until they agree, and a third sums it up                                      |
| 09  | `09-scoreboard.ts`   | The scoreboard: what became of each job, how each agent did with its interval, and a job handed to `auto`            |
| 10  | `10-outward.ts`      | The agents of the bridge offered to the outside: as an A2A service and as the tools of an MCP server                 |
| 11  | `11-plan.ts`         | A plan: two agents plan apart, read the plan of each other, and settle on one plan the second signs                  |
| 12  | `12-cross-test.ts`   | Cross-test two fixes with declarative regression cases, reading Git snapshots without executing candidate code       |

## Running

```bash
npx tsx examples/bridge/01-two-sessions.ts
npx tsx examples/bridge/02-hosted-agent.ts
npx tsx examples/bridge/03-tools.ts
npx tsx examples/bridge/04-permissions.ts
npx tsx examples/bridge/05-worktree.ts
npx tsx examples/bridge/06-memory.ts
npx tsx examples/bridge/07-recipes.ts
npx tsx examples/bridge/08-debate.ts
npx tsx examples/bridge/09-scoreboard.ts
npx tsx examples/bridge/10-outward.ts
npx tsx examples/bridge/11-plan.ts
npx tsx examples/bridge/12-cross-test.ts
```

The examples run their own dispatcher on a throwaway folder. For the dispatcher of your machine, which reaches Claude Code and Codex sessions in their own windows:

```bash
cogitator bridge install
cogitator bridge serve
cogitator bridge doctor
cogitator bridge log --follow
cogitator bridge asks
```
