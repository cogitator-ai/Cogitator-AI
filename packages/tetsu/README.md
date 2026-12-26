# @cogitator-ai/tetsu

[Tetsu](https://tetsujs.com) adapter for the Cogitator AI runtime. The whole Cogitator HTTP API — agents, memory threads, workflows, swarms, SSE streams and a WebSocket — as one Tetsu controller, with Zod schemas that validate requests and responses and describe them in the OpenAPI document.

Tetsu runs on **Bun 1.4 or later**.

## Installation

```bash
bun add @cogitator-ai/tetsu @cogitator-ai/core @tetsujs/core @tetsujs/sse
```

`@cogitator-ai/workflows` and `@cogitator-ai/swarms` are optional: add them to serve the workflow and swarm endpoints. `@tetsujs/openapi` is optional too, for the generated document.

## Quick Start

```typescript
import { Agent, Cogitator } from '@cogitator-ai/core';
import { cogitatorController } from '@cogitator-ai/tetsu';
import { createApp, group } from '@tetsujs/core';
import { docs } from '@tetsujs/openapi';

const cogitator = new Cogitator({
  llm: { defaultModel: 'google/gemini-3.5-flash-lite' },
  memory: { adapter: 'memory' },
});

const chat = new Agent({
  name: 'chat',
  model: 'google/gemini-3.5-flash-lite',
  instructions: 'You are a helpful assistant.',
});

const app = createApp({
  routes: [
    group('/cogitator', { children: [cogitatorController({ cogitator, agents: { chat } })] }),
    docs({ info: { title: 'Agents', version: '1.0.0' } }),
  ],
});

Bun.serve({ ...app, port: 3000 });
```

```bash
curl -X POST http://localhost:3000/cogitator/agents/chat/run \
  -H 'Content-Type: application/json' -d '{"input": "Hello"}'
```

A run that waits on a slow tool or model can stay silent for longer than the `idleTimeout` of `Bun.serve` (10 seconds by default), after which Bun closes the connection. The controller keeps both kinds of answer open without any setting: the JSON routes (`run`, `resume`, workflow `run` and `resume`, swarm `run`) lift the idle timeout for their own request once its body is validated (`ctx.server.timeout(ctx.req, 0)`), and SSE streams write a heartbeat comment every `sseHeartbeatMs` (5 seconds by default). If you change `idleTimeout`, keep it above `sseHeartbeatMs` and at 5 seconds or more, since Bun cuts connections at once below that whatever is written.

## `cogitatorController(deps)`

A Tetsu controller named `Cogitator`: `operationId`s in the OpenAPI document are `cogitatorRunAgent`, `cogitatorGetThread` and so on.

| Option                | Type                                                | Description                                                                                                                                            |
| --------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `cogitator`           | `Cogitator`                                         | **Required.** The runtime                                                                                                                              |
| `agents`              | `Record<string, Agent>`                             | Agents by name                                                                                                                                         |
| `workflows`           | `Record<string, Workflow>`                          | Workflows by name                                                                                                                                      |
| `swarms`              | `Record<string, SwarmConfig>`                       | Swarms by name                                                                                                                                         |
| `auth`                | `(ctx) => AuthContext \| undefined` or hook         | Establishes the caller, see [Authentication](#authentication)                                                                                          |
| `anonymous`           | `'allow' \| 'deny'`                                 | Whether callers without a `userId` may use the API (default `'allow'`), see [Anonymous callers](#anonymous-callers)                                    |
| `authorizeThread`     | `(auth, threadId) => boolean`                       | Decides who may use a memory thread, see [Users and threads](#users-and-threads)                                                                       |
| `limits`              | `RunLimits`                                         | Caps on what a request may ask a swarm or workflow run for, see [Run limits](#run-limits)                                                              |
| `deps`                | `(ctx) => unknown \| Promise<unknown>`              | Builds the `deps` agent runs pass to their tools, see [Run deps](#run-deps)                                                                            |
| `websocket`           | `boolean \| { path?, maxRuns?, maxBufferedBytes? }` | Serve the WebSocket endpoint (default path `/ws`), see [WebSocket](#websocket)                                                                         |
| `until`               | `AbortSignal \| (() => AbortSignal)`                | Ends open streams and sockets, such as `draining` from `@tetsujs/lifecycle`                                                                            |
| `sseHeartbeatMs`      | `number`                                            | Heartbeat comment interval of SSE streams (default `5000`, `0` turns it off)                                                                           |
| `resumableStreams`    | `boolean \| ResumableStreamOptions`                 | Keep the streams of agent runs so a client that loses one reconnects with `Last-Event-ID`, see [Resumable streams](#resumable-streams). Off by default |
| `acceptContext`       | `boolean \| string[]`                               | Keys of a run `context` clients may send: none by default, a list, or `true` for any (the model reads it as data from the application)                 |
| `threadMessageRoles`  | `ThreadMessageRole[]`                               | Roles `POST /threads/:id/messages` accepts (default `user` and `assistant`)                                                                            |
| `workflowCheckpoints` | `CheckpointStore`                                   | Where workflow runs keep their checkpoints, for `options.checkpoint` and `/resume`, see [Checkpoints and resume](#checkpoints-and-resume)              |

## Endpoints

| Method   | Path                             | Description                                                         |
| -------- | -------------------------------- | ------------------------------------------------------------------- |
| `GET`    | `/health`                        | Liveness, without `auth`                                            |
| `GET`    | `/ready`                         | `{ status, checks }`, `503` when the memory is down, without `auth` |
| `GET`    | `/agents`                        | Agents with their description and tools                             |
| `POST`   | `/agents/:name/run`              | Run an agent and wait for the answer                                |
| `POST`   | `/agents/:name/stream`           | Run an agent over SSE                                               |
| `POST`   | `/agents/:name/resume`           | Resume a run paused for approvals                                   |
| `POST`   | `/agents/:name/resume/stream`    | Resume a paused run over SSE                                        |
| `POST`   | `/agents/:name/agui`             | Run or resume for an AG-UI client (AG-UI SSE)                       |
| `GET`    | `/tools`                         | Tools of every agent, as JSON Schema                                |
| `GET`    | `/threads/:id`                   | Messages of a thread, a page with `?limit&cursor`                   |
| `POST`   | `/threads/:id/messages`          | Append a message                                                    |
| `DELETE` | `/threads/:id`                   | Delete a thread                                                     |
| `GET`    | `/workflows`                     | Workflows with their nodes                                          |
| `POST`   | `/workflows/:name/run`           | Run a workflow                                                      |
| `POST`   | `/workflows/:name/stream`        | Run a workflow over SSE                                             |
| `POST`   | `/workflows/:name/resume`        | Resume a workflow from a checkpoint                                 |
| `POST`   | `/workflows/:name/resume/stream` | Resume a workflow over SSE                                          |
| `GET`    | `/swarms`                        | Swarms with their agents                                            |
| `POST`   | `/swarms/:name/run`              | Run a swarm                                                         |
| `POST`   | `/swarms/:name/stream`           | Run a swarm over SSE                                                |
| `GET`    | `/swarms/:name/blackboard`       | Configured blackboard sections                                      |
| `GET`    | `/ws`                            | WebSocket, when `websocket` is set                                  |

Request bodies:

```typescript
// POST /agents/:name/run, /agents/:name/stream
{
  input: string; // must contain more than whitespace, like threadId
  context?: Record<string, unknown>;
  threadId?: string;
  multitaskStrategy?: 'enqueue' | 'reject' | 'interrupt' | 'rollback'; // when the thread has a run going on
}

// POST /agents/:name/resume, /agents/:name/resume/stream
{
  threadId: string;
  decisions?: Record<string, { approved: boolean; reason?: string }>; // by tool call id
  defaultDecision?: { approved: boolean; reason?: string };
  responses?: Record<string, unknown>; // answers by interrupt id
}

// POST /swarms/:name/run, /swarms/:name/stream
{ input: string; context?: Record<string, unknown>; threadId?: string; timeout?: number } // timeout at most 2147483647 ms, held to limits.swarmTimeout

// POST /workflows/:name/run, /workflows/:name/stream
{ input?: Record<string, unknown>; options?: { maxConcurrency?: number; maxIterations?: number; checkpoint?: boolean } } // held to limits, checkpoint: true only with workflowCheckpoints

// POST /workflows/:name/resume, /workflows/:name/resume/stream
{ checkpointId: string; options?: { maxConcurrency?: number; maxIterations?: number } } // held to limits

// POST /threads/:id/messages
{ role: 'user' | 'assistant' | 'system'; content: string; metadata?: Record<string, unknown> } // system only with threadMessageRoles
```

The schemas are refined with the validators every Cogitator adapter shares (`@cogitator-ai/server-shared`), so Tetsu refuses the same bodies as Express, Fastify, Hono, Koa and Next, under its own `VALIDATION_FAILED` envelope. A run sends `context` to the model as data the application supplied and the model reads a `system` thread message as operator instructions, so both are refused unless the controller accepts them: `acceptContext` lists the `context` keys clients may send (or `true` for any), and `threadMessageRoles` the roles they may add (`user` and `assistant` by default). A body that is not JSON (`text/plain`, a form) is refused with `415 UNSUPPORTED_MEDIA_TYPE` before it is read, since browsers send those across origins without a CORS preflight. `options.checkpoint: true` fails validation unless the controller has `workflowCheckpoints`, see [Checkpoints and resume](#checkpoints-and-resume).

`GET /threads/:id` answers the whole thread, or one page of it with `?limit=50`: the newest 50 messages (oldest first within the page) and a `nextCursor`. Pass it back as `?limit=50&cursor=<nextCursor>` for the 50 before them, until an answer has no `nextCursor`. Messages written in the same millisecond are neither skipped nor repeated across pages. A `limit` outside 1 to 1000 or a cursor the server did not give answers `422 VALIDATION_FAILED`.

`POST /agents/:name/run` and `/resume` answer `{ output, threadId, usage, toolCalls, status, traceId }` plus, when they apply, `reasoning`, `pendingApprovals`, `structured`, `structuredError`, `truncated`, `blocked` and `iterationLimitReached`: the same object as every other adapter, built by `toAgentRunResponse()` of `@cogitator-ai/server-shared`. It never carries the system prompt, the history, trace spans or the checkpoint of a paused run. Swarm routes close the swarm they build once the run ends, so a distributed swarm leaves no Redis connections behind, and `GET /swarms` lists every agent, a router and pipeline stages included.

### Checkpoints and resume

`workflowCheckpoints` takes any `CheckpointStore` of `@cogitator-ai/workflows`, such as `PostgresCheckpointStore` or `RedisCheckpointStore`. With it, a run with `options.checkpoint: true` saves its checkpoints there as the caller's, the `userId` that `auth` returned (none for an anonymous caller), and its answer and `workflow_completed` event carry the last one as `checkpointId`. Without it such a run is refused with `422 VALIDATION_FAILED`.

`POST /workflows/:name/resume` takes `{ checkpointId: string; options?: { maxConcurrency?: number; maxIterations?: number } }`, passes over the nodes the checkpoint completed and runs the rest. It answers like `/run`, and `/resume/stream` streams like `/stream`. The `limits` hold as on `/run`, and the resumed run keeps saving checkpoints, so it can be resumed again. A checkpoint that is missing, belongs to another user or to another workflow answers `404 CHECKPOINT_NOT_FOUND` before anything runs, on `/resume/stream` before the stream opens. Without `workflowCheckpoints` every resume answers `404 CHECKPOINT_NOT_FOUND`. A run that fails answers its error with the last checkpoint it saved as `checkpointId`, next to `error` and `message` (`{ status, message, error, checkpointId }`), and a failed stream sends a `workflow_failed` event with `{ checkpointId }` right before its `error` event, so the client resumes the failed run from there. A resume that fails again names the checkpoint to resume from, its own last one or, when it saved none, the one it started from. A failed run with a checkpoint is answered by the controller itself, so the application's own `onError` hooks do not see its error: a `CogitatorError` keeps its status and code, an `HttpError` a node throws keeps its status and body, and any other error becomes `500 INTERNAL_SERVER_ERROR`, reported to `reportError`. Throw an `HttpError` or a `CogitatorError` from a node to choose the answer. A failed run without a checkpoint throws its error as it is, for those hooks.

```typescript
import { PostgresCheckpointStore } from '@cogitator-ai/workflows';

cogitatorController({
  cogitator,
  workflows: { shipping },
  auth,
  workflowCheckpoints: new PostgresCheckpointStore({ client: pool }),
});
```

## Errors

Every error is answered in Tetsu's envelope:

```json
{ "status": 404, "message": "Agent 'ghost' not found", "error": "AGENT_NOT_FOUND" }
```

| Status  | `error`                                                    | When                                                                                                                                                     |
| ------- | ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 400     | `MALFORMED_JSON`                                           | The body is not valid JSON                                                                                                                               |
| 401     | `UNAUTHORIZED`                                             | `auth` returned `undefined`, threw something other than an `HttpError` (an expired token), or `anonymous: 'deny'` met a caller without `userId`          |
| 403     | `THREAD_ACCESS_DENIED`                                     | The thread belongs to another user                                                                                                                       |
| 403     | `THREAD_FORBIDDEN`                                         | `authorizeThread` refused the thread                                                                                                                     |
| 404     | `AGENT_NOT_FOUND`, `WORKFLOW_NOT_FOUND`, `SWARM_NOT_FOUND` | No such name                                                                                                                                             |
| 404     | `CHECKPOINT_NOT_FOUND`                                     | A workflow resume named a checkpoint that is missing, of another user or of another workflow                                                             |
| 409     | `BLACKBOARD_DISABLED`                                      | The swarm has no blackboard                                                                                                                              |
| 409     | `RUN_NOT_PAUSED`                                           | A resume named a thread without a paused run                                                                                                             |
| 409     | `THREAD_BUSY`, `RUN_INTERRUPTED`                           | The thread has a run going on and the run's `multitaskStrategy` is `reject`, or a newer run with `interrupt` or `rollback` stopped this one              |
| 410     | `INTERRUPT_EXPIRED`                                        | A resume answered a question after its `expiresAt`                                                                                                       |
| 413     | `BODY_TOO_LARGE`                                           | The body is over the application's body limit                                                                                                            |
| 415     | `UNSUPPORTED_MEDIA_TYPE`                                   | The body is not JSON (`text/plain`, a form)                                                                                                              |
| 499     | `CLIENT_CLOSED_REQUEST`                                    | The client left before a `/run` or `/resume` answer was ready                                                                                            |
| 422     | `VALIDATION_FAILED`                                        | The body, the path or the query failed its schema, a `context` key or a thread message role the controller does not accept, `issues` lists every problem |
| 501     | `PACKAGE_NOT_INSTALLED`                                    | `@cogitator-ai/workflows` or `@cogitator-ai/swarms` is missing                                                                                           |
| 503     | `MEMORY_NOT_CONFIGURED`                                    | A thread endpoint was called on a runtime with no `memory` config                                                                                        |
| 504     | `RUN_TIMEOUT`                                              | A swarm ran past its timeout                                                                                                                             |
| 4xx/5xx | the `CogitatorError` code                                  | The run failed, e.g. `429 LLM_RATE_LIMITED` with `Retry-After`                                                                                           |
| 500     | `INTERNAL_SERVER_ERROR`                                    | Anything else, the detail goes to `reportError`, never to the client                                                                                     |

Statuses, codes and `Retry-After` come from the taxonomy every Cogitator adapter shares (`describeHttpError()` of `@cogitator-ai/server-shared`): a `CogitatorError` answers its own `statusCode` or the status of its code, with `Retry-After` in whole seconds when the provider said when to retry, and a swarm that ran out of time answers `504 RUN_TIMEOUT`. Tetsu keeps its own envelope for them.

Only a `CogitatorError` and a swarm timeout keep their message and code. Any other error reaches the client only as a generic internal error: `500 INTERNAL_SERVER_ERROR` in JSON, Tetsu's own envelope, and `Internal server error` with code `INTERNAL_ERROR` in stream `error` events and WebSocket errors, the code the streams and sockets of every Cogitator adapter send. The `error` field of workflow `node_error` and swarm `agent_error` events carries the same `Internal server error`. Its text, which can carry connection strings or file paths, never leaves the server.

Every route mounts an `onError` hook made by `cogitatorErrors()`. Mount another on the application to answer `CogitatorError`s and swarm timeouts from your own routes the same way:

```typescript
import { cogitatorErrors } from '@cogitator-ai/tetsu';

createApp({ hooks: { onError: [cogitatorErrors()] }, routes });
```

## Authentication

`auth` runs as a `beforeParse` hook, so a refused request costs no body parsing. It receives the Tetsu context and returns the caller, or `undefined` to answer `401`. Any other error it throws or rejects with, such as a token that fails to verify, answers `401` too, never a `500`. Throw an `HttpError` to answer with another status. `/health` and `/ready` stay open for probes.

```typescript
cogitatorController({
  cogitator,
  agents: { chat },
  auth: (ctx) => {
    const token = ctx.req.headers.get('authorization')?.replace(/^Bearer /, '');
    const user = token ? sessions.find(token) : undefined;
    return user && { userId: user.id, roles: user.roles };
  },
});
```

The caller's `userId` is passed to every run, so tools (`context.userId`) know who is asking, and runs and thread endpoints are scoped to the caller; see [Users and threads](#users-and-threads).

To have the OpenAPI document describe the scheme and the `401`, build the hook with `callerHook()` and wrap it in `secured()`. The same hook can guard your own routes, where the caller is `ctx.cogitatorAuth`:

```typescript
import { callerHook, cogitatorController } from '@cogitator-ai/tetsu';
import { controller, createApp, group, route } from '@tetsujs/core';
import { secured } from '@tetsujs/openapi';

const signedIn = secured(callerHook(authenticate), {
  name: 'bearerAuth',
  scheme: { type: 'http', scheme: 'bearer' },
  error: 'UNAUTHORIZED',
});

const me = controller('Me', () => ({
  profile: route({
    method: 'GET',
    path: '/me',
    hooks: { beforeParse: [signedIn] },
    handler: (ctx) => profiles.get(ctx.cogitatorAuth?.userId ?? ''),
  }),
}));

createApp({
  routes: [
    me(),
    group('/agent', { children: [cogitatorController({ cogitator, agents, auth: signedIn })] }),
  ],
});
```

### Anonymous callers

By default a caller without a `userId` (no `auth`, or `auth` returned `{}`) may use the API as an anonymous user. With `anonymous: 'deny'` such a caller gets `401 UNAUTHORIZED` on every route and on the WebSocket handshake. `/health` and `/ready` stay open for probes, and so do the `docs()` routes of your application, which the controller does not guard. `auth` returning `undefined` answers `401` under either policy. A path the application does not serve, and a method a path does not take, are answered by the application before any route runs, with Tetsu's own `404` and `405`, so the controller cannot put `auth` in front of them.

```typescript
cogitatorController({ cogitator, agents, auth, anonymous: 'deny' });
```

Wrap the caller hook in `secured()`, as above, to have the OpenAPI document describe that `401`.

## Users and threads

### Multiple users

A thread belongs to the user whose run or message created it, recorded as its `userId`. Runs and the thread endpoints only let that user in: another user's `threadId` answers `403 THREAD_ACCESS_DENIED` and leaves the thread untouched. Callers without a `userId` share the threads that have no owner, and cannot open an owned one.

- The thread endpoints use `cogitator.getMemory()`, which connects the configured memory adapter on first use, so they work on a fresh server before any agent has run.
- `GET` and `DELETE /threads/:id` check the owner first; a thread that does not exist yet reads as empty.
- `POST /threads/:id/messages` creates a missing thread owned by the caller.
- A run or stream on another user's thread is refused before the model is called; a stream ends with an `error` event carrying `THREAD_ACCESS_DENIED`.

So whenever several people share a server, have `auth` return a `userId`.

### `authorizeThread`

On top of ownership, `authorizeThread` is checked on the thread endpoints and on every run, stream and WebSocket run that names a `threadId`, before the model is called:

```typescript
cogitatorController({
  cogitator,
  agents: { chat },
  auth,
  authorizeThread: (auth, threadId) => threadId.startsWith(`${auth?.userId}:`),
});
```

Use it for rules ownership does not express, such as thread ids your server hands out. It runs after the body is validated and before the owner check, on `GET`, `DELETE` and `POST /threads/:id/messages`, agent runs, streams and resumes, swarm runs and streams, and WebSocket runs and resumes, and `false` answers `403 THREAD_FORBIDDEN` without starting a run (an `error` frame with that code over the WebSocket).

## Run deps

`deps` builds what an agent's tools get as `context.deps`: a database handle, the tenant, a client with the caller's credentials. The model never sees them, and they never come from the request body.

```typescript
cogitatorController({
  cogitator,
  agents,
  auth,
  deps: async (ctx) => ({ db: await pool.connect(), tenant: ctx.req.headers.get('x-tenant') }),
});
```

Agent runs, streams and resumes call it once per request, after `auth` and `authorizeThread`, so an error it throws is answered before a stream opens. A WebSocket connection calls it once, with its handshake, never for each run: every agent run and resume on the connection gets what it built, which lives as long as the connection. A Tetsu context belongs to its request, not to the connection that outlives it. An error it throws refuses the handshake, as `500` unless it is an `HttpError`, and no socket opens.

## Run limits

`limits` caps what a request may ask a run for: `swarmTimeout` (ms) for swarm runs, `workflowMaxIterations` and `workflowMaxConcurrency` for workflow runs, over HTTP, SSE and WebSocket alike. A request that asks for more is held to the cap, and one that asks for nothing gets the cap. Each limit must be a positive integer, or building the controller throws.

```typescript
cogitatorController({
  cogitator,
  swarms: { research: researchSwarm },
  workflows: { pipeline },
  limits: { swarmTimeout: 120_000, workflowMaxIterations: 50, workflowMaxConcurrency: 4 },
});
```

The request schemas show each limit as the default of the field it caps, with a description, and not as a `maximum`: a larger value is held to the limit, not refused. A swarm that runs past its timeout answers `504 RUN_TIMEOUT`.

## Approvals

A tool with `requiresApproval` pauses the run before it executes. `POST /agents/:name/run` then answers with `status: 'paused'` and the calls waiting for a decision; the run's checkpoint stays on the server, stored by the runtime per thread:

```json
{
  "output": "Let me refund that.",
  "threadId": "thread_…",
  "status": "paused",
  "pendingApprovals": [
    {
      "toolCallId": "call_1",
      "toolName": "refund",
      "arguments": { "order": "A-1", "amount": 500 },
      "description": "Refund an order",
      "sideEffects": ["payment"]
    }
  ],
  "usage": { "inputTokens": 10, "outputTokens": 5, "totalTokens": 15 },
  "toolCalls": []
}
```

A stream that pauses sends `{"type":"approval-required","threadId":"…","approvals":[…]}` right before `finish`. Continue with the decisions:

```bash
curl -X POST localhost:3000/cogitator/agents/support/resume \
  -H 'content-type: application/json' \
  -d '{ "threadId": "thread_…", "decisions": { "call_1": { "approved": true } } }'
```

Approved calls run, declined ones answer the model with the `reason`, and calls without a decision (and no `defaultDecision`) pause the run again. `/agents/:name/resume/stream` streams the rest of the run like `/stream`. Only the user the run belongs to can resume it (`403 THREAD_ACCESS_DENIED` otherwise; `authorizeThread` is checked too), and a thread without a paused run answers `409 RUN_NOT_PAUSED`. Over the WebSocket, send `{ type: 'resume', id?, payload: { name, threadId, decisions?, defaultDecision? } }`.

A tool can also ask the user a question with `context.interrupt()`, which pauses the run the same way. The answer then carries `interrupts` (`{ id, kind, reason, message, responseSchema?, expiresAt?, toolCallId?, toolName? }`), the stream sends `{"type":"interrupt-required","threadId":"…","interrupts":[…]}` instead of `approval-required`, and the client resumes with the answers by interrupt id in `responses`, over HTTP and the WebSocket alike. An answer that does not match its `responseSchema` is refused with `400 INTERRUPT_ANSWER_INVALID`, and one sent after `expiresAt` with `410 INTERRUPT_EXPIRED` (`/resume/stream` sends both as an `error` event with that `code`).

A run or stream body, and a WebSocket `run` payload, may name a `multitaskStrategy` for a thread that already has a run going on in this Cogitator: `enqueue` waits for that run, `reject` refuses the new run with `THREAD_BUSY`, `interrupt` stops the running one (it fails with `RUN_INTERRUPTED`) and `rollback` stops it and branches from where it started. `/run` answers both codes with `409`. A stream has already answered `200` and sent `start` when its run meets the other runs of the thread, so it gets them as an `error` event instead (`{"type":"error","message":"…","code":"THREAD_BUSY"}`), and the WebSocket as an `error` frame with that `code`. Without one the Cogitator's `multitaskStrategy` applies. Swarm bodies have no thread queue: `multitaskStrategy` is left out of their schema and ignored.

## Triggers and inbox (experimental)

Give the controller the runtime's trigger manager as `triggers` and it serves the routes of API triggers, webhooks and the inbox of their results. Start the manager yourself.

```typescript
const cog = new Cogitator({ experimental_triggers: { agents, routines } });
const triggers = cog.experimental_triggers;
await triggers?.start();

group('/cogitator', {
  children: [cogitatorController({ cogitator: cog, agents, triggers, auth })],
});
```

| Route                        | Auth                                                                      | Body                                                             |
| ---------------------------- | ------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `POST /triggers/:id/fire`    | the trigger's own bearer token                                            | `{ "text": "..." }`, read raw                                    |
| `POST /triggers/:id/webhook` | the sender's signature (HMAC, GitHub, Mailgun, Postmark, SendGrid, Slack) | any content type, read raw                                       |
| `GET /inbox`                 | `auth` and `anonymous`                                                    | `?status=unread&kind=failure&routineId=...&limit=20&before=<ms>` |
| `PATCH /inbox/:id`           | `auth` and `anonymous`                                                    | `{ "status": "read" \| "unread" \| "archived" }`                 |

The two trigger routes authenticate themselves, so they run neither `auth`, nor the anonymous policy, nor the JSON body check: a trigger checks the token or the signature over the body exactly as it came, kept by Tetsu as `rawBody` for any content type (JSON, forms, multipart) up to 10 MiB and never parsed or re-serialized. A larger body answers `413 PAYLOAD_TOO_LARGE`. They are provider-facing, so they answer with the status, JSON body and headers of the trigger manager, `{ error: { code, message } }` on a refusal, not the Tetsu envelope. The inbox routes are guarded like every other route and answer refusals in the Tetsu envelope: a query or body that breaks their schemas gets `422 VALIDATION_FAILED`, a caller sees and changes only the items of its `userId`, a caller without one gets `401 UNAUTHORIZED` unless `anonymous` is set to `'allow'` explicitly (then the items without a user), and another user's item answers `404 NOT_FOUND`. The OpenAPI document describes all four. Without `triggers` none of these routes exist.

## Streaming

`/stream` endpoints answer with `text/event-stream` through `@tetsujs/sse`: keep-alive comments every `sseHeartbeatMs` (5 seconds by default, under the 10 second `idleTimeout` of `Bun.serve`), backpressure, and the run is aborted when the client goes away. Events follow the Cogitator stream protocol shared with the other adapters, one JSON object per `data:` line, ending with `data: [DONE]`:

```
data: {"type":"start","messageId":"msg_…","threadId":"thread_…"}
data: {"type":"text-start","id":"txt_1"}
data: {"type":"text-delta","id":"txt_1","delta":"Let me check."}
data: {"type":"text-end","id":"txt_1"}
data: {"type":"tool-call-start","id":"call_1","toolName":"get_weather"}
data: {"type":"tool-call-delta","id":"call_1","argsTextDelta":"{\"city\":\"Paris\"}"}
data: {"type":"tool-call-end","id":"call_1"}
data: {"type":"tool-result","id":"res_…","toolCallId":"call_1","result":"Sunny"}
data: {"type":"text-start","id":"txt_2"}
data: {"type":"text-delta","id":"txt_2","delta":"Sunny in Paris."}
data: {"type":"text-end","id":"txt_2"}
data: {"type":"finish","messageId":"msg_…","usage":{"inputTokens":12,"outputTokens":30,"totalTokens":42},"threadId":"thread_…","status":"completed"}
data: [DONE]
```

Each event matches `StreamEventSchema` from `@cogitator-ai/server-shared`, which a client can parse events with (see [OpenAPI](#openapi) for the event schemas in the document).

`start` names the run's thread: the `threadId` of the request, or the thread the controller opened for it, so a client that sent none continues the conversation with this one even if the stream breaks. `finish` repeats it with `status` and the other outcome fields of the JSON answer.

An agent with `reasoning: { summary: true }` also streams its reasoning summary as `reasoning-start`, `reasoning-delta` and `reasoning-end` events. A text or reasoning part opens with its first delta and is closed before a part of the other kind, a tool call or `finish`, so parts never overlap and text after a tool call starts a new part. An answer the model gave in one piece arrives as one text part before `finish`, and a resumed run that pauses again sends `approval-required` before `finish`. `POST /agents/:name/run` returns the summary as `reasoning`, and `usage` gains `reasoningTokens`, `cachedInputTokens` and `cacheWriteTokens` when the provider reports them. The `finish` event of an agent stream carries the same `usage` as the JSON answer, these counts included.

A run that fails ends with `{"type":"error","message":"…","code":"…"}` instead of `finish`. A `CogitatorError` keeps its message and code, anything else is sent as `"message":"Internal server error","code":"INTERNAL_ERROR"` and reported to the application's `reportError` with `source: "stream"`. Workflow streams send `workflow` events (`node_started`, `node_completed`, `node_error`, `node_progress`, `workflow_completed`, and `workflow_failed` with `{ checkpointId? }` right before the `error` event of a failed run), swarm streams send `swarm` events (`agent_start`, `agent_complete`, `agent_error`, `message`, every event the swarm itself emits under its own name, such as `swarm:start` or `agent:message`, and `swarm_completed`).

Validation (`415`, `422`), `401`, `404` and the `403 THREAD_FORBIDDEN` of `authorizeThread` are answered as JSON before the stream opens. Whether the thread belongs to the caller is checked by the run itself, so another user's thread ends an open stream with an `error` event, `"code":"THREAD_ACCESS_DENIED"`, instead of `finish`.

## Resumable streams

With `resumableStreams` on, a client that loses the stream of `/agents/:name/stream` or `/agents/:name/resume/stream` (a flaky network, a tab that went to sleep) gets back what it missed, and the run goes on while it is away:

```typescript
cogitatorController({
  cogitator,
  agents: { chat },
  resumableStreams: true,
});
```

- Every event carries an SSE `id`, `<streamId>:<seq>` with `seq` from 1 up. Heartbeat comments carry none.
- A client that disconnects no longer stops the run. Its events keep going into the store.
- The same route with `Last-Event-ID: <id>` reconnects instead of starting a run, and the body is not read: the answer replays the events after that id with their ids, then follows the run to `finish` (and `data: [DONE]`) or `error`. Several clients may follow one stream. `?lastEventId=<id>` works too, for clients that cannot set headers, but it puts the id into URLs and access logs, so prefer the header.
- `DELETE /agents/:name/stream/:streamId` cancels the run (`204`): its stream ends with an `error` event `STREAM_CANCELLED`. The stream id is the part of an event id before the last `:`.
- A stream is bound to the caller who started it: every field of what `auth` returned (user id, roles, permissions, metadata such as a tenant), so callers without a user id are told apart too. Give `owner: (auth) => key` to bind it to fewer fields, such as the user id alone when the identity carries a token expiry. Anyone else, an unknown or expired stream and an event id the stream never sent get `404 STREAM_NOT_FOUND` before any SSE header, an id that is not `<streamId>:<seq>` gets `400 INVALID_INPUT`. `authorizeThread` is asked about the stream's thread on every reconnect and cancel (`403 THREAD_FORBIDDEN`).
- A reconnect after events that are no longer kept (more than `maxEvents` since) gets one `error` event with `STREAM_RESUME_GAP`: fetch the thread (`GET /threads/:id`) to catch up. A client that reads slowly holds at most `maxEvents` events and catches up from the store.
- A run nobody follows for `detachedTimeoutMs` (5 minutes by default) is stopped, so a client that never comes back does not run up cost, and so is every run when `until` aborts, or the `until` of the controller fires. Such a stream ends with an `error` event `STREAM_ABORTED`.
- A stream whose run goes on is never evicted: when `maxStreams` streams all go on, a new one is refused with `503 STREAM_LIMIT_REACHED`.
- A malformed id fails validation like any other request (`422 VALIDATION_FAILED`), and the refusals come in the Tetsu envelope (`{ status, message, error }`).

`true` keeps the events in the memory of the process: 1000 events of each stream, a finished stream for 5 minutes, 1000 streams at once (`maxEvents`, `retentionMs`, `maxStreams`). Behind a load balancer with several processes, pass a `store` they share (`StreamReplayStore` from `@cogitator-ai/server-shared`, backed by Redis or similar with pub/sub), so a reconnect or a cancel that lands on another process reaches the stream and its run. Off by default: no ids, and a client that disconnects stops the run.

## WebSocket

```typescript
cogitatorController({ cogitator, agents, auth, websocket: true });
```

The handshake runs `auth` and the `anonymous` policy like any route, and builds the connection's `deps` once: every run and resume on the socket shares them, and none rebuilds them. Workflow and swarm runs are held to `limits`, and runs that name a thread are checked by `authorizeThread`. A socket runs several agents, workflows and swarms at once, told apart by the `id` of the frame that started each, and every frame the server sends for a run carries that `id`. A `run` or `resume` with the `id` of a run still going, or a second one without an `id`, gets an error with `code: 'RUN_IN_PROGRESS'`. Past `maxRuns` runs at once (8 by default) a new one gets `code: 'TOO_MANY_RUNS'`, so one handshake cannot open any number of model runs. `maxRuns` and `maxBufferedBytes` hold for each socket, not for a user who opens many: cap sockets or runs per user in `auth` or a rate limiter in front of the app. The runs of a socket share the `deps` built at the handshake and run at the same time, so `deps` holding a connection or transaction must be safe to use from several runs at once, and two runs on one thread are no longer queued behind each other.

```typescript
cogitatorController({
  cogitator,
  agents,
  websocket: { path: '/ws', maxRuns: 4, maxBufferedBytes: 1024 * 1024 },
});
```

A client that reads slowly gets every frame in order: once the socket pushes back, the frames after it wait on the server and go out as it drains. When more than `maxBufferedBytes` wait (4 MiB by default), or Bun drops a frame, the socket is closed with code `1008`, which cancels its runs, rather than losing frames in the middle of a run. Both options must be positive integers, or building the controller throws.

| Client sends                                                                                                  | Server answers                                                                                                                                              |
| ------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `{ type: 'run', id?, payload: { type: 'agent' \| 'workflow' \| 'swarm', name, input, context?, threadId? } }` | `event` frames: `token`, `reasoning`, `tool-call`, `tool-result`, then `complete` with the result (for an agent, the JSON answer of `/run`), or `cancelled` |
| `{ type: 'resume', id?, payload: { name, threadId, decisions?, defaultDecision?, responses? } }`              | the same frames for an agent run paused for [approvals](#approvals) or questions                                                                            |
| `{ type: 'stop', id? }`                                                                                       | `cancelled` for the run of that `id` at once, or for every run of the socket without an `id`                                                                |
| `{ type: 'ping', id? }`                                                                                       | `{ type: 'pong', id }`                                                                                                                                      |

Errors arrive as `{ type: 'error', id, error, code }` and leave the socket open. An invalid frame gets `code: 'INVALID_MESSAGE'`, a swarm that ran out of time `code: 'RUN_TIMEOUT'`, and an error that is not a `CogitatorError` is sent as `Internal server error` with `code: 'INTERNAL_ERROR'`. Closing the socket cancels its runs. A cancelled run sends nothing after `cancelled`, even one that notices the stop only later, such as a workflow node still running, its `id` is free for a new run at once, and it keeps its place among the `maxRuns` until it ends. A `stop` whose `id` matches no run does nothing. Bun's server-level options such as `maxPayloadLength` are set where the app is served:

```typescript
Bun.serve({ ...app, websocket: { ...app.websocket, maxPayloadLength: 1024 * 1024 } });
```

## Shutdown

Streams and sockets can stay open for minutes. Pass the `draining` signal of `@tetsujs/lifecycle` so a stopping server ends them and clients reconnect to one that stays:

```typescript
import { onShutdownSignals } from '@tetsujs/lifecycle';

let shutdown: ReturnType<typeof onShutdownSignals> | undefined;

const app = createApp({
  routes: cogitatorController({ cogitator, agents, until: () => shutdown?.draining }),
});
const server = Bun.serve({ ...app });
shutdown = onShutdownSignals(server);
```

## OpenAPI

Request and response schemas are Zod, so `docs()` and `openapi()` from `@tetsujs/openapi` describe every route, the run failures a `CogitatorError` can produce, the thread page query, the `limits` as field defaults, and the schemes of a `secured()` caller hook. `@tetsujs/openapi` has no way yet to give a route a `text/event-stream` body, so the SSE endpoints come out with a description and no body schema, and the WebSocket endpoint with its description only. To have the stream events in the document, build it with `openapi()` and pass it through `documentStreamEvents` from `@cogitator-ai/server-shared`, which adds the `StreamEvent` components and gives every `/stream` route that body:

```ts
import { openapi } from '@tetsujs/openapi';
import { documentStreamEvents } from '@cogitator-ai/server-shared';

const document = documentStreamEvents(openapi(app, { info }).document);
```

`docs()` builds its document itself and takes no transform, so the document it serves leaves the stream bodies out.

The request and response schemas (`RunBody`, `ResumeBody`, `AgentRunResponse`, `SocketMessage`, …) and their TypeScript types (`AgentRunRequest`, `AgentRunResponseBody`, `WebSocketClientMessage`, …) are exported for clients and your own routes, along with `ThreadQuery`, the error helpers `cogitatorErrorResponse()`, `cogitatorErrorStatus()` and `describeError()`, and the `RunLimits` and `AnonymousPolicy` types.

## Testing

The package is tested with `bun test`: handlers called with `testCtx()`, and the full pipeline through `serve()` from `@tetsujs/core/testing`, including SSE, WebSocket and `assertDescribed()` checks against the OpenAPI document.

```bash
pnpm --filter @cogitator-ai/tetsu test
```

## Example

[`examples/integrations/08-tetsu-server.ts`](https://github.com/cogitator-ai/Cogitator-AI/blob/main/examples/integrations/08-tetsu-server.ts) — an app with its own users, its own MCP server for its domain tools, and an agent that acts for the signed-in user:

```bash
bun examples/integrations/08-tetsu-server.ts
```

## Documentation

Full guide: [cogitator.app/docs/server-adapters/tetsu](https://cogitator.app/docs/server-adapters/tetsu)

## License

MIT
