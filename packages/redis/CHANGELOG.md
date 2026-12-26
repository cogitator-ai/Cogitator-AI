# @cogitator-ai/redis

## 0.6.1

### Patch Changes

- [#442](https://github.com/cogitator-ai/Cogitator-AI/pull/442) [`dbcd8ca`](https://github.com/cogitator-ai/Cogitator-AI/commit/dbcd8ca11be72e7214bc858182a3574922691511) - Three small fixes. A `.env` line with nothing but a comment after `=` is empty now: `OPENAI_API_KEY= # put your key here` used to give the comment as the key. `lazyConnect` works for a Redis cluster, which used to connect at once whatever the option said. A `mistral` or `mixtral` model that names no provider belongs to `mistral`, not `meta`.

## 0.6.0

### Minor Changes

- [#223](https://github.com/cogitator-ai/Cogitator-AI/pull/223) [`db16bbc`](https://github.com/cogitator-ai/Cogitator-AI/commit/db16bbc5f7c49b052382ea8dd4c0ba597216d913) - Memory adapters share one contract, checked by a conformance suite, and threads can be listed.

  - `MemoryAdapter.listThreads(options)` pages through threads by update time, filtered by agent, metadata values (compared by type) and update time, with an opaque cursor. Every built-in adapter implements it in the database: Redis keeps an index of threads by update time and adds threads written by earlier versions to it the first time threads are listed. Adapters of your own need to implement it.
  - Every adapter now keeps the same contract: `addEntry` into a thread that does not exist fails (InMemory, Redis and MongoDB used to store an orphan entry), `updateThread` is atomic under concurrent calls (SQLite, Redis and MongoDB could lose an update), entries with one `createdAt` come back in the order they were added, a negative or fractional `getEntries` limit fails, `createThread` with an empty id fails, a field that was never set comes back absent instead of `null` (Postgres), and InMemory returns copies instead of the objects it stores.
  - `SessionManager.list()` finds sessions with `listThreads` and no longer keeps an index thread. `indexRefreshInterval` is deprecated and ignored.
  - `@cogitator-ai/test-utils` ships `memoryAdapterConformanceCases` and `embeddingAdapterConformanceCases`, framework-agnostic suites that check an adapter or embedding store against this contract. `MockMemoryAdapter` implements `listThreads`.
  - `RedisClient` gains `eval(script, numKeys, ...args)`, run on prefixed keys.

  Upgrading a database that already holds data:

  - Postgres builds its new indexes on `threads` (agent and update time, update time alone, a GIN index on `metadata`) when the adapter connects, which blocks writes to `threads` while each one builds. On a large table create them first with `CREATE INDEX CONCURRENTLY` under the same names (`idx_threads_agent_updated`, `idx_threads_updated`, `idx_threads_metadata`) so connecting finds them in place. The new `entries.seq` column is added without rewriting the table: entries written before it keep their order by `createdAt`.
  - MongoDB filters on metadata keys that contain a dot with `$getField`, which needs MongoDB 5.0 or later.
  - Redis lists threads through an index it fills the first time threads are listed, and again when the index is gone.

## 0.5.3

### Patch Changes

- [#199](https://github.com/cogitator-ai/Cogitator-AI/pull/199) [`fd99224`](https://github.com/cogitator-ai/Cogitator-AI/commit/fd992243b89f3941f76c2acb607b59468a35480a) - Packages declare `"sideEffects": false`, so bundlers can leave out the modules an app does not use. None of them runs code at import time that depends on being kept. The repository URL in each package.json uses the `git+https` form npm expects.

## 0.5.2

### Patch Changes

- [#136](https://github.com/cogitator-ai/Cogitator-AI/pull/136) [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281) - CommonJS consumers can load the packages again. The exports maps only had an `import` condition, so `require('@cogitator-ai/core')` from NestJS, Jest in CommonJS mode or a script outside `"type": "module"` failed with `ERR_PACKAGE_PATH_NOT_EXPORTED`, although Node 22.12+ can `require()` these ES modules. Every entry now ends with a `default` condition pointing at the same file.

- [#136](https://github.com/cogitator-ai/Cogitator-AI/pull/136) [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281) - Explicit `host`, `port`, `password` and `db` now win over what `url` says, as they do in `@cogitator-ai/worker`. ioredis lets the url win, so `{ url: 'redis://cache:6379/0', db: 3 }` wrote to database 0 and tenants configured apart shared one keyspace. `createConfigFromEnv` no longer adds a default `localhost` host next to `REDIS_URL`, and `REDIS_PASSWORD` overrides the password in `REDIS_URL`.

- [#136](https://github.com/cogitator-ai/Cogitator-AI/pull/136) [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281) - `ioredis` is now only an optional peer dependency of `@cogitator-ai/redis`, no longer an optional dependency, so installing a package that builds on it (such as `@cogitator-ai/memory`) no longer pulls in a Redis client the app does not use. Apps that talk to Redis install it themselves with `pnpm add ioredis`, as the README already says, and `createRedisClient` throws that install hint when it is missing.

## 0.5.1

### Patch Changes

- [#117](https://github.com/cogitator-ai/Cogitator-AI/pull/117) [`0caa714`](https://github.com/cogitator-ai/Cogitator-AI/commit/0caa714e0d52b0effb983f63c5edca499a22235b) - npm keywords for every package, so a search for what a package does finds it, and packages are now published with provenance: npm shows that each version was built and signed by the repository's release workflow, from which commit.

## 0.5.0

### Minor Changes

- 7083ee5: The client from `createRedisClient()` can now be passed to core's tool cache (`withCache({ storage: 'redis', redisClient })`): it gains `exists`, `incr`, `decr` and an ioredis-style `scan(cursor, 'MATCH', pattern, 'COUNT', count)`, and `zrange` takes a string `stop` such as `'-1'`. Like `keys()`, `scan` works relative to `keyPrefix` and walks every master node in cluster mode.

## 0.4.0

### Minor Changes

- ioredis 6 (peer range ^5 || ^6).
- **Breaking:** requires Node.js 22.12 or newer (Node 20 reached end of life).

## 0.3.0

### Minor Changes

- keys() ignored keyPrefix: the pattern was not prefixed and the results came back prefixed, so del(...keys) prefixed them twice and deleted nothing. The dashboard's invalidateCache never worked and the e2e cleanup leaked its keys. keys() now prefixes the glob-escaped pattern and strips the prefix from results. It also uses SCAN instead of the blocking KEYS command and covers every master in cluster mode. subscribe() matched channels with endsWith, so 'events' also received 'user-events'; matching is now exact. A second callback on the same channel overwrote and leaked the first; callbacks are now kept per channel and unsubscribe removes them all. A malformed REDIS_CLUSTER_NODES used to fall back silently to localhost and now throws. An empty cluster node list and a missing ioredis now give clear errors. README and the deployment docs were corrected: backoff wording, hash tags, a snippet that did not type-check, keys and pub/sub semantics, and the claim that worker uses this client. ioredis behaviour was verified against a live Redis 7.

  **Breaking changes**
  - RedisClient.keys() results are relative to keyPrefix (previously returned prefixed keys that could not be used with get/del); unchanged when no prefix
  - subscribe callbacks no longer fire for channels that merely end with the subscribed name
  - createConfigFromEnv throws when REDIS_CLUSTER_NODES is set but malformed instead of falling back to standalone localhost

## 0.2.24

### Patch Changes

- fix(redis): subscribe memory leak, keyPrefix channel matching, remove dead code
  - Fix subscribe handler leak: unsubscribe now properly removes message handlers
  - Fix channel matching with keyPrefix: subscribe callback now fires correctly when keyPrefix is set
  - Remove unused QueueMetrics (duplicated in worker), unused @cogitator-ai/types dep
  - Move @types/node to devDependencies

## 0.2.23

### Patch Changes

- Updated dependencies
  - @cogitator-ai/types@0.21.1

## 0.2.22

### Patch Changes

- Updated dependencies
- Updated dependencies
  - @cogitator-ai/types@0.20.0

## 0.2.20

### Patch Changes

- fix: update repository URLs for GitHub Packages linking
- Updated dependencies
  - @cogitator-ai/types@0.19.2

## 0.2.19

### Patch Changes

- Configure GitHub Packages publishing
  - Add GitHub Packages registry configuration to all packages
  - Add integration tests for LLM backends (OpenAI, Anthropic, Google, Ollama)
  - Add comprehensive context-manager tests

- Updated dependencies
  - @cogitator-ai/types@0.19.1

## 0.2.18

### Patch Changes

- Updated dependencies
  - @cogitator-ai/types@0.19.0

## 0.2.17

### Patch Changes

- Updated dependencies
  - @cogitator-ai/types@0.18.0

## 0.2.16

### Patch Changes

- Updated dependencies
  - @cogitator-ai/types@0.17.0

## 0.2.15

### Patch Changes

- Updated dependencies [6b09d54]
  - @cogitator-ai/types@0.16.0

## 0.2.14

### Patch Changes

- Updated dependencies
  - @cogitator-ai/types@0.15.0

## 0.2.13

### Patch Changes

- Updated dependencies
  - @cogitator-ai/types@0.14.0

## 0.2.12

### Patch Changes

- Updated dependencies
  - @cogitator-ai/types@0.13.0

## 0.2.11

### Patch Changes

- Updated dependencies
  - @cogitator-ai/types@0.12.0

## 0.2.10

### Patch Changes

- Updated dependencies
  - @cogitator-ai/types@0.11.0

## 0.2.9

### Patch Changes

- Updated dependencies
  - @cogitator-ai/types@0.10.1

## 0.2.8

### Patch Changes

- Updated dependencies [58a7271]
  - @cogitator-ai/types@0.10.0

## 0.2.7

### Patch Changes

- Updated dependencies
  - @cogitator-ai/types@0.9.0

## 0.2.6

### Patch Changes

- Updated dependencies [faed1e7]
  - @cogitator-ai/types@0.8.1

## 0.2.5

### Patch Changes

- Updated dependencies [70679b8]
- Updated dependencies [2f599f0]
- Updated dependencies [10956ae]
- Updated dependencies [218d91f]
  - @cogitator-ai/types@0.8.0

## 0.2.4

### Patch Changes

- Updated dependencies [a7c2b43]
  - @cogitator-ai/types@0.7.0

## 0.2.3

### Patch Changes

- Updated dependencies [f874e69]
  - @cogitator-ai/types@0.6.0

## 0.2.2

### Patch Changes

- Updated dependencies
- Updated dependencies [05de0f1]
- Updated dependencies [fb21b64]
- Updated dependencies [05de0f1]
  - @cogitator-ai/types@0.5.0

## 0.2.1

### Patch Changes

- Updated dependencies
  - @cogitator-ai/types@0.4.0

## 0.2.0

### Minor Changes

- Fix subscribe callback: now properly invokes callback with (channel, message) on received messages
- Improve type safety: `any[]` → `unknown[]` for event callbacks
- Add typed overloads for common events (message, error, connect, etc.)
- Add port validation in `createConfigFromEnv()` (NaN defaults to 6379)

### Tests

- Add comprehensive tests for `parseClusterNodesEnv()`
- Add comprehensive tests for `createConfigFromEnv()`

## 0.1.1

### Patch Changes

- Updated dependencies
  - @cogitator-ai/types@0.2.0
