# @cogitator-ai/tetsu

## 0.14.29

### Patch Changes

- Updated dependencies [[`a75b42c`](https://github.com/cogitator-ai/Cogitator-AI/commit/a75b42c0ffaac36ebb2f6abd88eae77393fa6120)]:
  - @cogitator-ai/memory@0.30.1
  - @cogitator-ai/core@0.88.1

## 0.14.28

### Patch Changes

- Updated dependencies [[`d063cdd`](https://github.com/cogitator-ai/Cogitator-AI/commit/d063cdd2a90405fa0c31b1477f624fa6973fc0a5), [`a5bb540`](https://github.com/cogitator-ai/Cogitator-AI/commit/a5bb5401bc4143fe485df00117123b37f7cbf0c1), [`3b6ef5d`](https://github.com/cogitator-ai/Cogitator-AI/commit/3b6ef5da275ecec7ca7ff3bbcf7708fcf5b5d1a4), [`713b882`](https://github.com/cogitator-ai/Cogitator-AI/commit/713b882735b04e417f511559bb979c9952033c95)]:
  - @cogitator-ai/core@0.88.0
  - @cogitator-ai/types@0.96.0
  - @cogitator-ai/memory@0.30.0
  - @cogitator-ai/server-shared@0.17.14

## 0.14.27

### Patch Changes

- Updated dependencies [[`14b6c9f`](https://github.com/cogitator-ai/Cogitator-AI/commit/14b6c9fbf7ea8d7a46fb5eacaf8237d12a0c5197), [`cc12e4e`](https://github.com/cogitator-ai/Cogitator-AI/commit/cc12e4e8c4e4dc69257a5d7f78ed398adecd1ebd), [`1b53224`](https://github.com/cogitator-ai/Cogitator-AI/commit/1b53224f8650a595d8a9bc031a20d464aa19b1b7), [`0c91655`](https://github.com/cogitator-ai/Cogitator-AI/commit/0c91655f7d379dfc44ddd602e3f7d192afbbd251), [`58b68eb`](https://github.com/cogitator-ai/Cogitator-AI/commit/58b68eb806516a158e24c7a9d4b71205429379cb)]:
  - @cogitator-ai/core@0.87.0
  - @cogitator-ai/types@0.95.0
  - @cogitator-ai/memory@0.29.21
  - @cogitator-ai/server-shared@0.17.13

## 0.14.26

### Patch Changes

- Updated dependencies [[`c4f3fb5`](https://github.com/cogitator-ai/Cogitator-AI/commit/c4f3fb53e89e285a811ca2c6c2190a1276bdbdf8)]:
  - @cogitator-ai/memory@0.29.20
  - @cogitator-ai/core@0.86.9

## 0.14.25

### Patch Changes

- Updated dependencies [[`72eba70`](https://github.com/cogitator-ai/Cogitator-AI/commit/72eba7023be69a855dfce4e0efd36f29895f65df), [`64ad953`](https://github.com/cogitator-ai/Cogitator-AI/commit/64ad9530ada39c678c3bfa52f3d1287492ffe376), [`b288fd4`](https://github.com/cogitator-ai/Cogitator-AI/commit/b288fd4fa1273fc6849a807fc0448f9259313577)]:
  - @cogitator-ai/core@0.86.8
  - @cogitator-ai/types@0.94.3
  - @cogitator-ai/memory@0.29.19
  - @cogitator-ai/server-shared@0.17.12

## 0.14.24

### Patch Changes

- Updated dependencies [[`35c4ecc`](https://github.com/cogitator-ai/Cogitator-AI/commit/35c4ecc4cb878003e2de9378f49efcf95dd29567), [`db4b51b`](https://github.com/cogitator-ai/Cogitator-AI/commit/db4b51b2562fb318d4e95420c6ff8498ff6ae53b), [`c0b5c38`](https://github.com/cogitator-ai/Cogitator-AI/commit/c0b5c38507860b7ffb3472f1765d5aabbd622a5c), [`1d4b819`](https://github.com/cogitator-ai/Cogitator-AI/commit/1d4b81956f1bdab96dffa6b7aee908730f14c6d3)]:
  - @cogitator-ai/core@0.86.7
  - @cogitator-ai/types@0.94.2
  - @cogitator-ai/memory@0.29.18
  - @cogitator-ai/server-shared@0.17.11

## 0.14.23

### Patch Changes

- Updated dependencies [[`ccde838`](https://github.com/cogitator-ai/Cogitator-AI/commit/ccde838088861599aa4a0bd2989df499dc71a6fe)]:
  - @cogitator-ai/core@0.86.6
  - @cogitator-ai/types@0.94.1
  - @cogitator-ai/memory@0.29.17
  - @cogitator-ai/server-shared@0.17.10

## 0.14.22

### Patch Changes

- Updated dependencies [[`6cdcbc3`](https://github.com/cogitator-ai/Cogitator-AI/commit/6cdcbc3e993f5327e56ba9a1a05871828e835bda), [`bb7f7e3`](https://github.com/cogitator-ai/Cogitator-AI/commit/bb7f7e30b259d33ef184c6207ba69f66254aa963)]:
  - @cogitator-ai/core@0.86.5

## 0.14.21

### Patch Changes

- [#446](https://github.com/cogitator-ai/Cogitator-AI/pull/446) [`ed7cc0e`](https://github.com/cogitator-ai/Cogitator-AI/commit/ed7cc0e686dedd4e5ffa94aa4fe5a6b1518e48c6) - Servers that recover, shut down and hold their limits:

  - `GET /ready` recovers once the memory is back. A health check that never answered was reused by every later probe, so the server stayed at `503` until a restart
  - Tetsu checks the memory on `GET /ready` and answers `503` when it is down, as the other adapters do. It always answered `200`
  - Fastify closes a WebSocket that sends a message over 1 MiB, with code `1009`. It took messages of up to 100 MiB. `websocket.maxPayloadSize` sets another limit
  - Fastify shuts down at once under a client that reads a stream on a connection it keeps, where `close()` could wait over a minute
  - Express reads JSON bodies up to 1 MiB, the default of the other adapters, where it refused them over 100 kB. `bodyLimit` sets another limit. Bodies sent as `application/<anything>+json` are read too
  - `close()` of the WebSocket server of Express and Koa sends the clients away with code `1001` and cuts off one that has not left after a second. It waited for every client to leave on its own
  - A JSON-RPC request with an `id` that is not a string, a number or null is answered with `invalidRequest`. It was taken for a notification and its sender waited forever
  - Express lets pages on other origins read `Retry-After` by default

- Updated dependencies [[`ed7cc0e`](https://github.com/cogitator-ai/Cogitator-AI/commit/ed7cc0e686dedd4e5ffa94aa4fe5a6b1518e48c6)]:
  - @cogitator-ai/server-shared@0.17.9

## 0.14.20

### Patch Changes

- Updated dependencies [[`30680fc`](https://github.com/cogitator-ai/Cogitator-AI/commit/30680fcb16ffdda29ec5b661a69510d5979280e6)]:
  - @cogitator-ai/core@0.86.4

## 0.14.19

### Patch Changes

- Updated dependencies [[`20e8a6d`](https://github.com/cogitator-ai/Cogitator-AI/commit/20e8a6d4900cf9f304b418d9e7f1adc94e9dc8f0)]:
  - @cogitator-ai/types@0.94.0
  - @cogitator-ai/core@0.86.3
  - @cogitator-ai/memory@0.29.16
  - @cogitator-ai/server-shared@0.17.8

## 0.14.18

### Patch Changes

- Updated dependencies [[`c7974bf`](https://github.com/cogitator-ai/Cogitator-AI/commit/c7974bf3ded0f25b29ba0e14ccdc0140e079d65f), [`f59d679`](https://github.com/cogitator-ai/Cogitator-AI/commit/f59d6793eae31acf9b8368e56a7320c1e77b0d59), [`911b7ae`](https://github.com/cogitator-ai/Cogitator-AI/commit/911b7aeb2f8aebbf770b8e0b8b756a1aee92aa76)]:
  - @cogitator-ai/memory@0.29.15
  - @cogitator-ai/types@0.93.1
  - @cogitator-ai/core@0.86.2
  - @cogitator-ai/server-shared@0.17.7

## 0.14.17

### Patch Changes

- Updated dependencies [[`91c10e7`](https://github.com/cogitator-ai/Cogitator-AI/commit/91c10e7b7455f14467ce22798e446c59c30bd508)]:
  - @cogitator-ai/memory@0.29.14
  - @cogitator-ai/core@0.86.1

## 0.14.16

### Patch Changes

- Updated dependencies [[`c0ceee6`](https://github.com/cogitator-ai/Cogitator-AI/commit/c0ceee65bacb508fc45558c724ffd6f2664325fe)]:
  - @cogitator-ai/types@0.93.0
  - @cogitator-ai/core@0.86.0
  - @cogitator-ai/memory@0.29.13
  - @cogitator-ai/server-shared@0.17.6

## 0.14.15

### Patch Changes

- Updated dependencies []:
  - @cogitator-ai/core@0.85.1

## 0.14.14

### Patch Changes

- Updated dependencies [[`4de8de4`](https://github.com/cogitator-ai/Cogitator-AI/commit/4de8de42e4c5577db2d4b24827554331ef465c63)]:
  - @cogitator-ai/types@0.92.0
  - @cogitator-ai/core@0.85.0
  - @cogitator-ai/memory@0.29.12
  - @cogitator-ai/server-shared@0.17.5

## 0.14.13

### Patch Changes

- Updated dependencies []:
  - @cogitator-ai/core@0.84.1

## 0.14.12

### Patch Changes

- [#434](https://github.com/cogitator-ai/Cogitator-AI/pull/434) [`a798795`](https://github.com/cogitator-ai/Cogitator-AI/commit/a798795c376a4e8074e693797b57fa8fb806bc67) - Allow Tetsu 0.7 next to 0.6. New projects of `create-cogitator-app` start on 0.7.
- Updated dependencies [[`b84c910`](https://github.com/cogitator-ai/Cogitator-AI/commit/b84c91062dfb86422017593a3df5b33b191c3283), [`32249f8`](https://github.com/cogitator-ai/Cogitator-AI/commit/32249f84bedce14264511ecdd635083dcdfe5cbc), [`791cfdd`](https://github.com/cogitator-ai/Cogitator-AI/commit/791cfdd136a9a27a3e5ee9fe0db5d69a455708b0)]:
  - @cogitator-ai/core@0.84.0
  - @cogitator-ai/memory@0.29.11

## 0.14.11

### Patch Changes

- Updated dependencies [[`2bda9f0`](https://github.com/cogitator-ai/Cogitator-AI/commit/2bda9f021cdb3fda1b26c54b0d3fc66676ee7aa3)]:
  - @cogitator-ai/core@0.83.0

## 0.14.10

### Patch Changes

- Updated dependencies [[`881b9ac`](https://github.com/cogitator-ai/Cogitator-AI/commit/881b9ac4582e4d61107196a2d29ff79ebed18ba6), [`247d259`](https://github.com/cogitator-ai/Cogitator-AI/commit/247d2594452a8f5e9f0e8107f151f16f944fff73)]:
  - @cogitator-ai/core@0.82.0
  - @cogitator-ai/types@0.91.0
  - @cogitator-ai/memory@0.29.10
  - @cogitator-ai/server-shared@0.17.4

## 0.14.9

### Patch Changes

- Updated dependencies [[`1719f1e`](https://github.com/cogitator-ai/Cogitator-AI/commit/1719f1ec188aec02b29c13f03dd443a056de7b20), [`4bc0c4f`](https://github.com/cogitator-ai/Cogitator-AI/commit/4bc0c4f8281c0f379d0e46cac2edf3090f2b4ef2)]:
  - @cogitator-ai/core@0.81.0

## 0.14.8

### Patch Changes

- Updated dependencies [[`e9ed1a8`](https://github.com/cogitator-ai/Cogitator-AI/commit/e9ed1a83adfdf0ee500ccea03769635e73cf6810)]:
  - @cogitator-ai/types@0.90.0
  - @cogitator-ai/core@0.80.0
  - @cogitator-ai/memory@0.29.9
  - @cogitator-ai/server-shared@0.17.3

## 0.14.7

### Patch Changes

- Updated dependencies [[`b47d9a1`](https://github.com/cogitator-ai/Cogitator-AI/commit/b47d9a140deaceb28de7ca89f37dca87fd681db6)]:
  - @cogitator-ai/core@0.79.2

## 0.14.6

### Patch Changes

- Updated dependencies [[`91c763e`](https://github.com/cogitator-ai/Cogitator-AI/commit/91c763e98c1d0a53d41bfa202183cf8dc1e9aa11)]:
  - @cogitator-ai/server-shared@0.17.2

## 0.14.5

### Patch Changes

- Updated dependencies []:
  - @cogitator-ai/core@0.79.1
  - @cogitator-ai/memory@0.29.8

## 0.14.4

No changes in this release.

## 0.14.3

### Patch Changes

- Updated dependencies [[`2535be8`](https://github.com/cogitator-ai/Cogitator-AI/commit/2535be865cf32c6b86be122c6145aa93781b7043)]:
  - @cogitator-ai/types@0.89.1
  - @cogitator-ai/core@0.79.1
  - @cogitator-ai/memory@0.29.8
  - @cogitator-ai/server-shared@0.17.1

## 0.14.2

### Patch Changes

- Updated dependencies [[`1349034`](https://github.com/cogitator-ai/Cogitator-AI/commit/13490342cbe2bd9455589273a5cb06cc88e25885)]:
  - @cogitator-ai/core@0.79.0

## 0.14.1

### Patch Changes

- Updated dependencies [[`4483b63`](https://github.com/cogitator-ai/Cogitator-AI/commit/4483b63469c0c43b3a5f496186f56be0e512edfa)]:
  - @cogitator-ai/core@0.78.1

## 0.14.0

### Minor Changes

- [#319](https://github.com/cogitator-ai/Cogitator-AI/pull/319) [`25087c3`](https://github.com/cogitator-ai/Cogitator-AI/commit/25087c3b0cac1340a9a3a9d9823045ed0c5a580c) - AG-UI 1.0 on every server adapter, and three new kinds of stream events: data parts, run state and step resets.

  AG-UI:

  - Every adapter serves `POST /agents/:name/agui`: it takes an AG-UI `RunAgentInput` and streams the run as AG-UI events, so CopilotKit or an `@ag-ui/client` `HttpAgent` runs a Cogitator agent as it is. Next.js gets the same as `createAGUIHandler(cogitator, agent)`. The AG-UI thread is the run's memory thread, the last message (the user's) is the new turn, `state` is the run's state and `context` its brief. Auth, `authorizeThread`, `anonymous` and `deps` apply as on the other routes.
  - Text, reasoning, tool calls and results map one to one. Tool progress and data parts become activities (`ACTIVITY_SNAPSHOT`, then `ACTIVITY_DELTA` patches), state changes `STATE_DELTA`, foreground subagents and agents used as tools AG-UI subagents, workflow nodes steps.
  - A paused run ends with `RUN_FINISHED` and outcome `interrupt`, one `Interrupt` per approval or question, and the next request answers them all at once with `resume` entries. A cancelled question ends the paused run with outcome `cancelled`, as does a run a hook or middleware stopped (`stopped`, kept in the metadata).
  - `@cogitator-ai/server-shared/agui` holds it: `toAGUI()` and `AGUITranslator` turn our stream events into AG-UI events, `streamAGUIRun()` runs or resumes an agent for a request, `runAGUIConformance()` checks an adapter's route. The translation is tested with the AG-UI client's own event verifier, and `HttpAgent` against the routes. `@ag-ui/core` 1.0.3 is a new dependency of `@cogitator-ai/server-shared`.
  - Not yet: frontend tools, `MESSAGES_SNAPSHOT`, encrypted reasoning and the binary transport.

  Stream events:

  - `data`: a tool sends its client structured data with `context.data({ name, data, id?, transient? })`, which returns the part's id. A later part with the same id replaces it in place, a transient one is never kept with the message. The run reports them to `onData`, and a delegated run passes them to its stream.
  - `state-snapshot` and `state-delta`: `RunOptions.state` is the state a run starts from, a tool reads and replaces it with `context.state`, the run reports each change to `onState`, and the stream sends a snapshot first and JSON Patches (RFC 6902) after. `createJsonPatch` and `applyJsonPatch` come from `@cogitator-ai/server-shared/json-patch`, a subpath a browser bundle can import.
  - `reset-step`: with `onStepReset` on a run, a model that fails mid-answer now moves to the next of the agent's `fallbackModels` instead of failing the run, and a streamed answer that came out empty is asked again, both telling the callback to take back what the step streamed. `AgentStreamSession` sets it with `resetSteps: true` and sends `reset-step` with the step's parts and tool calls. It is off by default, since a client that does not know `reset-step` would show the failed step's text before the new one: the handlers of `@cogitator-ai/next` (for `useCogitatorChat`) and the app-server turn it on, the `/stream` routes of the HTTP adapters keep failing such a run as before.
  - `useCogitatorChat` keeps data parts in `message.data` (transient ones only reach `onData`), the state in `state` (and `onStateChange`), and takes a reset step out of the message.

  All of it is additive: a stream only carries the new events when a tool sends data or state, or a fallback model takes over mid-answer. A client that validates events with an older `StreamEventSchema` refuses the new types, so update it along with the server. The app-server's generated client knows the new events.

### Patch Changes

- Updated dependencies [[`25087c3`](https://github.com/cogitator-ai/Cogitator-AI/commit/25087c3b0cac1340a9a3a9d9823045ed0c5a580c), [`25087c3`](https://github.com/cogitator-ai/Cogitator-AI/commit/25087c3b0cac1340a9a3a9d9823045ed0c5a580c)]:
  - @cogitator-ai/server-shared@0.17.0
  - @cogitator-ai/types@0.89.0
  - @cogitator-ai/core@0.78.0
  - @cogitator-ai/memory@0.29.7

## 0.13.4

### Patch Changes

- Updated dependencies [[`ac89cec`](https://github.com/cogitator-ai/Cogitator-AI/commit/ac89cec9ea8d288afd58f7dbbe1531f8425d757a)]:
  - @cogitator-ai/core@0.77.0
  - @cogitator-ai/types@0.88.0
  - @cogitator-ai/memory@0.29.6
  - @cogitator-ai/server-shared@0.16.2

## 0.13.3

### Patch Changes

- Updated dependencies [[`e2f1c87`](https://github.com/cogitator-ai/Cogitator-AI/commit/e2f1c8793df4d1fdb06e9d8a5d0e8be984cbd2d2)]:
  - @cogitator-ai/types@0.87.0
  - @cogitator-ai/core@0.76.0
  - @cogitator-ai/memory@0.29.5
  - @cogitator-ai/server-shared@0.16.1

## 0.13.2

### Patch Changes

- Updated dependencies [[`2bb4941`](https://github.com/cogitator-ai/Cogitator-AI/commit/2bb4941dc40889458575db0893766c233dabaaaf)]:
  - @cogitator-ai/server-shared@0.16.0
  - @cogitator-ai/core@0.75.0
  - @cogitator-ai/types@0.86.0
  - @cogitator-ai/memory@0.29.4

## 0.13.1

### Patch Changes

- Updated dependencies [[`6d5d1d0`](https://github.com/cogitator-ai/Cogitator-AI/commit/6d5d1d056fc6a0a6816b497baef12ac73083660a)]:
  - @cogitator-ai/types@0.85.0
  - @cogitator-ai/core@0.74.0
  - @cogitator-ai/memory@0.29.3
  - @cogitator-ai/server-shared@0.15.1

## 0.13.0

### Minor Changes

- [#310](https://github.com/cogitator-ai/Cogitator-AI/pull/310) [`74439c2`](https://github.com/cogitator-ai/Cogitator-AI/commit/74439c22cce3f000a35a104392b6d290dbb3327d) - Triggers, routines and the inbox, experimental: a saved task on an agent or a workflow starts itself on a cron schedule, an API call or a webhook of GitHub, email or Slack, and what it comes to lands in an inbox. Every scheduler of the runtime now runs on one core.

  Every new entry point carries the `experimental_` prefix and is listed in `docs/EXPERIMENTAL_API.md`. Without `experimental_triggers` a runtime has no trigger manager and behaves as before.

  One scheduler core (types, core, channels, workflows):

  - `experimental_createCronEngine` over `cron-parser` (5 or 6 fields, `@daily` and the other presets, IANA time zones, the skipped hour of daylight saving fired at the first minute after it, the repeated hour once) and `planOccurrences` for catch-up (`latest`, `none`, `all`, with a window). `cron-parser` is an optional peer of the core, loaded on first use, `experimental_loadCronEngine()`: a trigger manager or scheduler without cron expressions never loads it.
  - `experimental_TimerClaims` and `experimental_TimerPoller`: the one claim, renew and release logic over the `TimerStore` contract, and `experimental_Scheduler` on top of it (cron, one-shot and interval entries, retries, `update` or `append` rescheduling, pause, resume, run now).
  - `getNextCronMs` and `HeartbeatScheduler` of channels, and the cron helpers, `TimerManager`, `JobScheduler` and `CronTriggerExecutor` of workflows are clients of it, with their public API and the workflow presets kept. `InMemoryTimerStore` and `FileTimerStore` moved to the core (workflows exports the same classes), and `FileTimerStore` now sees what other processes wrote and locks its file while it writes.
  - `TimerEntry` gained `trigger`, `catchUp`, `catchUpWindowMs` and `lastOccurrence`.

  Triggers and routines (types, core, config):

  - `CogitatorConfig.experimental_triggers` and `cog.experimental_triggers` (`experimental_TriggerManager`): routines (`prompt`, a target agent or workflow, `session`, `overlap` `skip`, `queue`, `parallel` or `replace`, `maxConcurrent`, `catchUp`, `owner`, `notify`) and their triggers: `cron` (with `timezone`), `api` (a bearer token the manager issues and keeps as its SHA-256, `issueToken`, `rotateToken`, or one from the environment), `webhook` (HMAC over the raw body), `github` (`X-Hub-Signature-256`, events and field filters, `ping`), `email` (Mailgun signature, Postmark and SendGrid secret) and `slack` (signature, URL verification, bot messages ignored). `maxPerHour` per trigger.
  - The routine's prompt is the task, what the event carries follows it in a `<trigger-payload untrusted="true">` block the payload cannot close, and the event is kept with the input in the session log as `metadata.trigger` (`RunOptions.inputMetadata`).
  - A firing starts one run: deliveries are deduplicated by their id in the routine store with a TTL (a GitHub delivery by a digest of its signed body, since its headers are not signed), each Mailgun signature starts one run at most, the run id is made from the trigger and the occurrence (`trg_<routine>.<trigger>.<occurrence>`, unique per trigger) and claimed, and with `durable` a second start finds the run held. Two runtimes sharing their stores start each cron occurrence once. Durable runs of routines and agent tasks a stopped process left are continued on `start()`, and every half lease after it while their lease still runs, from the runs the store keeps going on rather than the history.
  - Routine stores (routines made at run time, trigger state changed in one atomic `patchTriggerState` step, history, runs going on, claims): `experimental_InMemoryRoutineStore`, `experimental_FileRoutineStore`, `experimental_RedisRoutineStore`, `experimental_PostgresRoutineStore` (which sweeps expired claims). Saved routines name their target and take secrets as `{ env }`, and so do routines a config file or an isolated plugin sends as JSON. `experimental_fileTriggerStores()` puts routines, schedules and the inbox in `.cogitator/triggers` for a runtime and the CLI to share.
  - The inbox: `experimental_Inbox` over `experimental_InMemoryInboxStore`, `experimental_FileInboxStore`, `experimental_RedisInboxStore` or `experimental_PostgresInboxStore`, items of kind `result`, `approval`, `question` and `failure`, sinks (`experimental_webhookSink`, signed), live changes with `subscribe()`. Runs waiting for a person are answered with `respond()`, the answer claimed once in the store (`InboxItem.answeredAt`, `claimAnswer`), so archiving an item does not answer it and two answers resume a run once. An answer resumes only the run its item waits on (another run of the thread that paused since is left alone), and an answer whose run could not be taken up (an answer its question's schema refuses among them) is given back. An item a run ends with has an id made from the run, and one the inbox store could not take waits in the run's record (`ActiveRoutineRun.pendingItems`) and is written again until it is in. The inbox pages by time and id (`InboxFilter.beforeId`), the Redis inbox reads a page of an index per user and status. The `Notification` hooks hear `routine_result` and `routine_failed`.
  - Agents schedule themselves: `triggers.schedulerTools(agent)` gives an agent `schedule_task`, `list_tasks` and `cancel_task` whose tasks the manager runs on it in the thread they were given in, the description read back as data. An occurrence is skipped while the last run of its task goes on, a one-shot task is held (not fired) while its run goes on, without holding up the poll, and a run that failed makes it due again after a backoff, up to the scheduler's retries, and a task that waits for approval or an answer comes to the inbox for `respond()`.
  - Plugins register routines and triggers with `registerRoutine` and `registerTrigger`, also from an isolated process, given the permission `Routine` in their manifest, without `userId`, `owner` or a thread of their own, on agents and workflows `experimental_triggers.pluginTargets` lists. A routine's run holds a lease on the plugins.
  - New error codes `TRIGGER_NOT_FOUND` (404) and `INBOX_ITEM_ANSWERED` (409). The config package reads `experimental_triggers` from files (`TriggersConfigSchema`), the routine schemas are in types (`RoutineSchema`, `TriggerSpecSchema`).

  Channels: `experimental_channelSink` tells a routine's owner in their chat, `experimental_emailTriggerParser` reads mail for email triggers as the email channel does. The heartbeat keeps its fixed delay on the scheduler core: the next time of a repeating task counts from the end of its run (`SchedulerOptions.nextFire` is called after the occurrences fired). The heartbeat's task text is wrapped as untrusted data the agent wrote earlier, and `verifyGitHubSignature`, `verifyMailgunSignature` and `secretsEqual` are the core's.

  Workflows: `experimental_routineWorkflow` runs a workflow as a routine's target from `{ input, trigger }` (the wrapped prompt and what the manager vouches for, not the raw event), its human approvals in the inbox (one item per request, the assignee's, closed by a timeout or an escalation, `experimental_approvalItemId`) and answered through the trigger manager, nodes that finally fail in the inbox (`experimental_inboxNotifier`, `experimental_inboxDeadLetterQueue`). `DefaultTriggerManager.start()` brings back the triggers of its store, and `register()` of a trigger it brought back (same workflow, type and config) takes that one over instead of adding a duplicate, so a program that registers its triggers on every boot keeps one of each (functions of the config, such as an event trigger's `filter`, count by identity, and only the config's own `enabled` is left out of the comparison), and does not start it again, so `runImmediately` fires once per start. `JobScheduler` refuses an invalid cron expression or time zone and reports runs it could not schedule (`onError`).

  Server adapters: with `triggers` (the runtime's trigger manager) express, fastify, hono, koa, tetsu and next serve `POST /triggers/:id/fire` and `POST /triggers/:id/webhook` (the raw body handed over untouched, before the adapter's auth, up to 10 MiB) and `GET /inbox` and `PATCH /inbox/:id` (the caller's own items, `401` for a caller without a user id unless the adapter is set to `anonymous: 'allow'` explicitly, pages by `before` and `beforeId`). Next gets `createTriggerHandler` and `createInboxHandler`. Shared handlers, OpenAPI paths and a conformance suite live in server-shared.

  Studio: Inbox (live, read, archive, approve, reject, answer questions and workflow requests in the form their type asks for, also through `POST /approvals/:id`) and Schedules (start, stop, run now, pause, resume, history). The Plugins page lists the routines a plugin registered.

  CLI: `cogitator schedule list | add | rm | run | pause | resume`, `cogitator inbox [--unread] | show | read | unread | archive` and `cogitator trigger fire | token`.

  Breaking changes and migration:

  - `schedule_task` (`createSchedulerTools`) checks a cron expression with the cron engine instead of a 5-field pattern: `@daily`, 6 fields and a new `timezone` parameter are taken, and the first run of a cron task is the expression's first occurrence instead of one minute after it was scheduled. A runtime that uses it without channels or workflows needs `cron-parser` installed (`npm install cron-parser`) or a `cron` engine passed in, a cron task fails with `CONFIGURATION_ERROR` otherwise. `list_tasks` and `cancel_task` leave the schedules of routines in the same store alone. The answer of `schedule_task` may also carry `timezone`.
  - `schedule_task` schedules a task for the user of the run that called it (else `defaultUserId`): a `userId` argument other than the run's fails the tool instead of scheduling for that user. At most `maxTasks` tasks wait at once, 20 unless set (`Infinity` for no limit), and a cron task runs at most once a minute (read from its computed occurrences, presets such as `@secondly` included).
  - The message `HeartbeatScheduler` sends for a task no longer starts with `[SCHEDULED TASK]`: the description comes in a `<trigger-payload source="agent" untrusted="true">` block, and `raw.trigger` carries the event. Code that read the old text reads `raw.taskId` or `raw.trigger.text`.
  - `RunNotification.type` has two more values, `routine_result` and `routine_failed`: an exhaustive `switch` over it needs the new cases.
  - `PluginContributions` has `routines` and `PluginContext` has `registerRoutine` and `registerTrigger`: a hand-written object of either type adds them.
  - `DefaultTriggerManager.start()` returns a promise that resolves once the triggers of its store are back. Code that calls it without `await` still works.
  - `JobScheduler.registerCronJob()` and `scheduleRun()` with an invalid cron expression or time zone throw `VALIDATION_ERROR`, and a cron job whose run could not be scheduled is reported to `onError` (else logged) instead of being dropped silently.
  - `CronTriggerExecutor` keeps the latest 100 missed occurrences when more were missed, instead of the oldest.
  - `FileTimerStore` writes `timers.json` with mode 0600 under a lock file next to it.

### Patch Changes

- Updated dependencies [[`74439c2`](https://github.com/cogitator-ai/Cogitator-AI/commit/74439c22cce3f000a35a104392b6d290dbb3327d)]:
  - @cogitator-ai/types@0.84.0
  - @cogitator-ai/core@0.73.0
  - @cogitator-ai/server-shared@0.15.0
  - @cogitator-ai/memory@0.29.2

## 0.12.2

### Patch Changes

- Updated dependencies [[`7d6092d`](https://github.com/cogitator-ai/Cogitator-AI/commit/7d6092d211da63b353b138165e23d5dbae362445)]:
  - @cogitator-ai/types@0.83.0
  - @cogitator-ai/core@0.72.0
  - @cogitator-ai/memory@0.29.1
  - @cogitator-ai/server-shared@0.14.2

## 0.12.1

### Patch Changes

- Updated dependencies [[`c826f57`](https://github.com/cogitator-ai/Cogitator-AI/commit/c826f57cd32cd086717a1eb6f7b1c3857dff73b6)]:
  - @cogitator-ai/types@0.82.0
  - @cogitator-ai/core@0.71.0
  - @cogitator-ai/memory@0.29.0
  - @cogitator-ai/server-shared@0.14.1

## 0.12.0

### Minor Changes

- [#305](https://github.com/cogitator-ai/Cogitator-AI/pull/305) [`cb4a7fa`](https://github.com/cogitator-ai/Cogitator-AI/commit/cb4a7fa20594805d6bf150f680185cc07520fec0) - Durable agent runs that a crash or a deploy does not lose, queue jobs that go on from their last step, and streams a client resumes with `Last-Event-ID` in every server adapter.

  Everything is off by default: without `durable` a run keeps no checkpoint while it goes on, without `resumableStreams` an adapter streams and aborts a run on disconnect as before. No breaking changes. `ErrorCode` has new members (`RUN_LEASED`, `RUN_NOT_FOUND`, `RUN_SUSPENDED`), so a `switch` over every code with no `default` needs cases for them.

  Durable runs (core, types, config):

  - `CogitatorConfig.durable: true | { enabled?, store?, leaseMs?, owner? }`, `AgentConfig.durable` and `RunOptions.durable` (the run's wins, then the agent's). A durable run keeps a `RunCheckpoint` with `status: 'running'` after every model turn and every batch of tool calls: counters, usage and cost, the turn going on, permission mode and rules, budgets, hook and stop hook state, project instructions, the command, the messages queued on its handle, answered interrupts and delegated children. Each step writes what is new: the conversation's start once (`DurableRunRecord.base`), messages the thread's log holds as references to their entries (`RunCheckpoint.compact`), and between steps only small journal marks (`DurableRunMark`: a tool call started, returned, the queue changed). A run started from a tool call of another run is never durable on its own, its caller is.
  - `cog.recoverRuns({ agents, resume?, filter?, options? })` continues the runs a stopped process left running and returns a `RunHandle` for each (`RecoveredAgentRuns`: `resumed`, `skipped`, and `found` with `resume: false`). The conversation comes back from the checkpoint and the log, entries written after the last checkpoint are taken in (a logged model turn is not asked for again, a logged final answer ends the run), a tool call that returned keeps its result and never runs twice, one that was running gets `OUTCOME_UNKNOWN`, one that never started after a lost call gets `ABORTED_BEFORE_DISPATCH`, and queued messages are delivered. `cog.recoverRun(agent, runId, options)`, `cog.discardRun(runId)` (answers the open calls and forgets the run) and `cog.durableRuns(filter)` (with `held`) act on single runs.
  - Leases: a process holds each durable run it runs (`acquire`, `renew` at every step and a third of the way through `leaseMs`, default 60 000) as its `owner` and the instance of its `Cogitator` (`DurableRunHolder`), so neither two processes nor two live runtimes of one owner continue one run, and a runtime reserves a run before it takes its lease, so two recoveries of one run at once continue it once. Writes are fenced: `save`, `append` and `delete` succeed only for the holder of the lease. A process that lost its lease stops the run with `RUN_LEASED` before its next tool or write. A run aborted with a `CogitatorError` of code `RUN_SUSPENDED` keeps its checkpoint and lets its lease go, for another process to take at once. A run is taken from another holder only once its lease ran out: the default `owner` is unique to the runtime (host name, process id, random), and `takeoverOnRestart: true` takes back at once the runs of a restarted process with a stable owner it guarantees unique per live process (a pod name). Journal marks carry ids and a mark a retried write kept twice is read once, a retried Redis save of a base extension that already landed is taken as done, and a run handed over writes what was queued before it lets go. Every write of a durable run to its thread first confirms its lease, so a process that lost it never adds a stale answer, queued messages carry ids (two follow-ups with one text stay two), a follow-up's extra iterations survive a recovery, and a retried `discardRun()` answers the open calls once. A run takes its lease before it writes anything (a run id another run holds leaves the thread untouched), the answer entries of durable runs keep the run's usage (`metadata.runUsage`) so a recovery restores it, and forgetting or redacting entries of a thread drops its durable runs with its paused one, so forgotten text never comes back from a checkpoint. A recovery holds its lease while it waits for a run slot and drops itself when the checkpoint moved on meanwhile, a recovery that never starts lets the run go, a new thread the store creates belongs to the run's agent and user, and messages queued before a run's first checkpoint go with that checkpoint. A checkpoint is forgotten only for an end the run reached itself, never after an error of the store, a lost lease or a recovery that gave up, and a recovered run hears at its stop about the background agents it lost, also after a second stop of its process (they stay in its checkpoints until reported). Tool calls the run's budget charged are journaled (`DurableRunMark` of kind `charged`) and answers keep the budget state (`metadata.runBudget`), so a recovery charges what the lost step spent, and `discardRun()` lets its lease go and stops renewing it. Leases count epochs (`DurableRunLease.epoch`, `acquire()` answers the epoch or false): a takeover writes a fence entry, log entries of durable runs name their epoch (`metadata.durableEpoch`), and recovery, history and the context builder drop an older epoch's entry that landed after a newer one began (`withoutStaleDurableEntries` and `DURABLE_FENCE` in `@cogitator-ai/memory`). A tool starts once what its budget charged is written, a discard that lost its run writes nothing and fails with `RUN_LEASED`, and the Redis heartbeat renews the expiry of every key of the run, its thread index too. A run forgets its checkpoint only once it reached an end of its own (`finish()` of the keeper): a configuration error or a recovery that gave up keeps it. Fences are also kept in the thread's metadata (one `durableFence.<runId>` key per run, `durableFencesOf()`, so two runs fenced at once keep both), a new lease epoch is always above the epoch its thread fenced (`acquire({ above })`, so a run id used again stays visible), so a reader that only reads conversation entries still drops a late write, a recovered answer keeps its finish reason (`RunCheckpoint.finishReason`: `truncated`, `blocked`), and a background agent that ended before the run read it stays in checkpoints with how it ended. A tool whose run was aborted while its charge was being written does not start, a hand-over or a lost lease records no session spend (the recovery does, once), a follow-up replayed from the journal lets the model call the same tool again, a recovery whose lease could not be taken back stops renewing it, and a run that could not forget its checkpoint lets its lease go.
  - Store failures: a failed write is tried again (`storeRetries`, default 3, with a growing pause). A store that keeps failing suspends the run with `RUN_SUSPENDED` and its last checkpoint kept, never deleted, or with `onStoreError: 'continue'` the run goes on without checkpoints.
  - Checkpoints stay small: a checkpoint after every model turn (the final answer included), tool calls kept by their place in the messages (`compact.calls`), and without a memory log only the new messages added to the base (`DurableRunRecord.baseFrom`). Answers a recovery wrote for the calls of a lost step are found again in the log by a later recovery, never written twice. Background subagents a run had going (`RunCheckpoint.background`) are reported to the recovered run as failed with an unknown outcome in `task_output`, `send_message` and the stop notice. `resume()` refuses a checkpoint of a run left running (use `recoverRun()`). A queued message the run delivered is journaled with what it added (`DurableRunMark` of kind `delivered`), an answer whose stop had not settled runs its stop processing again on recovery (`RunCheckpoint.stopping`), the closing turn at `maxIterations` is kept (`RunCheckpoint.closingTurn`), and a process that lost its lease writes nothing more to the thread and runs no `afterRun` hooks. The config package reads `durable.onStoreError` and `durable.storeRetries`.
  - Stores implement `DurableRunStore`: `InMemoryDurableRunStore` (the default without memory), `ThreadDurableRunStore` (the default with a memory adapter, one `durableRuns` map in the run's thread metadata that a finished run leaves empty, one process at a time since a memory adapter cannot lock) and `RedisDurableRunStore` (atomic leases, each checkpoint with its base, journal and indexes in one script, runs indexed per thread, keys under `{cogitator}:durable-runs` that expire `ttl` after the last write, 7 days by default, any number of processes, `@cogitator-ai/redis` clients and ioredis).
  - `RunOptions.runId` names a run (`RUN_LEASED` when a durable run with that id is kept). Entries of durable runs carry `metadata.durableRun`. The config package reads `durable` (`DurableRunsConfigSchema`).

  Workers:

  - `WorkerConfig.durable` runs agent jobs as durable runs named after the job (`job:<jobId>`, `durableJobRunId()`): the attempt after a crash or a shutdown, on any worker, recovers the run and goes on from its last step instead of running the job again. The pool's own Cogitator keeps the runs in its Redis, a Cogitator you pass needs a shared store. Job ids a run id cannot hold (slashes, spaces, other scripts, more than 190 characters) are named by their hash (`job:sha256-<hex>`). On `stop()` and `forceStop()` the pool aborts durable runs with `RUN_SUSPENDED`, so they hand over at once, and a job BullMQ hands on while its run is still held waits for the lease to run out (`moveToDelayed`) instead of using up an attempt. `processAgentJob(payload, runtime, { durable: true })` for processors called directly.

  Resumable streams (server-shared, express, fastify, hono, koa, tetsu, next):

  - Every adapter takes `resumableStreams?: boolean | { store?, maxEvents?, retentionMs?, maxStreams?, detachedTimeoutMs? }`. With it on, every SSE event of `/agents/:name/stream` and `/agents/:name/resume/stream` carries an `id` (`<streamId>:<seq>`), a client that disconnects no longer stops the run, and the same route with `Last-Event-ID` (or `?lastEventId=`) replays what the client missed and follows the run to its end. Only the user who started a stream may reconnect (`404 STREAM_NOT_FOUND` otherwise, also for an unknown or expired stream), a reconnect behind the kept events gets an `error` event `STREAM_RESUME_GAP` telling the client to fetch the thread, and a run nobody follows for `detachedTimeoutMs` (5 minutes) is stopped and ends with `STREAM_ABORTED`. Events live in a pluggable `StreamReplayStore` (`InMemoryStreamReplayStore` by default, bounded by `maxEvents`, `retentionMs` and `maxStreams`), a shared store with pub/sub lets a reconnect land on any process.
  - server-shared: `ResumableStreams`, `StreamReplayStore`, `InMemoryStreamReplayStore`, event id helpers (`formatStreamEventId`, `parseStreamEventId`, `lastEventIdOf`), `encodeSSE(data, id?)`, OpenAPI docs of `Last-Event-ID` (`SwaggerConfig.resumableStreams`), and conformance cases for resumable streams with a reconnect step (`ConformanceCase.reconnect`, `conformanceReconnectRequest`, `parseSseFrames`). Stream writers of every adapter take an optional event id in `send(event, id?)`.
  - next: `createChatHandler` and `createResumeHandler({ stream: true })` take `resumableStreams` (a reconnect resends the request body, `beforeRun` identifies the caller). `useCogitatorChat` reconnects a stream that drops mid-run with `Last-Event-ID` and continues the message in place (`reconnect: { attempts, delayMs }`, on by default, only effective when the server sends ids, `false` turns it off), and its SSE parser reads `id:` lines per the SSE spec.
  - Cancel and caller binding: `DELETE /agents/:name/stream/:streamId` (Next: `DELETE` on the handler route with `?streamId=`) stops the run of a stream on whatever process runs it, which ends with `STREAM_CANCELLED`, and `useCogitatorChat` sends it on `stop()`, `reload()` and every interrupt. A stream is bound to the whole identity `auth` established (user id, roles, permissions, metadata), or to the key of the `owner` option, and reconnects and cancels also ask `authorizeThread` about the stream's thread (`403 THREAD_FORBIDDEN`). Prefer the `Last-Event-ID` header over `?lastEventId=`, which lands in URLs and logs.
  - A stream whose run goes on is never evicted: a new one past `maxStreams` is refused with `503 STREAM_LIMIT_REACHED`. The `until` option (and Fastify's `onClose`) stops the runs of resumable streams when the server shuts down. Followers detect lost events by sequence number (`STREAM_RESUME_GAP`), a slow reader holds at most `maxEvents` events and catches up from the store, the clients of the process that runs a stream get its last event even when the store fails, and `useCogitatorChat` reports a stream that keeps ending before `finish` as an error once its reconnects run out.
  - Next: a reconnect or cancel reads no body and runs neither `beforeRun` nor `deps`, the stream is bound to `resumableStreams.owner(req)`, required next to `beforeRun`. `StreamReplayStore.create` answers `false` when it has no room without evicting a running stream, and stores implement `cancel` and `onCancel`. Conformance: `runConformanceCase` and `sendConformanceRequest` drive a case and its follow-ups (`followUps`), with cases for live tail, disconnect, cancel, owner binding, `authorizeThread` and the stream limit.
  - A Next run whose thread `beforeRun` sets is bound to that thread for reconnects and cancels, a client that cancels the response body lets its stream go so the run can count as detached, Fastify stops resumable runs in `preClose` so closing no longer waits on clients that still read (Express, Hono and Koa: abort `until` before `server.close()`), and a stream the store created but could not open no longer holds a `maxStreams` slot.
  - A resumable stream hands an event to the clients of the run's process only once the store kept it, so a reconnect with any id a client got finds it, also on another process and with a slow store.
  - `useCogitatorChat` takes a stream as complete once `finish` or `error` arrived, so a connection that drops before `[DONE]` no longer reconnects or ends in an error.
  - Express, Fastify and Koa notice a client that left while the route was still awaiting (a slow stream store, the `deps` hook): its resumable stream lets go so the run counts as detached, and other streams and runs stop as they should.
  - The Express CORS middleware allows `Last-Event-ID` in preflights by default, so a client on another origin can reconnect to a resumable stream. `CORS_ALLOWED_HEADERS` from `@cogitator-ai/server-shared` lists every header a client of the API sends, for CORS middleware of your own.
  - With a shared stream store, a run counts its detached time from the last client that left on any instance (`detachedAt` of the store record, stamped with the new `now` clock), so a client that came and went on another instance no longer lets the run stop early.
  - `useCogitatorChat` cancels the run of a resumable stream it handed over with `interrupt` or `rollback` when the request that took over is refused, instead of only aborting its fetch.
  - WebSocket transports keep their own frame protocol and are not resumable: use SSE for runs a client must be able to rejoin.

### Patch Changes

- Updated dependencies [[`cb4a7fa`](https://github.com/cogitator-ai/Cogitator-AI/commit/cb4a7fa20594805d6bf150f680185cc07520fec0)]:
  - @cogitator-ai/types@0.81.0
  - @cogitator-ai/core@0.70.0
  - @cogitator-ai/memory@0.28.0
  - @cogitator-ai/server-shared@0.14.0

## 0.11.4

### Patch Changes

- Updated dependencies [[`904f784`](https://github.com/cogitator-ai/Cogitator-AI/commit/904f784cf78c8690e79ae51947920ef4bb836ae4)]:
  - @cogitator-ai/types@0.80.0
  - @cogitator-ai/core@0.69.0
  - @cogitator-ai/memory@0.27.1
  - @cogitator-ai/server-shared@0.13.3

## 0.11.3

### Patch Changes

- Updated dependencies [[`132e94f`](https://github.com/cogitator-ai/Cogitator-AI/commit/132e94f60407232b20ab06d608241460f3fb5a9e)]:
  - @cogitator-ai/memory@0.27.0
  - @cogitator-ai/types@0.79.0
  - @cogitator-ai/core@0.68.1
  - @cogitator-ai/server-shared@0.13.2

## 0.11.2

### Patch Changes

- Updated dependencies [[`773cb9e`](https://github.com/cogitator-ai/Cogitator-AI/commit/773cb9e8f9d943f60bc3387ac3fbc0c9ebb4c130)]:
  - @cogitator-ai/types@0.78.0
  - @cogitator-ai/core@0.68.0
  - @cogitator-ai/memory@0.26.7
  - @cogitator-ai/server-shared@0.13.1

## 0.11.1

### Patch Changes

- [#297](https://github.com/cogitator-ai/Cogitator-AI/pull/297) [`6a4a312`](https://github.com/cogitator-ai/Cogitator-AI/commit/6a4a31247f2eb58eea32d32438187b8ae0ad648c) - Run the hooks of Claude Code's `settings.json` at points of every run, and read a workspace's `AGENTS.md` and `CLAUDE.md` into the agent's system prompt.

  Both are off by default: without `hooks` and `instructions.projectFiles` a run does what it did before. The breaking changes concern middleware written against `afterRun`.

  Breaking:

  - `afterRun` is now called for every run that ends: completed, paused and failed (an abort among them), not only for completed runs. `RunEndEvent` is `FinishedRunEnd | FailedRunEnd`: `event.status` is `completed` or `paused` with `event.result`, or `failed` with `event.error` and no result. Migration: a hook that keeps memory in shape or reads the result starts with `if (event.status !== 'completed') return` and reads `event.result` after it. The built-in extraction, compaction and memory upkeep do exactly that. An error an `afterRun` hook throws was already logged rather than failing the run, and still is.
  - `beforeRun` may return `{ context }` (it returned nothing before), so code that calls a middleware's `beforeRun` itself and types its result as `void` adjusts.
  - `PermissionDecider` has a new value, `hook`, for decisions a `PreToolUse` or `PermissionRequest` hook (or a `beforeToolCall` or `decideApproval` middleware) made: a `switch` over `decidedBy` handles it.

  New:

  - `CogitatorConfig.hooks: { hooks?, settings?, promptModel?, mcp?, allowedHttpHookUrls?, httpHookAllowedEnvVars?, maxOutputBytes?, onHookRun? }`. `hooks` takes the `hooks` of a settings file in code, `settings: true` (or `{ root, userDirs, managedDirs, layers, trusted }`) reads them from the files the permission rules come from: managed, user, project and local, `.claude/` and `.cogitator/`. A project's own files run only for a trusted project: `trusted: true` trusts the `root` the options name (the process's working directory without one), `trustedRoots` lists more roots, `permissions.settings.trusted: true` trusts its own root, so a cloned repository does not run its hooks on your machine and a server does not run the hooks of every workspace it serves. Hooks of every layer add up, a handler in several files runs once, `disableAllHooks` and `allowManagedHooksOnly` work as in Claude Code (neither touches the hooks given in code), a managed `allowedHttpHookUrls` or `httpHookAllowedEnvVars` is a ceiling the other layers only narrow, files are read again once they change.
  - Events: `SessionStart` and `SessionEnd` (a run is a session), `UserPromptSubmit`, `PreToolUse`, `PermissionRequest`, `PostToolUse`, `PostToolUseFailure`, `PostToolBatch`, `SubagentStart` and `SubagentStop` (for runs started from another run's tool call), `PreCompact`, `PostCompact`, `PreModelSwitch` (a handoff to an agent on another model), `Stop` and `Notification`. Matchers are Claude Code's (exact names, `|` lists, regular expressions), tool events match the tool's name, its MCP name and the Claude Code names that cover it (`Bash` for `run_command`), and a handler's `if` takes one permission rule.
  - Handlers: `command` (the event's JSON on stdin and never on the command line, exec form with `args` or `/bin/sh -c`, the project root as working directory, `CLAUDE_PROJECT_DIR` and `COGITATOR_PROJECT_DIR` set, the process environment without `OTEL_*`, a process group of its own killed at the `timeout`, on abort and when a background process it left holds its output, stdout and stderr read up to `maxOutputBytes`, `async`, `hooks.env: 'inherit' | { allow }` to pass only some variables), `http` (a POST to its URL only, redirects not followed, `allowedHttpHookUrls`, header variables only from `allowedEnvVars`), `prompt` (a model asked for `{ ok, reason }`, schema checked, its cost in the run's usage) and `mcp_tool` (through `hooks.mcp`, skipped with a warning without it). Exit code 2 blocks with stderr as the reason, other codes let the action go on (valid JSON on stdout still decides, and `HookRunRecord.outcome` is `error`), `onFailure: 'block'` turns a failure into a block, and the JSON output fields (`continue`, `stopReason`, `systemMessage`, `decision`, `reason`, `hookSpecificOutput` with `permissionDecision`, `updatedInput`, `additionalContext`, `updatedToolOutput`, the `PermissionRequest` `decision`) mean what they mean in Claude Code.
  - `PreToolUse` runs for each call right before it starts, after the earlier calls of the step, and before the permission rules: `deny` refuses, `ask` asks, `allow` skips the prompt only the mode or the tool would show (in `dontAsk` and `auto` mode too, without the classifier), while deny and ask rules and the asks that guard a deny rule still apply, `defer` pauses the run and the hook runs again on resume, `updatedInput` is checked against the schema and decided by the rules, and a paused call keeps those arguments in the checkpoint (`turn.changed`, `turn.admitted`): an approval holds for exactly them. A hook that matches a call by Claude Code's tool name (`Bash`, `Read`, `Write`, `Edit`, `Glob`, `Grep`, `LS`, `WebFetch`, `WebSearch`, `Agent`, one each) gets `tool_name` and `tool_input` in Claude Code's shape and its `updatedInput` is read back. `PermissionRequest` `updatedInput` applies without a permissions config too. `UserPromptSubmit` does not run in subagents, `stop_hook_active` holds until the next user message. A `PermissionRequest` prompt hook that answers `ok: false` declines. Each `hooksMiddleware()` keeps its own run state, so the runtime's hooks and an agent's run side by side. Host file tools map `file_path` against the working directory, absolute paths stay absolute. Only calls that start count against the tool call budget, and the step's results reach `PostToolBatch` after a resume as they were (`turn.results`). A stop asked in `beforeModel`, `wrapModelCall` or `afterModel` ends the run before the model call or the answer's tool calls. The thread's access is checked before `SessionStart` hooks run, `continue: false` of a `PermissionRequest` or `PreModelSwitch` hook stops the run, an MCP or prompt hook whose caller ignores the signal times out all the same, an approved call that paused for its own question keeps its approval, a stop starts no further call of the step (they answer `Not started: the run was stopped`), the `Stop` hooks' state survives a pause (`RunCheckpoint.stopHooks`), and `PostToolBatch` sees the arguments calls ran with. A file whose text repeats another's still brings its own imports. A stop also reaches calls that waited for their turn, context added in `beforeModel` goes with that call, a prompt hook that refuses the input is still counted in the usage `onRunError` gets and in the session's spending, and a resumed run keeps the instructions' size limit. `PermissionRequest` answers an approval before `onApproval`. Both are logged with `decidedBy: 'hook'`. Every handler run is saved to the thread as a `custom` entry `{ kind: 'hook', ... }` and reported to `onHookRun` (`HookRunRecord`). The docs list the differences from Claude Code.
  - New middleware hooks, which the hooks are built on: `startRun`, `beforeToolCall`, `decideApproval`, `afterToolBatch`, `beforeStop`, `beforeCompaction`, `afterCompaction`, `beforeModelSwitch` and `onNotification`, and `{ context }` from `beforeRun`. `RunMiddlewareContext` gets `parentRunId`, `permissionMode`, `addContext(text)` (a system message for the next model call, saved to the thread), `stop(reason)` (the run completes with `result.stopped: { reason, middleware }`) and `logEvent(event, note)`. The compactions of `context` and `memory.compaction` ask `beforeCompaction` first. With `beforeToolCall` middleware a step's calls are decided as they start, context added before a pause is kept in `RunCheckpoint.context`, and `PostToolBatch` after a resume sees the whole step.
  - `CogitatorConfig.instructions.projectFiles: true | { files?, rules?, nested?, maxImportDepth?, allowImportsFrom?, maxChars? }` reads `AGENTS.md`, `CLAUDE.md`, `.claude/CLAUDE.md` and `CLAUDE.local.md` from the workspace root down to its `cwd` into the system prompt, each file once, with `@path` imports (relative to the file, at most 4 hops, cycles stopped, inside the workspace unless `allowImportsFrom` allows a directory), the rules of `.claude/rules/` (with `paths` frontmatter they join the conversation once a tool reads or edits a matching file, as do the files of deeper directories) and a 32 000 character limit with a notice of what was cut. Binary files are skipped and block tags inside a file are taken apart. `RunResult.instructions` and `RunCheckpoint.instructions` list the files (`LoadedInstructionFile`), and the thread's log gets a `custom` entry `{ kind: 'instructions', files }`.
  - `@cogitator-ai/config` reads `hooks` (without the MCP caller and `onHookRun`) and `instructions` from config files. `@cogitator-ai/server-shared` carries `RunResult.stopped` in run answers, stream `finish` events and the OpenAPI document, the Fastify and Tetsu schemas keep it.
  - `@cogitator-ai/core` exports `hooksMiddleware`, `loadHookSettings`, `readHookSettings`, `compileMatcher`, `readStdout`, `STOP_HOOK_CONTINUATION_CAP`, `ruleMatchesCall`, `claudeToolOf`, `trustsProject`, `ProjectInstructionsLoader`, `instructionPathsIn` and the instruction defaults. `@cogitator-ai/types` adds `HooksConfig`, `HookSettings`, `HookMatcherGroup`, `HookHandlerConfig` and its four handler types, `HookEventName`, `HOOK_EVENTS`, `HookRunRecord`, `HookMcpCaller`, `HookSettingsOptions`, `InstructionsConfig`, `ProjectInstructionsOptions`, `LoadedInstructionFile` and the events of the new middleware hooks.

- Updated dependencies [[`6a4a312`](https://github.com/cogitator-ai/Cogitator-AI/commit/6a4a31247f2eb58eea32d32438187b8ae0ad648c)]:
  - @cogitator-ai/types@0.77.0
  - @cogitator-ai/core@0.67.0
  - @cogitator-ai/server-shared@0.13.0
  - @cogitator-ai/memory@0.26.6

## 0.11.0

### Minor Changes

- [#295](https://github.com/cogitator-ai/Cogitator-AI/pull/295) [`cd16fff`](https://github.com/cogitator-ai/Cogitator-AI/commit/cd16fff8ebadaf53b013371877a47a4546817e3b) - Decide tool calls by rules before anyone is asked, run agents in permission modes from plan to bypass, keep an audit log of every decision, and give sessions budgets that pause a run instead of failing it.

  Nothing in a run changes until you set `permissions` (on the runtime, an agent or a run) or `budget`: a call asks exactly when its tool needs approval, as before, no decision is logged, and an approval's `updatedArguments` is ignored with a warning. The few changes outside runs are listed under Breaking.

  Breaking:

  - `InterruptKind` is now `'approval' | 'input' | 'plan' | 'budget'`, and the `kind` of `PendingInterrupt` on the wire (`interrupt-required`, the JSON answer of a paused run) can be `plan` or `budget`. A client or a `switch` over the kind that knew only `approval` and `input` handles the new kinds or ignores them: they come only from runs that use plan mode or budgets.
  - The `allowed-tools` of a `SKILL.md` is split at commas too, and never inside parentheses, so `Bash(git status *), Read` reads as two rules. Before, `Read, Grep` read as `Read,` and `Grep`.
  - `read_file`, `list_files`, `glob` and `grep` of `workspaceTools()` now declare `annotations: { readOnlyHint: true }`, which an MCP server exporting them advertises.
  - `serveAgents()` and `agentTools()` of `@cogitator-ai/mcp` register `<agent>_resume` for every agent, not only for agents with a tool that needs approval: rules of the runtime can make any call ask. A client listing the tools sees one more per agent.
  - `RunHandle.permissionMode` and `setPermissionMode()` are optional in the interface, so code that builds its own `RunHandle` keeps compiling. `cogitator.start()` returns a handle that has both.

  New:

  - Permission rules in the grammar of Claude Code's `permissions` settings, `allow`, `ask` and `deny` lists of `Tool` or `Tool(specifier)`: `Bash(git push *)` (and `Bash(git push:*)`), `Edit(src/**)`, `Read(//etc/**)`, `Read(~/.ssh/**)`, `mcp__github__*`, `WebFetch(domain:example.com)`, `Agent(Explore)`, `send_email(to:*@example.com)` in deny and ask rules, globs of tool names in deny and ask rules. Claude Code's names map onto Cogitator's tools by what they touch, a tool's own name works as it is, and the names without a counterpart (`MultiEdit`, `NotebookRead`...) match nothing with a warning. The docs list the differences from Claude Code.
  - Command lines are tokenized as a POSIX shell reads them (quotes, escapes, line continuations, redirections glued to words) and rules match each command's argument vector. An allow needs every command of the line fully understood (no substitutions, expansions, here-documents, subshells, control flow, programs that run other code, `git` global options or `find -exec`), covered by an allow rule, without unsafe variables (`exec`'s `env` too), with its working directory and the files it writes inside the workspace. A deny or ask rule matches every command the line may run, wrappers (`sudo`, `env`, `nice`, `timeout`, `xargs`, `exec`...) taken off, programs by base name, `sh -c` and `eval` read again and `git` without its global options. Globs and brace expansion, interpreters given code (`python3 -c`, `node -e`, `awk`...), `busybox`, `xargs` and anything left open are not understood, ANSI-C strings are decoded and program names compared without case on macOS and Windows. A line the parser does not fully understand asks when a `Bash` deny or ask rule or a `Read`/`Edit` deny rule could apply, also under a bare `Bash` allow, and is refused in the modes that never ask (`bypassPermissions`, `dontAsk`). Shell rules are best effort, the docs say what they cover and recommend a sandbox for a guarantee. `Read` rules count every word of a command as a file it may read (`paste x`, `dd if=x`, `git show HEAD:x`) and refuse recursive readers (`grep -r`, `rg`, `tar`) over a directory a denied path may lie in, `Edit` rules check the files commands write (`tee`, `cp`, `sed -i`, redirections), and `grep`, `glob` and `list_files` leave out the files a `Read` deny covers (`ToolPermissionsView.canRead()`). Path rules use gitignore patterns, compare the path with `..` resolved and with symlinks followed (an allow needs both to match, a deny either), refuse backslashes used as separators and compare Windows paths as `/c/...`. A deny of any layer wins, then ask, then allow, and a bare deny also takes the tool out of the model's tool list.
  - `ToolConfig.access: { kind: 'read' | 'edit' | 'command' | 'fetch' | 'search' | 'agent', paths?, subtree?, command?, cwd?, env?, url?, agent? }` says what a call touches, so `Read(...)`, `Edit(...)` and `Bash(...)` rules and the modes cover tools of your own. The workspace tools (their paths resolved against the workspace they are bound to), `exec`, the `file_*` tools and `agentAsTool()` declare it, `restrictFileTools()` and `withParsedArguments()` keep it. `ToolConfig.mcp: { server, tool }` names the MCP tool behind a tool, which `@cogitator-ai/mcp` sets, so `mcp__<server>__<tool>` rules match whatever `namePrefix` the tool got.
  - Layers, highest first: `managed` (`managed-settings.json` and `managed-settings.d/*.json` in Cogitator's and Claude Code's system directories), `session` (rules in code, "always allow" answers for the session, the `allowed-tools` of active skills), `local` (`.claude/settings.local.json`, `.cogitator/settings.local.json`), `project` (`.claude/settings.json`, `.cogitator/settings.json`) and `user` (`~/.cogitator/settings.json`, `~/.claude/settings.json`). `permissions.settings: true` (or `{ root, userDirs, managedDirs, layers, trusted }`) reads the files, again once one changes, skipping broken files and entries with a warning. As in Claude Code a project or local file cannot set `defaultMode` to `auto` or `bypassPermissions`, `disableBypassPermissionsMode` and `disableAutoMode` work from any file, `allowManagedPermissionRulesOnly` in a managed file makes its rules the only ones, and `trusted: false` ignores what an untrusted project grants (the allow rules, extra directories and mode of its project and local files). The `allowed-tools` of skills found in the workspace count only with `trusted: true`.
  - Modes: `default` (an edit asks unless an allow rule covers it), `acceptEdits` (edits inside the workspace and `mkdir`, `touch`, `mv`, `cp` on workspace paths, their options read exactly, run without asking), `dontAsk` (what would ask is refused), `plan` (only the runtime's read-only tools and read-only commands with options known to only read run, never what an MCP server claims, switching a run into it offers `exit_plan_mode`, the model presents its plan with the `exit_plan_mode` tool, the run pauses with an interrupt of kind `plan` holding the plan in `details.plan`, and an answer `{ approved: true, mode? }` (`default`, `acceptEdits` or `dontAsk`, the modes that ask less are the host's to set) carries it out, `{ approved: false, feedback? }` keeps planning), `auto` (a classifier decides each call that would ask, `permissions.classifier: { model, instructions?, timeout?, transcriptMessages? }` or your own `{ classify }`, with its reason in the log, an ask rule still asks and a failing classifier falls back to asking, the classifier reads the arguments escaped and never the tool results, and arguments too long to read whole ask) and `bypassPermissions` (every call runs but what a deny rule refuses, only for isolated environments). The mode comes from the run, the paused run, the agent, the runtime or the settings, and `RunHandle.setPermissionMode()` switches it while the run goes on (`RunHandle.permissionMode` reads it).
  - `resolvePermission(tool, args, context)` is the one decision behind the run loop, `invokeTool()` and `agentAsTool()`, whose inner run gets the caller's mode and session rules (`ToolContext.permissions`). A handoff the rules refuse does not hand over, after one that runs the rules of the agent the run went on as apply, and `invokeTool(tool, args, { agent })` applies the agent's. A refused call answers the model with `Permission denied: <reason>` and `errorCode: 'PERMISSION_DENIED'`. A request that asks carries `reason`, `rule`, `suggestedRule` and `mode`. Every decision, the automatic ones too, is saved to the thread as an `approval` entry (`{ toolCallId, toolName, decision, reason, decidedBy, mode, rule?, updatedArguments?, remembered? }`) and reported to `RunOptions.onPermissionDecision`, and `invokeTool()` returns it in `result.permission`.
  - With permissions set up, an approval may answer `{ approved: true, updatedArguments }`: the call runs with them once they pass the tool's schema and the rules again, and a `defaultDecision` never changes the arguments of the calls it answers. `{ approved: true, remember: true | { rule?, layer? } }` saves an allow rule ("always allow") to `permissions.rememberIn` (default `local`, the session without settings files): only the suggested rule or the exact call, and only to a layer of `permissions.rememberLayers` (default `session` and `local`). File layers are written to `.cogitator/settings.local.json`, `.cogitator/settings.json` or `~/.cogitator/settings.json`. A paused run keeps its mode, its own rules and the rules allowed for the session in `checkpoint.permissions`, and the calls the rules refused in `checkpoint.turn.denied`: resume it with the same or a newer version. A resume decides the calls the rules, the mode or the classifier allowed again under its own mode and rules (`checkpoint.turn.automatic`), and holds the calls a person approved to its deny rules and mode. A `cd`, `pushd`, `popd` or `builtin cd` followed by more commands makes the rest of the line not understood (a directory change is never followed), rules match the arguments as the tool's schema reads them, and plan mode takes `git` commands as read-only only in a trusted workspace (`permissions.settings.trusted: true`), `git diff`, `git show` and `git log -p` only with `--no-ext-diff --no-textconv`, and of `git branch`, `tag`, `remote`, `stash` and `worktree` only the listing forms. Arguments a `wrapToolCall` middleware changes a call to are decided again after it (a deny wins, an ask asks again, `checkpoint.turn.changed`), a handoff into a workspace whose settings disable the current mode falls back to `default`, and the run limits of a parent count what its delegates spent. Path rules compare names in NFC and without case where the file system ignores it (probed once per workspace root, `ignoreCase` and `pathsIgnoreCase()` to decide it yourself), every call of a turn is decided again right before it runs, so a mode switched mid-turn stops the later calls, a budget the host passes to `resume()` also wins over a lifted limit, and a tool call counts against `maxToolCalls` only once its tool starts. A command that touches a whole directory (`rm -r`, `rmdir`, `chmod -R`, `chown -R`, `chgrp -R`, `cp -r`, `mv`, `find`, `grep -r`, `rg`, `ag`, `du`, `ls -R`, `tar`, `zip -r`, `unzip`, `rsync`, `scp`) has everything inside it as its target, a recursive reader without a path reads the working directory, the options of these commands are read exactly so a value is never taken for a directory, and an unknown option makes the command not understood. `ToolAccess.subtree` lets a tool say the same (`file_delete` and `file_list` with `recursive: true`). A resume budget changes only the limits it names, and the model calls of the `auto` classifier count in the run's usage, cost, budgets and cost routing. Plan mode reads commands from a strict list with their options and operands (`printf -v` and a `date` that sets the clock are not read-only), and a builtin that changes the shell state (`export`, `set`, `alias`, `read`, `printf -v`, a bare assignment...) in a line of several commands makes the line not understood in every mode. A call is decided again once it holds its locks, right before its tool starts, the tool call allowance (the run's and its callers') is checked again then, what the memory upkeep after a run spends counts in its budgets and the session's spending, and a forced `toolChoice` naming a tool a bare deny hides is not forced. `grep`, `glob` and `list_files` withhold files a `Read` ask rule covers too and say how many (`withheld`), a shell read over a directory with such a file inside asks, agent budgets go by the agent's `id`, else its name, so a new instance of the agent keeps its spending, records keyed by agent names and other user strings have no prototype, and a person's approval holds through the final check right before a call runs in `dontAsk` mode. `invokeTool()` decides a call again right before its tool starts, `agentAsTool()` passes the caller's rules with the root and working directory their path patterns start from (`ToolPermissionsView.inherited`, `RunOptions.permissions.inherited`), and runs of one thread at the same time in one process share one live count of the session's spending. Arguments an approval of changed arguments gives go through the guardrails' tool call filter again, agent snapshots keep inherited rules, the `auto` classifier is not asked twice for one call, and rules a person allowed for a session apply to its next runs without permissions of their own. `~` and `~/` read as the home directory in commands and command patterns (`~user` is not understood), wrappers and `env` are unwrapped to a fixed point so their order never hides an assignment, MCP tools always carry their origin (`server: ''` for a nameless server) so their annotations are never trusted, the budget is checked before each call of the `auto` classifier, and `invokeTool()` reports the final decision in `result.permission`. A budget the host passes to `resume()` wins over a raised limit, and settings drop-in directories are watched for new files. `cp`/`mv` destinations are checked per source, inline variable assignments must be safe in every mode, too many paths on a line ask, `restrictFileTools()` checks paths where the wrapper reads them, budgets on agents anywhere down a handoff chain keep the session's spending, and a spending record memory refused is not lost to a staler one.
  - Session budgets: `budget: { session: { maxCostUsd, maxTokens, maxToolCalls }, agent, warnAt, onWarning }` on the runtime or a run, and `AgentConfig.budget`. A run that reaches a limit pauses with an interrupt of kind `budget` (`details: { scope, metric, used, limit }`) before its next model call or tool turn, and `{ action: 'stop' }` ends the run with `result.budgetStop`. Raising a limit is the host's decision: resume with a higher `budget`, or set `budget.allowRaise: true` to let an answer `{ action: 'continue', limit }` raise it (for the session when it is a session or agent limit) or `{ action: 'continue' }` go past it for the run. A session is a thread. A paused run keeps its own budgets in `checkpoint.budget.limits`, an agent's own `budget` keeps the session's spending too, and what an agent run through `agentAsTool()` spends (money, tokens and tool calls, its calls refused once the caller's tool call budget is spent) is charged to the caller's session. Runs of one thread that end at the same time add up their spending instead of overwriting it. With `limits.onExceeded: 'interrupt'` the cost routing check before a run pauses it too. The spending is kept in the thread's metadata (`budget`, without memory in the process) and returned as `result.sessionSpend`. `RunOptions.onBudgetWarning` hears warnings past `warnAt` (default 0.8).
  - `limits.onExceeded: 'interrupt'` makes `limits.maxTokensPerRun` and the cost routing budgets pause the run the same way, scopes `run`, `hour` and `day`, instead of failing it with `RUN_TOKEN_LIMIT_EXCEEDED` or `BUDGET_EXCEEDED`, which stays the default.
  - `InterruptRequest` takes `kind: 'plan'` and `details`, and `RunInterrupt.details` carries them. `AgentConfig.permissions` and `budget` travel in `serialize()`, not in the agent wire format: the receiving side decides what its tools may do.
  - `@cogitator-ai/core` exports `resolvePermission`, `PermissionRuleSet`, `suggestRule`, `ruleAllowsCall`, `parseRule`, `parseCommandLine`, `matchesCommandPattern`, `compilePathPattern`, `pathsIgnoreCase`, `readAllowed`, `rememberableRules`, `loadPermissionSettings`, `addAllowRule`, `rememberFile`, `modelClassifier`, `parseClassification`, `EXIT_PLAN_MODE`, `BUDGET_RESPONSE_SCHEMA`, `BUDGET_STOP_SCHEMA` and `SESSION_BUDGET_KEY`. `@cogitator-ai/types` adds `PermissionMode`, `PermissionsConfig`, `PermissionOptions`, `PermissionDecision`, `PermissionDecisionEvent`, `PermissionRuleRef`, `PermissionLayerSettings`, `InheritedPermissionRules`, `PermissionClassifier`, `ToolAccess`, `ToolMcpOrigin`, `ToolPermissionsView`, `ToolApprovalRemember`, `SessionBudgetConfig`, `BudgetLimits`, `BudgetUsage`, `BudgetWarning`, `SessionSpend`, `BudgetResponse` and `PlanResponse`.
  - Server adapters: `approval-required` approvals and paused answers carry `reason`, `rule` (the rule text, never the file it came from), `suggestedRule` and `mode`, interrupts carry `details`, and resume decisions take `updatedArguments` and `remember` (the Fastify and Tetsu schemas no longer drop them). The OpenAPI document and the conformance suite describe them. `useCogitatorChat` of `@cogitator-ai/next` gets `approveAlways()`, and `resume()` of both hooks sends `remember` and `updatedArguments`.
  - `@cogitator-ai/config` reads `permissions`, `budget` and `limits.onExceeded` from config files.
  - Channels: the approval prompt says why a call asks, an "always" reply (`approvals.alwaysWords`, default `always` and `всегда`) or the new "Always allow" button (`cogitator:always`) approves with `remember: true` when the request suggests a rule, and a plan question shows the plan.
  - Cogitator Studio shows why an approval asks and its rule, and offers "Always allow" with the rule it saves. `@cogitator-ai/a2a` carries `updatedArguments` and `remember` in approval answers, the reason in the status text and the plan of a plan question, and `@cogitator-ai/mcp` adds the reason to the elicitation and sets `tool.mcp` on imported tools (the new `server` option, else the name the server reports). `allowRemember: true` in its server options offers an `always` choice and `remember` on `<agent>_resume`, off by default so the client model cannot grant itself standing permissions.

### Patch Changes

- Updated dependencies [[`cd16fff`](https://github.com/cogitator-ai/Cogitator-AI/commit/cd16fff8ebadaf53b013371877a47a4546817e3b)]:
  - @cogitator-ai/types@0.76.0
  - @cogitator-ai/core@0.66.0
  - @cogitator-ai/server-shared@0.12.0
  - @cogitator-ai/memory@0.26.5

## 0.10.0

### Minor Changes

- [#294](https://github.com/cogitator-ai/Cogitator-AI/pull/294) [`812796a`](https://github.com/cogitator-ai/Cogitator-AI/commit/812796a9f00163c8827be14a650dc3f59f89d941) - Run safe tool calls together and keep writes of one file apart, give the application a richer tool result than the model reads, see tool calls while the model writes them, and give each stage of a run its own deadline.

  Breaking:

  - `parallelToolCalls: true` no longer runs every call of a step at once with `Promise.all`. Only calls that are concurrency-safe run together, in a pool of `maxParallelToolCalls` (10 by default), and a call that is not safe waits for every call before it, runs alone, then the rest go on. A tool that declares nothing is not safe, so a step of such tools now runs one call after another. To keep calls running side by side, mark their tools `isConcurrencySafe: true`, or `annotations: { readOnlyHint: true }` as MCP describes a read-only tool. Without `parallelToolCalls` nothing changes: every call runs after the one before it.
  - A Docker-sandboxed call that runs out of time now fails with `errorCode: 'TOOL_TIMEOUT'` and the error `Tool "<name>" timed out in the Docker sandbox after <n>ms`, as a WASM one already did, instead of returning `{ stdout, stderr, exitCode, timedOut: true, ... }` as its result. Code that read `result.timedOut` checks `errorCode === 'TOOL_TIMEOUT'` instead.

  New:

  - `tool({ isConcurrencySafe })` takes `true`, `false` or a check of the call's arguments (one that throws says no), and defaults to `annotations.readOnlyHint`, so MCP tools a server marks read-only are safe. Results reach the model in call order however the calls ran. After a call that asks a question (`context.interrupt()`) no further call of the step starts, the others run once the answer came. An abort answers the calls it kept from starting with `Aborted before dispatch`, and steering messages land after the whole step. A call scheduled as safe is checked again with the arguments a `wrapToolCall` middleware left: when they are not safe, it waits for the running calls of the step and runs alone, the calls after it wait (`StepGate`). A paused run keeps `parallelToolCalls`, `maxParallelToolCalls` and its own `timeouts` in `checkpoint.toolExecution` (optional, the checkpoint stays `version: 1`), and `resume()` reuses them unless its options set them, a kept `timeouts.totalMs` arming the deadline again unless the resume passes `timeouts.totalMs` or `timeout`.
  - `tool({ lockKeys: (args, context) => keys })` names what a call changes. Calls whose keys meet never run at the same time, in this run or any other run of the process, and go one after another in the order they asked, without ever waiting on each other. A safe tool with lock keys writes different files together and one file in order. `fileLockKey(path)` is `file:` and the file's real path, symlinks followed, also for a file not created yet. A lock key function that throws fails its call with `Could not tell what the call changes`, and a call whose run aborts while it waits gives up its place. Keys are let go only once the tool's own promise settles, also after `TOOL_TIMEOUT` or an abort: the run gets the timeout at once, the file stays locked until the tool really stops. Keys are re-entrant along the call lineage, so a nested run or `invokeTool()` started from a tool takes a key that tool holds without waiting. Time waiting for a key or for the step does not count toward `toolMs` or the tool's `timeout`, the run's `totalMs` still runs.
  - Built-in tools say how they run: `read_file`, `list_files`, `glob` and `grep` of `workspaceTools()` and `file_read`, `file_list` and `file_exists` are concurrency-safe, `write_file`, `edit_file`, `file_write` and `file_delete` lock the real path of the file they change. An absolute path inside the workspace root gets the same key as the relative one. `restrictFileTools()` keeps these fields, the lock keys getting the path it resolved.
  - `toolOutput({ content, details?, presentation? })` splits a result by reader: the model reads `content` (any JSON value or a `toolContent()` result), `onToolResult` gets `details` and `presentation` too (`ToolResult.details`, `ToolResult.presentation`), and memory keeps them in the metadata of the call's `tool_result` entry (`metadata.details`, `metadata.presentation`) while its `toolResults` keep only what the model read. `cog.invokeTool()` splits the result the same way, and so do the boundaries outside a run: `toAISDKTool()` of `@cogitator-ai/ai-sdk` without an invoker returns the whole `toolOutput()` result to the AI SDK application while its `toModelOutput` (`experimental_toToolResultContent` on ai@4) gives the model only `content`, and the OpenAI and Gemini realtime sessions of `@cogitator-ai/voice` send the model only `content` of a `RealtimeTool` that returns one. `toolOutputContent(value)` reads what a model sees of any result.
  - `tool({ presentation })` tells a client how to show a call without the tool's code, `{ label, icon?, detail? }` or a function of the arguments, used when the result carries none, failed calls too. The workspace tools present themselves as Read file, Write file, Edit file, List files, Find files, Search files and Run command, with the path, pattern or command as the detail.
  - `context.update({ content?, details?, presentation? })` reports what a running tool has so far: `onToolUpdate` of the run (with `callId` and `name`) and `onUpdate` of `invokeTool()` get it, nothing of it reaches the model or memory, and an update after the tool returned or after its run was aborted is dropped. Two calls that hold keys and, through tools they run, wait for each other's fail fast: the call that would close the circle gets `errorCode: 'TOOL_LOCK_CYCLE'` (new `ErrorCode.TOOL_LOCK_CYCLE`, 409, `LockCycleError` and `LockOwner` exported from core). A call's arguments are read by its schema once, for the safety check, the lock keys, the presentation and the tool, which all get the value the schema made, typed as its output (`ToolCallCheck<TParams>`, `ToolPresenter<TParams>`). A key is taken again without waiting only while the call that holds it still does, and a call aborted while it works out its keys never runs. A tool's `outputSchema` describes the `content` of a `toolOutput()` result (`ToolOutputContent<TResult>`), so an MCP server checks and sends `content` as `structuredContent`, while `execute` keeps the type it returns. The schema no longer widens the result type `execute` returns: a tool whose schema is wider than what its `execute` is inferred to return (a `z.record()` schema for an object literal) annotates the return type of `execute`.
  - Tool calls stream while the model writes them. The OpenAI-compatible backends (Azure OpenAI, OpenRouter and other servers through them), OpenAI Responses, Anthropic and Bedrock stream a call's id and name, then the pieces of its JSON arguments, in `ChatStreamChunk.delta.toolInput`, and an `end` part once the call is complete: Anthropic at `content_block_stop`, Responses at `function_call_arguments.done`, Bedrock at `contentBlockStop`, OpenAI-compatible servers when the next call starts and the previous one's arguments already read as a complete JSON object, else at a finish that may run tools (not at the token limit), so a call whose pieces a server mixes with another's loses none of them. The OpenAI-compatible backends keep the first non-empty id and name of a call. Gemini and Ollama get whole calls, each reported at once when it arrives. Streamed runs report them to `onToolInputStart`, `onToolInputDelta`, `onToolInputAvailable` and `onToolInputAbandoned`, and to the tool's own `onInputStart`, `onInputDelta`, `onInputAvailable` and `onInputAbandoned` hooks, named as in the AI SDK. Available fires as soon as a call is complete, and a call that never had argument text (an empty Anthropic input) gets its arguments as one delta, `{}`, before it. Every call `onToolInputStart` reported ends in `onToolCall` or in abandoned, with `reason: 'incomplete'` when its arguments never came complete (a turn cut at the token limit, failed or aborted) or `'discarded'` when the turn kept no such call (an `afterModel` middleware dropped it or gave it another tool, a turn that may not call tools, a turn cut at the token limit after the call was complete). Callbacks and hooks that throw are logged, the turn goes on. The hooks are read for each model turn, so after a handoff the tools of the new agent get them. A run whose middleware holds the stream (output guardrails) gets no input events, and a run streamed only for tool input keeps structured output repair, which is skipped only when text streamed to `onToken` or `onReasoning`.
  - `timeouts: { totalMs, stepMs, chunkMs, toolMs }` on `RunOptions` and `AgentConfig`, the run's fields over the agent's field by field, all off unless set. `totalMs` bounds the whole run (`RUN_TIMEOUT`, over `timeout`), `stepMs` one model call with its retries and fallback models (the new `RUN_STEP_TIMEOUT`, 504), `chunkMs` a streamed call without a chunk for that long (the new `RUN_CHUNK_TIMEOUT`, 504, not retried), and `toolMs` the calls of tools without a `timeout` of their own: such a call fails with `Tool "<name>" timed out after <n>ms` and `errorCode: 'TOOL_TIMEOUT'`, the model reads why and the run goes on. `ToolResult.errorCode` is new, and spans record it as `error.type`. The agent's `timeouts` travel in `serialize()` and the agent wire format. Unlike `llm.retry.requestTimeout`, which retries one attempt, a stage timeout ends the run.
  - `@cogitator-ai/core` exports `toolOutput`, `isToolOutputResult`, `isConcurrencySafe`, `scheduleToolCalls`, `DEFAULT_MAX_PARALLEL_TOOL_CALLS`, `KeyedLock`, `StepGate`, `toolLocks`, `fileLockKey` and `toolOutputContent`. `@cogitator-ai/types` adds `ToolOutputResult`, `ToolPresentation`, `ToolProgress`, `ToolUpdate`, `ToolInputStart`, `ToolInputDelta`, `ToolInputAvailable`, `ToolInputAbandoned`, `ToolInputStreamPart` (with `start`, `delta` and `end` parts), `RunCheckpoint.toolExecution`, `RunTimeouts`, `isToolOutputResult()` and `toolOutputContent()`.
  - The streaming protocol of the server adapters gets a `tool-update` event (`toolCallId`, `content?`, `details?`, `presentation?`) between a call's `tool-call-end` and its `tool-result`, and `tool-result` carries `details` and `presentation`. In a streamed run `tool-call-start`, `tool-call-delta` and `tool-call-end` now follow the model as it writes the call, the end coming as soon as the call is complete so calls do not interleave unless the provider mixes their pieces, and a run whose stream is held back sends the three at once right before the call runs, as before. A call that will never run gets a `tool-result` with the new `dropped: true` and `reason` (`'incomplete'` or `'discarded'`), after a `tool-call-end` with the new `dropped: true` when its end had not gone out, and the stream session drops, when it completes or fails, every call it announced that never came to run (calls that run or wait for approval are kept). A dropped call a middleware then gives another tool under the same id is announced again with a new `tool-call-start`, and a streamed call that runs with other arguments (an `afterModel` middleware changed them under the same id and name) gets a `tool-update` with the new `arguments` right after its end, which `useCogitatorChat` puts in place of the streamed ones before it reports the call to `onToolCall` again. A client that does not know `dropped` sees such a call as a call with an empty result. `@cogitator-ai/server-shared` adds `createToolUpdateEvent()`, `createToolDroppedEvent()`, the `dropped` argument of `createToolCallEndEvent()`, `ToolUpdateEvent`, `ToolUpdateEventSchema`, `ToolPresentationSchema` and the `dropped` and `reason` fields of `ToolCallEndEventSchema` and `ToolResultEventSchema`, and the OpenAPI document lists them. The Next.js and Tetsu stream handlers pass the new callbacks through, `onToolInputAbandoned` included. `useCogitatorChat` of `@cogitator-ai/next` never adds a dropped call to a message, removes a call whose result says `dropped` and calls the new `onToolCallDropped(toolCallId)` (`onToolCall` may have reported it before), and its `onToolResult` carries `details` and `presentation`.
  - `MockLLMBackend` of `@cogitator-ai/test-utils` takes `toolInput` in its stream chunks, so custom code that reads tool input is testable without a model.
  - Cogitator Studio shows a tool call by its presentation label and detail, its latest progress while it runs, and its details in a block of their own.

### Patch Changes

- Updated dependencies [[`812796a`](https://github.com/cogitator-ai/Cogitator-AI/commit/812796a9f00163c8827be14a650dc3f59f89d941)]:
  - @cogitator-ai/types@0.75.0
  - @cogitator-ai/core@0.65.0
  - @cogitator-ai/server-shared@0.11.0
  - @cogitator-ai/memory@0.26.4

## 0.9.0

### Minor Changes

- [#293](https://github.com/cogitator-ai/Cogitator-AI/pull/293) [`2da3c07`](https://github.com/cogitator-ai/Cogitator-AI/commit/2da3c07a7409c6785d3dfdac276fa94f5ed8f9f8) - Steer a run while it goes on, choose what a second message does to a busy thread, pause a run on a question a tool asks, and cancel a run without losing what it showed or did.

  Behavior changes, none of which needs a code change:

  - An aborted run (its `signal`, its timeout, `handle.abort()` or a newer run that interrupts it) now leaves more in its thread: the text it already streamed as an assistant message with `metadata.interrupted: true`, the results of tool calls that finished before the abort, and `Aborted before dispatch` for the calls it never started. Before, it left only its `interrupt` entry. A tool that ignores the signal still runs on, its late result is never written.
  - History read from memory now answers a tool call left without a result (a crash, an abort while the tool ran) with `The run stopped before this tool call returned: outcome unknown, verify before retrying`, instead of dropping the call from the assistant message. The model learns the call may have run. The log is not rewritten. Code that sends `history` of its own is not affected.
  - A paused run's `output` is the text of its last assistant message. For a pause on approvals this is what it always was.

  New:

  - `cog.start(agent, options)` returns a `RunHandle`: `steer(message)` adds a user message after the current step's tool calls (none is skipped) and wakes an agent about to stop, `followUp(message)` runs once the agent would stop (with a fresh `maxIterations`), `inject(message)` adds context to the next model call without waking the agent (one left at the end is saved to the thread), `abort(reason?)` stops the run and returns what it did not deliver, and `result` is what `run()` returns. `queue: { steering, followUp }` takes queued messages `'one-at-a-time'` (default) or `'all'` at once. Delivered messages are saved as `message` entries with `metadata.queued`, so a later run reads them as history, and a run that pauses returns the rest in `result.undelivered`. `run()` is unchanged.
  - `multitaskStrategy` (`RunOptions`, or `CogitatorConfig` for every run) says what a run does when another run of the runtime goes on in its thread, with the names of LangGraph's `multitask_strategy`: `enqueue` waits, `reject` fails with `THREAD_BUSY` (409), `interrupt` aborts the running one (it fails with `RUN_INTERRUPTED`, 409), `rollback` interrupts it and runs on a branch from where it started, so the thread goes on as if it never happened. Unset, runs of one thread go on side by side as before. A run started from a tool call of the run going on is never held back, other runs of the same trace follow the strategy.
  - Tools pause a run to ask a person with `context.interrupt({ reason, message, responseSchema, expiresAt })`. The run returns `status: 'paused'` with the question in `result.interrupts` (`id`, `kind: 'input'`, `reason`, `message`, `responseSchema` as JSON Schema, `expiresAt`, `toolCallId`, `toolName`), and `cog.resume(agent, thread, { responses: { [id]: answer } })` checks the answer against the schema and runs the tool again, where `interrupt()` returns it, parsed by a Zod schema. A wrong answer fails the resume with `INTERRUPT_ANSWER_INVALID` (400, `details.interruptId`), one after `expiresAt` with `INTERRUPT_EXPIRED` (410), and the run still waits. Finished calls of the same step keep their results. The pause and the resume are logged as `interrupt` entries (`status: 'paused' | 'resumed'`).
  - The run result wire format (`toAgentWireRunResult`) keeps `interrupts`, and `AgentRunPausedError` says when a workflow node or a swarm turn paused on questions instead of approvals.
  - Tool calls of a step run one after another, and the step stops at the first question: the calls after it run once the answer came. With `parallelToolCalls: true` the other calls run before the answer. Calls that finished keep their results, the checkpoint lists them in `turn.completed`, and a handoff among them hands over once the resumed step is done. A resume that leaves a question unanswered pauses on it again as it was asked, its tool not run again and its `expiresAt` unchanged. Answers are checked with the tool's Zod schema (refinements included) while the process that asked keeps it, else with the stored JSON Schema of the schema's input side.
  - A run with a `multitaskStrategy` is refused with `THREAD_ACCESS_DENIED` before it touches another user's run going on in the thread. A follow-up or steering message starts a new task, so its first tool call is never taken for a duplicate. `handle.abort()` is final: what it returns was never delivered or saved, also when it comes after the last model turn.
  - Queued messages pass the run's `beforeRun` input checks (PII in `block` mode, prompt injection, input guardrails, your own hooks) before they reach the model or the thread, injected messages saved at the end too. A refused message is dropped and listed in `handle.refused` with its error (`onRefusedMessage` in the options of `start()`), the run goes on.
  - A question that expired without an answer no longer holds the run: a resume answers its tool call with `Nobody answered "<message>" before it expired`, so other questions of the step can be answered alone. Calls of a step that never ran get "Not started" when the user moves on. A run whose signal aborted already, and a run of another user on a thread whose run has not written anything yet, change nothing on the thread.
  - `saveInterruptedReply: false` keeps an aborted run from saving its streamed text, and the voice runner uses it, so an interrupted voice turn keeps only what the caller heard, as before.
  - Resume a checkpoint with the same or a newer version: from this release the turn of a pause on a question lists all its calls, the finished ones in `turn.completed`, and an older version would run those again. The checkpoint stays `version: 1`.
  - `multitaskStrategy` is part of the config schema, so `defineConfig()` and `cogitator.yml` keep it.
  - Approvals are interrupts of `kind: 'approval'` keyed by tool call id: `result.interrupts` lists them, and `responses` decides them as `decisions` does. `decisions`, `defaultDecision` and `pendingApprovals` work as before. `RunCheckpoint` stays `version: 1` with optional `interrupts` and `iterationLimit`, older checkpoints resume as they did.
  - `@cogitator-ai/core` exports `ABORTED_BEFORE_DISPATCH`, `OUTCOME_UNKNOWN`, `repairUnansweredToolCalls()`, `APPROVAL_RESPONSE_SCHEMA` and `isToolInterrupt()` (rethrow it from a `wrapToolCall` middleware that catches tool errors). `@cogitator-ai/types` adds `RunHandle`, `StartOptions`, `QueuedRunMessage`, `MultitaskStrategy`, `RunInterrupt`, `InterruptRequest`, `ToolContext.interrupt` and the error codes `THREAD_BUSY`, `RUN_INTERRUPTED` and `INTERRUPT_EXPIRED`.
  - Server adapters (Express, Fastify, Hono, Koa, Tetsu, Next.js) take `multitaskStrategy` in run, stream and WebSocket run requests and `responses` in resume requests. A paused run that waits on questions of its tools carries them in `interrupts` of the JSON answer, the `finish` event and the WebSocket `complete` event, and its stream sends the new `interrupt-required` event instead of `approval-required`. `@cogitator-ai/server-shared` adds `runRequestRunOptions()`, `MULTITASK_STRATEGIES`, `createInterruptRequiredEvent()`, `toPendingInterrupts()`, `PendingInterrupt` and their schemas, and the OpenAPI document lists the new fields. `useCogitatorChat` keeps `pendingInterrupts`, calls `onInterruptRequired`, and resumes with `resume({ responses })`. With `multitaskStrategy: 'enqueue'` or `'reject'` it no longer aborts the request in flight when a new message is sent, and a refused message shows as an error without touching the running answer. Swarm routes ignore `multitaskStrategy` in every adapter. A stream refused or interrupted this way answers `200` with an `error` event carrying the code, the JSON routes `409` (`410` for `INTERRUPT_EXPIRED`).
  - The Gateway's `queueMode` takes the run strategies too: `enqueue` (the same as `sequential`), `reject` (a message for a busy thread runs nothing, reaches the new `message:rejected` hook, is never handed back to its channel, and makes `injectMessage` reject) and `rollback` (as `interrupt`, then the new message is answered on a branch from where the stopped answer started). Every gateway run names the strategy its queue mode stands for, so the runtime's `multitaskStrategy` never contradicts the queue (`parallel` names none). `sequential`, `parallel`, `interrupt` and `collect` work as before. Cogitator Studio labels pauses on questions and their answers in the thread tree.
  - Pauses on questions of tools never resume without answers anywhere. `pendingQuestions(result)` lists them, and `AgentRunPausedError` carries them in `interrupts`. A workflow `agentNode` fails with it, also with an approval store or `approvals: false`, where it used to resume without an answer forever. Swarm turns and queued workflow jobs fail the same way, and `JobQueue.resumeAgentJob` takes `responses`. The Gateway asks the question in the chat and takes the user's next message as the answer, and the voice runner says it and takes the caller's next turn. A2A tasks wait in `input-required` with an `interrupt-request` part and take the answer back (`A2AClient.answerQuestions()`). MCP servers ask through elicitation. The OpenAI-compatible APIs, Studio and delegated `agentAsTool` runs end with an error that names the questions, and the AI SDK provider warns with them (`providerMetadata.cogitator.pendingQuestions`).
  - `parseAnswer(text, schema)` and `answerFormat(schema)` (`@cogitator-ai/types`) read a typed or spoken answer by the question's schema and say what an answer looks like. `cog.pausedRun(threadId)` lists what a thread waits on, `cog.cancelPause(threadId, { userId, reason })` ends a pause with declined results. The Gateway shows the format with the question, tells a wrong answer in plain words, cancels a question with a cancel word (`approvals.cancelWords`, `cancel` by default) or after `approvals.maxAnswerAttempts` wrong answers (3), ends an expired one, and picks up a question waiting across a restart. The voice runner reads spoken answers the same way. A2A tasks keep their paused run by task, so a new task in the same context no longer answers the wrong run (the older task ends `canceled`), an expired question fails its task and lifts the pause, and text answers are read by the schema. MCP elicitation carries the schema's limits, asks again on a refused answer (3 times at most) and waits `elicitationTimeoutMs` (10 minutes by default) instead of 60 seconds.

### Patch Changes

- Updated dependencies [[`2da3c07`](https://github.com/cogitator-ai/Cogitator-AI/commit/2da3c07a7409c6785d3dfdac276fa94f5ed8f9f8)]:
  - @cogitator-ai/types@0.74.0
  - @cogitator-ai/core@0.64.0
  - @cogitator-ai/server-shared@0.10.0
  - @cogitator-ai/memory@0.26.3

## 0.8.11

### Patch Changes

- Updated dependencies [[`c5539d4`](https://github.com/cogitator-ai/Cogitator-AI/commit/c5539d41dc8611d9d8fae77a8e2b35f948f68bd1)]:
  - @cogitator-ai/types@0.73.0
  - @cogitator-ai/core@0.63.1
  - @cogitator-ai/memory@0.26.2
  - @cogitator-ai/server-shared@0.9.10

## 0.8.10

### Patch Changes

- Updated dependencies [[`7d96a55`](https://github.com/cogitator-ai/Cogitator-AI/commit/7d96a55a376770d0cce4d1d220fdad53f493b5bd)]:
  - @cogitator-ai/types@0.72.0
  - @cogitator-ai/core@0.63.0
  - @cogitator-ai/memory@0.26.1
  - @cogitator-ai/server-shared@0.9.9

## 0.8.9

### Patch Changes

- Updated dependencies [[`a19a0d6`](https://github.com/cogitator-ai/Cogitator-AI/commit/a19a0d6c3d1dfd281e336dea6e5307b20af1a34b), [`a19a0d6`](https://github.com/cogitator-ai/Cogitator-AI/commit/a19a0d6c3d1dfd281e336dea6e5307b20af1a34b)]:
  - @cogitator-ai/memory@0.26.0
  - @cogitator-ai/core@0.62.0
  - @cogitator-ai/types@0.71.0
  - @cogitator-ai/server-shared@0.9.8

## 0.8.8

### Patch Changes

- Updated dependencies [[`213e3fb`](https://github.com/cogitator-ai/Cogitator-AI/commit/213e3fba0f0ed9a1290fdd1499dd4a0e4101b6e2)]:
  - @cogitator-ai/types@0.70.0
  - @cogitator-ai/core@0.61.1
  - @cogitator-ai/memory@0.25.6
  - @cogitator-ai/server-shared@0.9.7

## 0.8.7

### Patch Changes

- Updated dependencies [[`091fa9e`](https://github.com/cogitator-ai/Cogitator-AI/commit/091fa9e659341bc0f39344e46ec0c56ba0338f83)]:
  - @cogitator-ai/types@0.69.0
  - @cogitator-ai/core@0.61.0
  - @cogitator-ai/memory@0.25.5
  - @cogitator-ai/server-shared@0.9.6

## 0.8.6

### Patch Changes

- Updated dependencies [[`8b099ce`](https://github.com/cogitator-ai/Cogitator-AI/commit/8b099ce06be7587aa7e350a0c3986eeb057c526e)]:
  - @cogitator-ai/types@0.68.0
  - @cogitator-ai/core@0.60.3
  - @cogitator-ai/memory@0.25.4
  - @cogitator-ai/server-shared@0.9.5

## 0.8.5

### Patch Changes

- Updated dependencies [[`4c4ad3a`](https://github.com/cogitator-ai/Cogitator-AI/commit/4c4ad3a898675f7730236d1b2c6482b2fe108b32)]:
  - @cogitator-ai/types@0.67.0
  - @cogitator-ai/core@0.60.2
  - @cogitator-ai/memory@0.25.3
  - @cogitator-ai/server-shared@0.9.4

## 0.8.4

### Patch Changes

- Updated dependencies [[`9b5004a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9b5004a447439427e934531f0ed7c4668f41ad30)]:
  - @cogitator-ai/types@0.66.0
  - @cogitator-ai/core@0.60.1
  - @cogitator-ai/memory@0.25.2
  - @cogitator-ai/server-shared@0.9.3

## 0.8.3

### Patch Changes

- Updated dependencies [[`c2abc6b`](https://github.com/cogitator-ai/Cogitator-AI/commit/c2abc6be10fb86aa696b324e3c170efd0e8f7899), [`c2abc6b`](https://github.com/cogitator-ai/Cogitator-AI/commit/c2abc6be10fb86aa696b324e3c170efd0e8f7899)]:
  - @cogitator-ai/types@0.65.0
  - @cogitator-ai/core@0.60.0
  - @cogitator-ai/memory@0.25.1
  - @cogitator-ai/server-shared@0.9.2

## 0.8.2

### Patch Changes

- Updated dependencies [[`e979cea`](https://github.com/cogitator-ai/Cogitator-AI/commit/e979cea3c2031e03c03adcf34eba97c1a8c8c698)]:
  - @cogitator-ai/core@0.59.0
  - @cogitator-ai/types@0.64.0
  - @cogitator-ai/memory@0.25.0
  - @cogitator-ai/server-shared@0.9.1

## 0.8.1

No changes in this release.

## 0.8.0

### Minor Changes

- [#259](https://github.com/cogitator-ai/Cogitator-AI/pull/259) [`6cdb9e0`](https://github.com/cogitator-ai/Cogitator-AI/commit/6cdb9e049b6be5f2257cb52e84caaff1ff129357) - Workflow checkpoints and resume over HTTP in every REST adapter

  With the new `workflowCheckpoints` option (a `CheckpointStore`), a workflow run accepts `options.checkpoint: true` and saves checkpoints there. A finished run answers with its `checkpointId`, and a failed one carries it in the error answer, next to `code` and `message`, and in a `workflow_failed` event before the stream's `error` event. `POST /workflows/:name/resume` and `/workflows/:name/resume/stream` take `{ checkpointId, options? }` and run the remaining nodes, with the server's limits, the caller's auth and the same answers as `/run` and `/stream`. A resumed run saves checkpoints too, so it can be resumed again.

  A checkpoint belongs to the user who ran the workflow: `WorkflowCheckpoint` gets an `owner`, set through `ownedCheckpoints(store, owner)` from server-shared. Another user's checkpoint, one of another workflow, an unknown id and a server without a store all answer `404 CHECKPOINT_NOT_FOUND`, a new error code, before anything runs. Without `workflowCheckpoints`, `options.checkpoint: true` is still refused. OpenAPI documents the resume routes, `WorkflowResumeRequest` and `checkpointId`, and the conformance cases cover the refusals.

### Patch Changes

- Updated dependencies [[`6cdb9e0`](https://github.com/cogitator-ai/Cogitator-AI/commit/6cdb9e049b6be5f2257cb52e84caaff1ff129357), [`6cdb9e0`](https://github.com/cogitator-ai/Cogitator-AI/commit/6cdb9e049b6be5f2257cb52e84caaff1ff129357)]:
  - @cogitator-ai/core@0.58.0
  - @cogitator-ai/types@0.63.0
  - @cogitator-ai/server-shared@0.9.0
  - @cogitator-ai/memory@0.24.5

## 0.7.1

### Patch Changes

- Updated dependencies [[`2d00dd2`](https://github.com/cogitator-ai/Cogitator-AI/commit/2d00dd2dda98ab9aa59c1c7d38ad96b652d7979f)]:
  - @cogitator-ai/types@0.62.0
  - @cogitator-ai/core@0.57.0
  - @cogitator-ai/memory@0.24.4
  - @cogitator-ai/server-shared@0.8.1

## 0.7.0

### Minor Changes

- [#255](https://github.com/cogitator-ai/Cogitator-AI/pull/255) [`008ad3e`](https://github.com/cogitator-ai/Cogitator-AI/commit/008ad3e4a8a0227138594c225b795731576cda24) - Tetsu's WebSocket runs several agents, workflows and swarms per socket and keeps every frame under backpressure

  A socket now runs side by side the runs its frames start with different `id`s, up to `websocket.maxRuns` (8 by default, one more gets `TOO_MANY_RUNS`). A run with the `id` of one still going, or a second one without an `id`, still gets `RUN_IN_PROGRESS`. `stop` with an `id` cancels that run, `stop` without one cancels every run of the socket, as it cancelled the only one before. A `stop` whose `id` matches no run now does nothing, where it used to cancel the only run, so a client that stops by `id` must send the `id` of the run. A duplicate `id` gets the message `A run with id '<id>' is already in progress`, and `code` stays `RUN_IN_PROGRESS`.

  The runs of a socket share the `deps` built at the handshake and now run at the same time, also two runs on the same thread, so `deps` holding a connection or transaction must be safe for concurrent use. `maxRuns` and `maxBufferedBytes` hold per socket: cap sockets or runs per user in `auth` or a rate limiter.

  A stop answers `cancelled` at once, also for a workflow whose node is still running, and the run sends nothing after it. Its `id` is free for a new run at once, and it keeps its place among the `maxRuns` until it actually ends.

  Frames are no longer lost in silence under backpressure. Once Bun reports it, the frames after it wait in order and go out as the socket drains. When more than `websocket.maxBufferedBytes` wait (4 MiB by default), or Bun drops a frame, the socket is closed with `1008`, which cancels its runs. Both options must be positive integers, or building the controller throws.

## 0.6.1

### Patch Changes

- Updated dependencies [[`8b0fd20`](https://github.com/cogitator-ai/Cogitator-AI/commit/8b0fd2045686cba1675b97163ee7fbea88a723f3)]:
  - @cogitator-ai/server-shared@0.8.0

## 0.6.0

### Minor Changes

- [#251](https://github.com/cogitator-ai/Cogitator-AI/pull/251) [`afb3815`](https://github.com/cogitator-ai/Cogitator-AI/commit/afb3815d149086f411063b6a0cf2beaa299adcdc) - Every server adapter keeps one contract: operator run limits, thread authorization, an anonymous policy, one error taxonomy with Retry-After, thread pages and request deps

  `limits: { swarmTimeout, workflowMaxIterations, workflowMaxConcurrency }` on Express, Fastify, Hono, Koa and Tetsu caps what a request may ask a run for. A request gets the smaller of what it asked and the cap, one that asks for nothing gets the cap, over HTTP, streams and WebSocket alike, and the OpenAPI document shows each cap as the default of the field it caps. Next serves no swarms or workflows, so it has no limits.

  `authorizeThread(auth, threadId)` is asked about every thread a request names (agent runs, streams and resumes, swarm runs, the thread routes, WebSocket runs, and the run events a WebSocket subscription receives) on top of the ownership check, and a refusal answers `403 THREAD_FORBIDDEN` before any run starts. On Next it is `authorizeThread(req, threadId)`, asked about the thread the run goes to. `anonymous: 'deny'` answers `401 UNAUTHORIZED` to a caller without a user id, also on paths the server does not know (Tetsu leaves unknown paths and methods to its app, which answers them before any hook), while health, readiness and the docs stay open. Under `'allow'` an unknown path answers `404 NOT_FOUND` in the envelope, and on Koa a wrong method on a known path now answers that `404` too instead of `405`, while `OPTIONS` on a path the router serves answers `204` with the methods it serves in `Allow`, so the router needs no `allowedMethods()`. The default `'allow'` keeps today's behaviour, and on Next the caller is the `userId` that `beforeRun` returns. On Koa the WebSocket server takes the router's `anonymous` unless its own options set one. Tetsu keeps answering `401` when `authenticate` returns `undefined`, as before.

  Errors follow one taxonomy from `@cogitator-ai/server-shared` (`describeHttpError`): a `CogitatorError` answers with its own status or the one of its code, a swarm that ran out of time with `504 RUN_TIMEOUT`, and any other error with `500 INTERNAL_ERROR` without its text, in JSON, stream events and WebSocket frames alike. Answers carry `Retry-After` in whole seconds, at most a day, when the provider said when to retry. Express, Fastify, Hono, Koa and Next answer in the `{ error: { message, code } }` envelope, and Tetsu in its framework's `{ status, message, error }` with the same statuses and codes. Express and Fastify now honour `CogitatorError.statusCode`, and a failed workflow answers with the status of the error that failed it.

  Breaking for `@cogitator-ai/next`: error answers move from the flat `{ error, code }` to the `{ error: { message, code } }` envelope of the other adapters. `useCogitatorChat` and `useCogitatorAgent` read both shapes, so update a client of your own that reads `error` as a string. A `beforeRun` error reaches the client with its message and `code` only when it sets a client error `status` (`400` to `499`) or is a `CogitatorError`, and any other hook error answers `401 Unauthorized` without its text.

  Breaking for `@cogitator-ai/tetsu` streams: an unexpected error in an SSE stream or WebSocket frame now carries `INTERNAL_ERROR`, as on every other adapter, instead of `INTERNAL_SERVER_ERROR`.

  `GET /threads/:id` takes `limit` (1 to 1000) and `cursor`: it answers the newest `limit` messages of what is left and a `nextCursor` for the page before them, until a page reaches the start of the thread. Entries that share one time are counted, so none is skipped or repeated across pages. Without `limit` it answers the whole thread as before, and `updatedAt` is the time of its newest entry when that is later than the thread record. A bad `limit` or `cursor` answers `400 INVALID_INPUT`, or `422 VALIDATION_FAILED` on Tetsu. Next serves no thread routes.

  `deps: (request) => deps` gives agent runs, streams and resumes their `deps` (`context.deps` of their tools) for the request, never read from the body. Over WebSocket, Fastify and Hono build them for every run from the upgrade request, Express and Koa from their own `websocket.deps(req)` hook that takes the raw upgrade request, and Tetsu once per connection at the handshake. On Next a `deps` that `beforeRun` returns wins over the hook.

  `@cogitator-ai/server-shared` exports `RunLimits`, `checkRunLimits`, `swarmTimeoutWithin`, `workflowOptionsWithin`, `AuthorizeThread`, `AnonymousPolicy`, `admitCaller`, `authorizeThreadAccess`, `threadForbidden`, `UNAUTHORIZED`, `describeHttpError`, `cogitatorErrorStatus`, `INTERNAL_ERROR`, `errorEnvelope`, `errorHeaders`, `retryAfterSeconds`, the types `ErrorEnvelope` and `HttpErrorDescription`, `parseThreadPageQuery`, `readThreadPage`, `MAX_THREAD_PAGE_LIMIT`, the types `ThreadPage` and `ThreadPageQuery`, and `SwaggerConfig.limits`. Its conformance cases now cover Retry-After, hidden internal errors, anonymous callers, `THREAD_FORBIDDEN` on runs, streams, resumes and the thread routes, thread pages and deps. `ConformanceRuntime` takes the case so it can fail runs and hold thread entries, and `ConformanceResponse` carries headers. The adapters export their guards (`createAnonymousGuard` on Express, `createAnonymousMiddleware` on Hono and Koa) and Fastify its request schema factories (`workflowRunRequestSchema`, `swarmRunRequestSchema`, `ThreadPageQuerySchema`, `ThreadResponseSchema`), and Tetsu `ThreadQuery` and `DepsBuilder`.

  `@cogitator-ai/memory`: the Redis adapter reads `getEntries` with `before` and `limit` backwards a page at a time from `before`, so reading a long thread one page after another no longer reads everything before each page. Entries of one time written before entries had a `seq` now keep one order (by id) in the Redis and Postgres adapters, whichever way they are read, the order their tree migration already chains them in. MongoDB and SQLite keep the order they were added in. `@cogitator-ai/test-utils` adds the `entry-limit-before` case to the memory adapter conformance cases.

### Patch Changes

- Updated dependencies [[`afb3815`](https://github.com/cogitator-ai/Cogitator-AI/commit/afb3815d149086f411063b6a0cf2beaa299adcdc)]:
  - @cogitator-ai/server-shared@0.7.0
  - @cogitator-ai/memory@0.24.3
  - @cogitator-ai/core@0.56.4

## 0.5.26

### Patch Changes

- Updated dependencies [[`a11b786`](https://github.com/cogitator-ai/Cogitator-AI/commit/a11b78613707a9092d7f0c49ed6982f239368e34)]:
  - @cogitator-ai/types@0.61.0
  - @cogitator-ai/core@0.56.3
  - @cogitator-ai/memory@0.24.2
  - @cogitator-ai/server-shared@0.6.6

## 0.5.25

### Patch Changes

- Updated dependencies [[`3f81cdb`](https://github.com/cogitator-ai/Cogitator-AI/commit/3f81cdb928c80f4c70548911d4e6fd07cf2b1e52)]:
  - @cogitator-ai/types@0.60.0
  - @cogitator-ai/core@0.56.2
  - @cogitator-ai/memory@0.24.1
  - @cogitator-ai/server-shared@0.6.5

## 0.5.24

### Patch Changes

- Updated dependencies [[`e205fef`](https://github.com/cogitator-ai/Cogitator-AI/commit/e205fefeeabd060cf84e5a4b125c4c64e42d57c3)]:
  - @cogitator-ai/types@0.59.0
  - @cogitator-ai/memory@0.24.0
  - @cogitator-ai/core@0.56.1
  - @cogitator-ai/server-shared@0.6.4

## 0.5.23

### Patch Changes

- Updated dependencies [[`a99a45a`](https://github.com/cogitator-ai/Cogitator-AI/commit/a99a45a28af69326c4fc5e5453ccf188db85f682)]:
  - @cogitator-ai/types@0.58.0
  - @cogitator-ai/memory@0.23.0
  - @cogitator-ai/core@0.56.0
  - @cogitator-ai/server-shared@0.6.3

## 0.5.22

### Patch Changes

- Updated dependencies [[`dedb431`](https://github.com/cogitator-ai/Cogitator-AI/commit/dedb4311ba307f4023d32c4e1391a4b166a58b76)]:
  - @cogitator-ai/types@0.57.0
  - @cogitator-ai/memory@0.22.0
  - @cogitator-ai/core@0.55.0
  - @cogitator-ai/server-shared@0.6.2

## 0.5.21

### Patch Changes

- Updated dependencies [[`855d1bc`](https://github.com/cogitator-ai/Cogitator-AI/commit/855d1bc54282a487a4770e233091040831f05627)]:
  - @cogitator-ai/types@0.56.0
  - @cogitator-ai/memory@0.21.0
  - @cogitator-ai/core@0.54.0
  - @cogitator-ai/server-shared@0.6.1

## 0.5.20

### Patch Changes

- Updated dependencies [[`d9caa65`](https://github.com/cogitator-ai/Cogitator-AI/commit/d9caa654df5b716feee2b66d46e3b8b717949c51), [`e83c1ef`](https://github.com/cogitator-ai/Cogitator-AI/commit/e83c1efd7788d1df6b78e818599210e2b99153a7)]:
  - @cogitator-ai/types@0.55.0
  - @cogitator-ai/memory@0.20.0
  - @cogitator-ai/core@0.53.0
  - @cogitator-ai/server-shared@0.6.0

## 0.5.19

### Patch Changes

- Updated dependencies [[`c29c8a0`](https://github.com/cogitator-ai/Cogitator-AI/commit/c29c8a00c9fce4a22af1c697246f065045a2f014)]:
  - @cogitator-ai/types@0.54.0
  - @cogitator-ai/memory@0.19.0
  - @cogitator-ai/core@0.52.0
  - @cogitator-ai/server-shared@0.5.19

## 0.5.18

### Patch Changes

- Updated dependencies [[`99ceb01`](https://github.com/cogitator-ai/Cogitator-AI/commit/99ceb0107f7403fba0a95e31fd2d10b743144a03)]:
  - @cogitator-ai/types@0.53.0
  - @cogitator-ai/memory@0.18.0
  - @cogitator-ai/core@0.51.0
  - @cogitator-ai/server-shared@0.5.18

## 0.5.17

### Patch Changes

- Updated dependencies [[`85d05b2`](https://github.com/cogitator-ai/Cogitator-AI/commit/85d05b20fe48738ee6ddcea83a043bb890b6d077)]:
  - @cogitator-ai/types@0.52.0
  - @cogitator-ai/memory@0.17.0
  - @cogitator-ai/core@0.50.0
  - @cogitator-ai/server-shared@0.5.17

## 0.5.16

### Patch Changes

- Updated dependencies [[`c46adb9`](https://github.com/cogitator-ai/Cogitator-AI/commit/c46adb9429ef9686697a020d4d97634c907117d0)]:
  - @cogitator-ai/types@0.51.0
  - @cogitator-ai/memory@0.16.0
  - @cogitator-ai/core@0.49.0
  - @cogitator-ai/server-shared@0.5.16

## 0.5.15

### Patch Changes

- Updated dependencies [[`92bcc11`](https://github.com/cogitator-ai/Cogitator-AI/commit/92bcc119e71742eaf2a4a3bffdeceaa18b153e5d)]:
  - @cogitator-ai/types@0.50.0
  - @cogitator-ai/memory@0.15.0
  - @cogitator-ai/core@0.48.0
  - @cogitator-ai/server-shared@0.5.15

## 0.5.14

### Patch Changes

- Updated dependencies [[`db16bbc`](https://github.com/cogitator-ai/Cogitator-AI/commit/db16bbc5f7c49b052382ea8dd4c0ba597216d913), [`db16bbc`](https://github.com/cogitator-ai/Cogitator-AI/commit/db16bbc5f7c49b052382ea8dd4c0ba597216d913)]:
  - @cogitator-ai/types@0.49.0
  - @cogitator-ai/memory@0.14.0
  - @cogitator-ai/core@0.47.0
  - @cogitator-ai/server-shared@0.5.14

## 0.5.13

### Patch Changes

- Updated dependencies [[`b42f62e`](https://github.com/cogitator-ai/Cogitator-AI/commit/b42f62ecd300cd945c42a91014b1297bc4e10c43)]:
  - @cogitator-ai/core@0.46.0
  - @cogitator-ai/types@0.48.0
  - @cogitator-ai/memory@0.13.3
  - @cogitator-ai/server-shared@0.5.13

## 0.5.12

### Patch Changes

- Updated dependencies [[`ed48837`](https://github.com/cogitator-ai/Cogitator-AI/commit/ed4883796a82b5f2b832a5bb45ba861fb0b17f45)]:
  - @cogitator-ai/core@0.45.0
  - @cogitator-ai/types@0.47.0
  - @cogitator-ai/memory@0.13.2
  - @cogitator-ai/server-shared@0.5.12

## 0.5.11

### Patch Changes

- Updated dependencies [[`f68ebd8`](https://github.com/cogitator-ai/Cogitator-AI/commit/f68ebd892ee493279058212105381e8acb73b70e)]:
  - @cogitator-ai/core@0.44.0
  - @cogitator-ai/types@0.46.0
  - @cogitator-ai/memory@0.13.1
  - @cogitator-ai/server-shared@0.5.11

## 0.5.10

### Patch Changes

- Updated dependencies [[`c899f39`](https://github.com/cogitator-ai/Cogitator-AI/commit/c899f39352baa90d8b047bb5dea95d9c0279389b), [`c899f39`](https://github.com/cogitator-ai/Cogitator-AI/commit/c899f39352baa90d8b047bb5dea95d9c0279389b), [`c899f39`](https://github.com/cogitator-ai/Cogitator-AI/commit/c899f39352baa90d8b047bb5dea95d9c0279389b)]:
  - @cogitator-ai/memory@0.13.0
  - @cogitator-ai/core@0.43.0
  - @cogitator-ai/types@0.45.0
  - @cogitator-ai/server-shared@0.5.10

## 0.5.9

### Patch Changes

- Updated dependencies [[`b5c11eb`](https://github.com/cogitator-ai/Cogitator-AI/commit/b5c11eb5368f52169273527c2ea6f16e83ab8b22)]:
  - @cogitator-ai/types@0.44.0
  - @cogitator-ai/core@0.42.0
  - @cogitator-ai/memory@0.12.9
  - @cogitator-ai/server-shared@0.5.9

## 0.5.8

### Patch Changes

- Updated dependencies [[`8524d15`](https://github.com/cogitator-ai/Cogitator-AI/commit/8524d1557e03b856de9dd2ec9bccfce91ab74765), [`8524d15`](https://github.com/cogitator-ai/Cogitator-AI/commit/8524d1557e03b856de9dd2ec9bccfce91ab74765), [`8524d15`](https://github.com/cogitator-ai/Cogitator-AI/commit/8524d1557e03b856de9dd2ec9bccfce91ab74765)]:
  - @cogitator-ai/core@0.41.0
  - @cogitator-ai/types@0.43.0
  - @cogitator-ai/memory@0.12.8
  - @cogitator-ai/server-shared@0.5.8

## 0.5.7

### Patch Changes

- Updated dependencies [[`06ea6ec`](https://github.com/cogitator-ai/Cogitator-AI/commit/06ea6ec3eb96b4530d5f90f255c2e3abe630dfbd), [`06ea6ec`](https://github.com/cogitator-ai/Cogitator-AI/commit/06ea6ec3eb96b4530d5f90f255c2e3abe630dfbd), [`06ea6ec`](https://github.com/cogitator-ai/Cogitator-AI/commit/06ea6ec3eb96b4530d5f90f255c2e3abe630dfbd), [`06ea6ec`](https://github.com/cogitator-ai/Cogitator-AI/commit/06ea6ec3eb96b4530d5f90f255c2e3abe630dfbd)]:
  - @cogitator-ai/types@0.42.0
  - @cogitator-ai/core@0.40.0
  - @cogitator-ai/memory@0.12.7
  - @cogitator-ai/server-shared@0.5.7

## 0.5.6

### Patch Changes

- [#199](https://github.com/cogitator-ai/Cogitator-AI/pull/199) [`fd99224`](https://github.com/cogitator-ai/Cogitator-AI/commit/fd992243b89f3941f76c2acb607b59468a35480a) - Packages declare `"sideEffects": false`, so bundlers can leave out the modules an app does not use. None of them runs code at import time that depends on being kept. The repository URL in each package.json uses the `git+https` form npm expects.
- Updated dependencies [[`fd99224`](https://github.com/cogitator-ai/Cogitator-AI/commit/fd992243b89f3941f76c2acb607b59468a35480a)]:
  - @cogitator-ai/core@0.39.1
  - @cogitator-ai/memory@0.12.6
  - @cogitator-ai/server-shared@0.5.6
  - @cogitator-ai/types@0.41.1

## 0.5.5

### Patch Changes

- Updated dependencies [[`9a31e38`](https://github.com/cogitator-ai/Cogitator-AI/commit/9a31e3897e0992061744bbcc5cf4075db2848b77), [`fba532a`](https://github.com/cogitator-ai/Cogitator-AI/commit/fba532a5fadc4d193f855c8aee0b44f48f9e0619)]:
  - @cogitator-ai/types@0.41.0
  - @cogitator-ai/core@0.39.0
  - @cogitator-ai/memory@0.12.5
  - @cogitator-ai/server-shared@0.5.5

## 0.5.4

### Patch Changes

- Updated dependencies [[`6f09cc8`](https://github.com/cogitator-ai/Cogitator-AI/commit/6f09cc8b941ea02fd8dff1cc2f28c16b22783292), [`6f09cc8`](https://github.com/cogitator-ai/Cogitator-AI/commit/6f09cc8b941ea02fd8dff1cc2f28c16b22783292)]:
  - @cogitator-ai/core@0.38.0
  - @cogitator-ai/types@0.40.0
  - @cogitator-ai/memory@0.12.4
  - @cogitator-ai/server-shared@0.5.4

## 0.5.3

### Patch Changes

- Updated dependencies [[`82aeef6`](https://github.com/cogitator-ai/Cogitator-AI/commit/82aeef692bf1d08a6b9c21adc3fdcd5437f8285e), [`82aeef6`](https://github.com/cogitator-ai/Cogitator-AI/commit/82aeef692bf1d08a6b9c21adc3fdcd5437f8285e)]:
  - @cogitator-ai/core@0.37.0
  - @cogitator-ai/types@0.39.0
  - @cogitator-ai/memory@0.12.3
  - @cogitator-ai/server-shared@0.5.3

## 0.5.2

### Patch Changes

- Updated dependencies [[`d1a874c`](https://github.com/cogitator-ai/Cogitator-AI/commit/d1a874ce75b702eea77ca2a24945f383e8b63198)]:
  - @cogitator-ai/core@0.36.0
  - @cogitator-ai/types@0.38.0
  - @cogitator-ai/memory@0.12.2
  - @cogitator-ai/server-shared@0.5.2

## 0.5.1

### Patch Changes

- Updated dependencies [[`95d5866`](https://github.com/cogitator-ai/Cogitator-AI/commit/95d58666629772419cf200daf120542cbe9289fa), [`95d5866`](https://github.com/cogitator-ai/Cogitator-AI/commit/95d58666629772419cf200daf120542cbe9289fa), [`95d5866`](https://github.com/cogitator-ai/Cogitator-AI/commit/95d58666629772419cf200daf120542cbe9289fa)]:
  - @cogitator-ai/core@0.35.0
  - @cogitator-ai/memory@0.12.1
  - @cogitator-ai/types@0.37.0
  - @cogitator-ai/server-shared@0.5.1

## 0.5.0

### Minor Changes

- [#136](https://github.com/cogitator-ai/Cogitator-AI/pull/136) [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281) - The controller speaks the shared server protocol. `acceptContext` and `threadMessageRoles` refuse `context` keys and `system` thread messages from clients unless allowed, with `422 VALIDATION_FAILED`, and a body that is not JSON answers `415` before it is read. The schemas refuse a blank `threadId` and a swarm `timeout` above `2147483647` ms, and `options.checkpoint: true` on workflows. An `auth` function that throws or rejects answers `401` instead of `500`. Agent streams name the run's thread in `start` and `finish`, close the text part before a tool call, and send an answer given in one piece. The JSON answer carries `structuredError`, `truncated`, `blocked`, `iterationLimitReached` and `traceId` like every other adapter. Swarm routes close the swarm they build, `GET /swarms` lists a router and pipeline stages, and the OpenAPI document declares the `200` of the stream routes. The README and docs now list the in-stream `THREAD_ACCESS_DENIED`, the swarm's own stream events and the `400 MALFORMED_JSON`, `413 BODY_TOO_LARGE` and `415` answers.

### Patch Changes

- [#136](https://github.com/cogitator-ai/Cogitator-AI/pull/136) [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281) - CommonJS consumers can load the packages again. The exports maps only had an `import` condition, so `require('@cogitator-ai/core')` from NestJS, Jest in CommonJS mode or a script outside `"type": "module"` failed with `ERR_PACKAGE_PATH_NOT_EXPORTED`, although Node 22.12+ can `require()` these ES modules. Every entry now ends with a `default` condition pointing at the same file.
- Updated dependencies [[`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281)]:
  - @cogitator-ai/core@0.34.0
  - @cogitator-ai/types@0.36.0
  - @cogitator-ai/memory@0.12.0
  - @cogitator-ai/server-shared@0.5.0

## 0.4.11

### Patch Changes

- Updated dependencies [[`151d675`](https://github.com/cogitator-ai/Cogitator-AI/commit/151d6758803e4f01f79bb1546784010aa702493e)]:
  - @cogitator-ai/core@0.33.0
  - @cogitator-ai/types@0.35.0
  - @cogitator-ai/memory@0.11.8

## 0.4.10

### Patch Changes

- Updated dependencies [[`3750d25`](https://github.com/cogitator-ai/Cogitator-AI/commit/3750d2597c58c2aa7654a1d842f28489d29dc774)]:
  - @cogitator-ai/types@0.34.0
  - @cogitator-ai/core@0.32.0
  - @cogitator-ai/memory@0.11.7

## 0.4.9

### Patch Changes

- Updated dependencies [[`561f0be`](https://github.com/cogitator-ai/Cogitator-AI/commit/561f0beb7c33c9f1fb214c2bc205a5f2f9347af2), [`51338f4`](https://github.com/cogitator-ai/Cogitator-AI/commit/51338f448b0a6310ecf47b1e0ba63e7d9fffd006)]:
  - @cogitator-ai/core@0.31.0
  - @cogitator-ai/types@0.33.2
  - @cogitator-ai/memory@0.11.6

## 0.4.8

No changes in this release.

## 0.4.7

### Patch Changes

- Updated dependencies [[`f52311d`](https://github.com/cogitator-ai/Cogitator-AI/commit/f52311d225c550419398e4978cb480231f9a4e1b)]:
  - @cogitator-ai/core@0.30.4

## 0.4.6

### Patch Changes

- Updated dependencies [[`7bffbeb`](https://github.com/cogitator-ai/Cogitator-AI/commit/7bffbeb32394ea52a5662eac5fd104e8e76ed32a)]:
  - @cogitator-ai/core@0.30.3

## 0.4.5

### Patch Changes

- Updated dependencies [[`0caa714`](https://github.com/cogitator-ai/Cogitator-AI/commit/0caa714e0d52b0effb983f63c5edca499a22235b)]:
  - @cogitator-ai/core@0.30.2
  - @cogitator-ai/memory@0.11.5
  - @cogitator-ai/types@0.33.1

## 0.4.4

### Patch Changes

- Updated dependencies [[`7886808`](https://github.com/cogitator-ai/Cogitator-AI/commit/7886808f11282b2d3a0c6820ba593417865f9139)]:
  - @cogitator-ai/types@0.33.0
  - @cogitator-ai/core@0.30.1
  - @cogitator-ai/memory@0.11.4

## 0.4.3

### Patch Changes

- Updated dependencies [[`77087fc`](https://github.com/cogitator-ai/Cogitator-AI/commit/77087fc85bc28235ec36bf39b90da8bc138d0e80)]:
  - @cogitator-ai/core@0.30.0
  - @cogitator-ai/types@0.32.0
  - @cogitator-ai/memory@0.11.3

## 0.4.2

### Patch Changes

- Updated dependencies [[`f9bada3`](https://github.com/cogitator-ai/Cogitator-AI/commit/f9bada3e466b559f22c5906cf9639e00151b6cb8)]:
  - @cogitator-ai/core@0.29.0

## 0.4.1

### Patch Changes

- Updated dependencies [[`a74da9a`](https://github.com/cogitator-ai/Cogitator-AI/commit/a74da9aa11d338175c7a929fedb98d887e078406), [`a74da9a`](https://github.com/cogitator-ai/Cogitator-AI/commit/a74da9aa11d338175c7a929fedb98d887e078406), [`a74da9a`](https://github.com/cogitator-ai/Cogitator-AI/commit/a74da9aa11d338175c7a929fedb98d887e078406), [`a74da9a`](https://github.com/cogitator-ai/Cogitator-AI/commit/a74da9aa11d338175c7a929fedb98d887e078406), [`a74da9a`](https://github.com/cogitator-ai/Cogitator-AI/commit/a74da9aa11d338175c7a929fedb98d887e078406), [`a74da9a`](https://github.com/cogitator-ai/Cogitator-AI/commit/a74da9aa11d338175c7a929fedb98d887e078406)]:
  - @cogitator-ai/core@0.28.0
  - @cogitator-ai/server-shared@0.4.1
  - @cogitator-ai/memory@0.11.2
  - @cogitator-ai/types@0.31.0

## 0.4.0

### Minor Changes

- [`1c16684`](https://github.com/cogitator-ai/Cogitator-AI/commit/1c16684976705ab5c34778728f27f7efd247242f) - An `input` of only whitespace is now refused with `422 VALIDATION_FAILED` on run, stream and swarm routes and over the WebSocket. It used to reach the model, which answered and was billed.

  Long runs on Bun are no longer cut off. `Bun.serve` closes a connection silent for 10 seconds, but streams sent their keep-alive comment only every 15, so a stream waiting on a slow tool ended with "terminated (other side closed)", and a JSON run did too. Streams now write a heartbeat every 5 seconds (new `sseHeartbeatMs` option, `0` turns it off), and the JSON run routes lift Bun's idle timeout for their own request once the body is validated.

### Patch Changes

- [`9d40b76`](https://github.com/cogitator-ai/Cogitator-AI/commit/9d40b763f9fb25f9cb7cb2aba8a52ff2989fc5e9) - The `finish` event of `/agents/:name/stream` and `/agents/:name/resume/stream` now carries the same `usage` as the JSON run response: `reasoningTokens`, `cachedInputTokens` and `cacheWriteTokens` are included when the model reported them. Before, the stream sent only the input, output and total tokens, so a streaming client lost the reasoning and cache counts. The OpenAPI description of both routes says so.
- Updated dependencies [[`8a386b3`](https://github.com/cogitator-ai/Cogitator-AI/commit/8a386b3fb79bf12a89db0ae72b66216b0a828bc7), [`13f8ca5`](https://github.com/cogitator-ai/Cogitator-AI/commit/13f8ca50083debbadeebbc2e30e4432c3234b0fe), [`9c8ca91`](https://github.com/cogitator-ai/Cogitator-AI/commit/9c8ca914282662b93d0a42f5913c2dde8064eb57), [`a208f5f`](https://github.com/cogitator-ai/Cogitator-AI/commit/a208f5f123b6ba86e58223829fd8435ba766c5e9), [`65786f6`](https://github.com/cogitator-ai/Cogitator-AI/commit/65786f66fc66bac3ee0997c7a467546b403e07c7), [`69ff26f`](https://github.com/cogitator-ai/Cogitator-AI/commit/69ff26fff42fe23e5be9ec3eef483837f304aac6), [`f6f8c58`](https://github.com/cogitator-ai/Cogitator-AI/commit/f6f8c58a837be665febfb99d2b670e913df2ff36), [`8a386b3`](https://github.com/cogitator-ai/Cogitator-AI/commit/8a386b3fb79bf12a89db0ae72b66216b0a828bc7), [`063ee72`](https://github.com/cogitator-ai/Cogitator-AI/commit/063ee7289ebb670da69951b93843652bbf0465b2), [`9d40b76`](https://github.com/cogitator-ai/Cogitator-AI/commit/9d40b763f9fb25f9cb7cb2aba8a52ff2989fc5e9), [`1c16684`](https://github.com/cogitator-ai/Cogitator-AI/commit/1c16684976705ab5c34778728f27f7efd247242f)]:
  - @cogitator-ai/core@0.27.0
  - @cogitator-ai/memory@0.11.1
  - @cogitator-ai/types@0.30.0
  - @cogitator-ai/server-shared@0.4.0

## 0.3.4

### Patch Changes

- Updated dependencies [[`de07e80`](https://github.com/cogitator-ai/Cogitator-AI/commit/de07e80fd5a1b4b066dc1d4e8710716a53959d41)]:
  - @cogitator-ai/core@0.26.2

## 0.3.3

### Patch Changes

- Updated dependencies [9a7b6f4]
  - @cogitator-ai/core@0.26.1

## 0.3.2

### Patch Changes

- Updated dependencies [9175c69]
- Updated dependencies [e70e482]
- Updated dependencies [8d520c0]
- Updated dependencies [a3c2ee1]
- Updated dependencies [1993d56]
- Updated dependencies [1369ed1]
- Updated dependencies [0bf2e44]
- Updated dependencies [bc76f42]
- Updated dependencies [1993d56]
- Updated dependencies [1993d56]
- Updated dependencies [1993d56]
- Updated dependencies [1993d56]
- Updated dependencies [1993d56]
- Updated dependencies [c117071]
- Updated dependencies [656499e]
- Updated dependencies [1993d56]
- Updated dependencies [bc76f42]
- Updated dependencies [656499e]
- Updated dependencies [bc76f42]
- Updated dependencies [e7925d5]
- Updated dependencies [b8c9eca]
- Updated dependencies [bb17767]
- Updated dependencies [b8c9eca]
- Updated dependencies [9175c69]
- Updated dependencies [e7925d5]
- Updated dependencies [d35ef2a]
- Updated dependencies [4a2925f]
- Updated dependencies [db2e373]
- Updated dependencies [65d0cc0]
- Updated dependencies [e2da4f9]
- Updated dependencies [e2da4f9]
- Updated dependencies [e2da4f9]
- Updated dependencies [6b7e672]
- Updated dependencies [49503b9]
- Updated dependencies [a36cde4]
- Updated dependencies [ae26101]
  - @cogitator-ai/core@0.26.0
  - @cogitator-ai/types@0.29.0
  - @cogitator-ai/memory@0.11.0
  - @cogitator-ai/server-shared@0.3.1

## 0.3.1

### Patch Changes

- e211b6a: `cog.getMemory()` connects the configured memory adapter on first use, so threads can be read before any agent has run; `cog.memory` stays `undefined` until then. The `/threads` routes of every server adapter use it, so they no longer answer `503 Memory not configured` on a fresh server.
- 3e756f3: Errors that are not a `CogitatorError` no longer reach the client with their text, which can carry internals such as connection strings or file paths. They are logged on the server and answered as `Internal server error` everywhere: the Next.js agent, chat and resume handlers (now with `code: 'INTERNAL_ERROR'`), WebSocket run errors in Express and Fastify, `Workflow failed: …` responses, and the `node_error` / `agent_error` stream events of workflows and swarms in every adapter. A `CogitatorError` keeps its message and code.
- Updated dependencies [e211b6a]
- Updated dependencies [333e4ad]
- Updated dependencies [0ef09fc]
- Updated dependencies [6b16db1]
- Updated dependencies [452a248]
- Updated dependencies [57ac053]
- Updated dependencies [7482f93]
- Updated dependencies [b8c7c3d]
- Updated dependencies [35701f9]
  - @cogitator-ai/core@0.25.0
  - @cogitator-ai/memory@0.10.0
  - @cogitator-ai/types@0.28.0

## 0.3.0

### Minor Changes

- 7bee3ef: Reasoning models and prompt caching work the same way on every provider.

  - **Reasoning.** `reasoning: { effort, budgetTokens?, summary? }` on an agent, a run or a `ChatRequest` (`effort` from `none` to `max`). Anthropic and Bedrock get adaptive thinking with the closest effort the Claude model accepts (`disabled` / `between_tools` / lowest effort for `none`, a thinking budget on Claude 3.7 – 4.5); OpenAI gets `reasoning.effort` and summaries; OpenAI-compatible servers `reasoning_effort`; Gemini `thinkingLevel` (3+) or `thinkingBudget` (2.5) with `includeThoughts`; Ollama `think`. The summary comes back as `ChatResponse.reasoning` / `delta.reasoning`, `RunResult.reasoning` and `onReasoning`; server adapters, Next.js handlers and hooks, and the AI SDK adapter stream it as `reasoning-start` / `reasoning-delta` / `reasoning-end` parts.
  - **Thinking across tool calls.** Claude thinking blocks (Anthropic and Bedrock) are kept with the tool calls they preceded and sent back during the tool loop — only after the latest user message, since they are bound to the conversation that produced them — and a request whose replayed blocks the API refuses is retried once without them.
  - **Prompt caching.** Agent runs cache by default (`llm.promptCache`, `false` turns it off): Anthropic requests carry `cache_control`, Bedrock requests cache points; every backend reports `usage.cachedInputTokens` / `cacheWriteTokens` / `reasoningTokens`. `@cogitator-ai/models` prices cache reads and writes (`inputCached`, new `inputCacheWrite`, `calculateCost()`), so run costs account for them.

  **Fixes:** Anthropic and Bedrock `inputTokens` now include cache reads and writes (they counted only uncached input); Gemini `outputTokens` now include thinking tokens (`thoughtsTokenCount`), which were billed but not counted.

- 7bee3ef: Runs pause for a person to approve sensitive tool calls and continue later.

  - A tool with `requiresApproval` never runs without a decision. `RunOptions.onApproval` (or `guardrails.onToolApproval`) decides inline; otherwise the run pauses before executing the turn and returns `status: 'paused'`, `pendingApprovals` and a JSON `checkpoint`. `cogitator.resume(agent, threadId | checkpoint, { decisions, defaultDecision, userId })` executes the approved calls, answers declined ones with the reason, and goes on. A new message on the thread instead declines the waiting calls.
  - Paused runs are kept per thread in the memory adapter's thread metadata (`ThreadRunCheckpointStore`), in process memory without memory (`InMemoryRunCheckpointStore`), or in `runCheckpoints`. Resuming by thread checks the caller (`THREAD_ACCESS_DENIED`); a thread with nothing paused answers the new `RUN_NOT_PAUSED` (409).
  - `agentAsTool` passes the caller's `userId` to the delegated run and declines its approvals unless given `onApproval`, instead of reporting a paused sub-run as success.
  - Server adapters answer paused runs with `status` / `pendingApprovals` (never the checkpoint), stream `approval-required`, and take `POST /agents/:name/resume` (plus a WebSocket `resume` message); Next.js has `createResumeHandler` and `pendingApprovals` / `approve()` / `deny()` in its hooks; channels ask in the chat and resume on "approve" / "deny <reason>" (also "да" / "нет").

  **Behaviour change:** `requiresApproval` used to be enforced only with constitutional guardrails and an `onToolApproval` callback; without them such tools ran unasked. They now pause the run. WebSocket `complete` events no longer include a paused run's checkpoint.

### Patch Changes

- Updated dependencies [a7cb81b]
- Updated dependencies [0933009]
- Updated dependencies [0933009]
- Updated dependencies [0933009]
- Updated dependencies [7bee3ef]
- Updated dependencies [7bee3ef]
- Updated dependencies [4964fb6]
  - @cogitator-ai/core@0.24.0
  - @cogitator-ai/types@0.27.0
  - @cogitator-ai/server-shared@0.3.0
  - @cogitator-ai/memory@0.9.1

## 0.2.0

### Minor Changes

- ed996c4: One agent can serve many users without them seeing each other's conversations or memory.

  - **Threads have owners.** The run that creates a thread records its `userId` (`thread.metadata.userId`). A run that passes a `threadId` continues it only for its owner and otherwise fails with the new `THREAD_ACCESS_DENIED` (403) before any history is loaded; a thread that cannot be read fails with `MEMORY_READ_FAILED` instead of being recreated without its owner. `RunOptions.threadAccess: 'shared'` opts out for threads your server derives itself (channels uses it, so group chats keep working). `assertThreadAccess`, `ensureThreadAccess`, `threadOwner` and `threadMetadata` are exported for your own endpoints.
  - **Memory is scoped by user.** `ContextBuilder.build({ userId })` leaves out facts, embeddings and knowledge graph nodes whose `metadata.userId` belongs to someone else; memory without an owner stays shared. The vector search filters in the adapter (`filter.userId` on the in-memory, Postgres and Qdrant adapters), so other users' memories cannot crowd out the user's own. Agent runs build the context for their `userId`, and the runtime now hands the context builder the memory adapter's facts and embeddings and the `memory.embedding` service, so `includeFacts`, `includeSemanticContext` and the `relevant`/`hybrid` strategies work in runs.
  - **Swarms and worker jobs** carry `userId` (`SwarmRunOptions.userId`, `addAgentJob(..., { userId })`) to every agent run.
  - **Server adapters** scope `/threads/:id` (read, append, clear) to the authenticated user and pass it to agent, stream, WebSocket and swarm runs. hono and koa now pass `auth`'s `userId` to runs at all (HTTP and WebSocket); next answers a run's `CogitatorError` with its status and `code` instead of 500, and chat streams cancel the run on client disconnect even after the Request object is no longer referenced. The shared OpenAPI spec lists the 403 of `/threads/:id` and agent runs.

  **Behaviour change:** threads created before, or by runs without a `userId`, have no owner and are open only to callers without one. Hand such a thread to a user by setting `metadata.userId` with `updateThread`.

### Patch Changes

- Updated dependencies [9ff5a06]
- Updated dependencies [ed996c4]
  - @cogitator-ai/types@0.26.0
  - @cogitator-ai/core@0.23.0
  - @cogitator-ai/memory@0.9.0
  - @cogitator-ai/server-shared@0.2.1

## 0.1.1

### Patch Changes

- Updated dependencies [480f2a3]
- Updated dependencies [c4a4252]
- Updated dependencies [f134b01]
- Updated dependencies [6404340]
- Updated dependencies [c1cd7a1]
- Updated dependencies [22f47c9]
- Updated dependencies [51d581e]
- Updated dependencies [5b12191]
- Updated dependencies [f36a121]
  - @cogitator-ai/core@0.22.0
  - @cogitator-ai/types@0.25.0
  - @cogitator-ai/memory@0.8.1

## 0.1.0

### Minor Changes

- 6fca176: New package: the Cogitator HTTP API as a [Tetsu](https://tetsujs.com) controller for Bun. `cogitatorController()` serves agents, memory threads, workflows and swarms with Zod-validated requests and responses, SSE streams through `@tetsujs/sse`, an optional WebSocket endpoint, errors in Tetsu's `{ status, message, error }` envelope with `CogitatorError` codes mapped to their HTTP status, an `auth` hook that can be documented with `secured()` from `@tetsujs/openapi`, per-user thread access through `authorizeThread`, and `until` to end streams and sockets when the server drains.

### Patch Changes

- Updated dependencies [4940750]
  - @cogitator-ai/core@0.21.1
