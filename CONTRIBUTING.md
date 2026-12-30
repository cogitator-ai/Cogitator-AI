# Contributing to Cogitator

Thank you for your interest in contributing to Cogitator! This document explains how the repository is organised, how to run it locally and what a good pull request looks like.

## Code of Conduct

By participating in this project you agree to abide by our [Code of Conduct](./CODE_OF_CONDUCT.md): be respectful, inclusive and constructive.

Found a security issue? Please **don't** open a public issue, follow the [security policy](./.github/SECURITY.md) and report it privately.

## Getting Started

### Prerequisites

- Node.js 22.12+
- pnpm 11+ (`corepack enable` picks the exact version from `packageManager`)
- Bun (only to run the `@cogitator-ai/tetsu` tests)
- Docker (optional: sandbox, deploy and database-backed tests)
- Ollama (optional: local LLM for end-to-end tests)
- `extism-js` (optional: compiles the WASM tools. Without it the build leaves empty `.wasm` files and says so, while the unit tests run the TypeScript sources and pass)

### Setup

```bash
# Fork the repo on GitHub, then:
git clone https://github.com/YOUR_USERNAME/Cogitator-AI.git
cd Cogitator-AI
git remote add upstream https://github.com/cogitator-ai/Cogitator-AI.git

pnpm install
pnpm --filter "@cogitator-ai/core..." build   # core and every package it depends on
pnpm --filter @cogitator-ai/core test         # its unit tests
```

Put the package you want to change in place of `core`. The three dots matter: packages import each other through their built `dist/`, so on a fresh clone a package does not build or test until the ones it depends on are built. After you change one of those, build it again.

That is all most changes need. The commands for the whole repository take much longer:

```bash
pnpm build        # every package and the website
pnpm test         # builds everything, then runs every test, needs Bun
```

### Project Structure

The repository is a pnpm + Turborepo monorepo. Every package lives in `packages/<name>` and is published as `@cogitator-ai/<name>` (except `create-cogitator-app`, published under that name, and the private `dashboard`, `e2e` and `gauntlet`).

```
Cogitator-AI/
├── packages/
│   ├── types/                 # Shared TypeScript interfaces
│   ├── core/                  # Runtime: Cogitator, Agent, tool(), LLM backends
│   ├── models/                # Model registry with pricing
│   ├── config/                # YAML / env configuration
│   ├── memory/                # Memory adapters (Postgres, Redis, SQLite, MongoDB, Qdrant, in-memory)
│   ├── rag/                   # RAG pipeline: loaders, chunkers, retrieval, reranking
│   ├── workflows/             # DAG workflow engine: checkpoints, approvals, sagas, scheduling
│   ├── swarms/                # Multi-agent swarm strategies
│   ├── a2a/                   # Agent-to-Agent Protocol v0.3
│   ├── mcp/                   # Model Context Protocol client and server
│   ├── acp/                   # Agent Client Protocol: agents for editors, external agents as providers
│   ├── app-server/            # Typed JSON-RPC app-server on stdio
│   ├── bridge/                # Agent bridge between Claude Code, Codex and other agents (experimental)
│   ├── browser/               # Browser automation (Playwright)
│   ├── voice/                 # Voice and realtime agents (STT, TTS, VAD)
│   ├── channels/              # Telegram, Discord, Slack, WhatsApp, web chat
│   ├── evals/                 # Evaluation framework
│   ├── sandbox/               # Docker and WASM execution isolation
│   ├── wasm-tools/            # Pre-built WASM tools
│   ├── self-modifying/        # Runtime tool generation and meta-reasoning
│   ├── neuro-symbolic/        # Logic programming, SAT/SMT
│   ├── redis/                 # Redis client (standalone + cluster)
│   ├── worker/                # BullMQ distributed job queue
│   ├── server-shared/         # Shared streaming protocol for server adapters
│   ├── express/ fastify/ hono/ koa/ next/ tetsu/   # Server adapters
│   ├── ai-sdk/                # Vercel AI SDK adapter
│   ├── openai-compat/         # OpenAI Assistants API compatibility
│   ├── deploy/                # Docker and Fly.io deployment
│   ├── cli/                   # `cogitator` CLI
│   ├── studio/                # Cogitator Studio: local debugger for agent projects
│   ├── create-cogitator-app/  # Project scaffolder
│   ├── test-utils/            # Mock backends, fixtures and helpers for tests
│   ├── e2e/                   # End-to-end test suite (not published)
│   ├── gauntlet/              # Integration proving ground: every package together on real models (not published)
│   └── dashboard/             # Website: landing, docs, cookbook (not published)
├── examples/                  # Runnable examples, grouped by package
├── docs/                      # Repository guides (architecture, security, deployment, …)
└── scripts/                   # Build and maintenance scripts
```

The user-facing documentation lives on [cogitator.app/docs](https://cogitator.app/docs), its source is the MDX in `packages/dashboard/content/docs/`.

## How to Contribute

### Reporting Bugs

1. Check existing issues to avoid duplicates
2. Use the bug report template
3. Include:
   - A clear description of the problem
   - Steps to reproduce (a minimal snippet is ideal)
   - Expected vs actual behaviour
   - Environment: OS, Node.js version, package versions, LLM provider and model
   - Relevant logs or error messages

### Suggesting Features

Start in [GitHub Discussions](https://github.com/cogitator-ai/Cogitator-AI/discussions) or use the feature request template. Describe the problem you are solving, your proposed solution and the alternatives you considered.

### Picking Up an Issue

Issues labeled [`good first issue`](https://github.com/cogitator-ai/Cogitator-AI/labels/good%20first%20issue) and [`help wanted`](https://github.com/cogitator-ai/Cogitator-AI/labels/help%20wanted) are open for anyone.

1. **Ask first.** Comment on the issue that you would like to take it, and wait until it is assigned to you before opening a pull request. That way two people never work on the same thing.
2. **One issue at a time.** Finish it, get it merged, then pick the next one. A focused pull request that goes through review is worth more than several half-done ones started to grow a contribution count, and it leaves the other issues open for newcomers.
3. **Say when you stop.** If you can't continue, comment on the issue and it goes back to the pool. An assignment with no activity for about a week is released, so someone else can pick it up.

### Pull Requests

1. **Branch** from `main`:

   ```bash
   git checkout -b feat/your-feature-name
   ```

2. **Write code** following the standards below.

3. **Test** the packages you touched:

   ```bash
   pnpm --filter @cogitator-ai/<package> test
   pnpm --filter @cogitator-ai/<package> typecheck
   ```

   The commit hook runs ESLint and Prettier on the files you commit. CI checks the whole repository, and you can do the same with `pnpm typecheck`, `pnpm lint` and `pnpm format:check`. Lint runs two processes that can take several gigabytes each, `LINT_JOBS=1 pnpm lint` runs one.

   If you changed a package's `package.json`, exports or build, also check what npm will receive:

   ```bash
   pnpm build && pnpm check:packages   # publint and arethetypeswrong on the packed tarballs
   ```

4. **Add a changeset** if a published package changes (see [Changesets](#changesets)).

5. **Update the docs**: the package README, the MDX page on the website and the examples if behaviour or API changed.

6. **Commit** with a [conventional commit message](#commit-messages), push and open a pull request.

CI runs what a pull request can break: the packages it changes, the packages that depend on them, and the e2e suite, the site and the scaffolded projects when the change reaches them. The Plan job shows what it picked and `scripts/ci-plan.ts` holds the rules. `main` always runs everything. A test that reads a file of another package without depending on it needs a line in `READERS` there.

### Changesets

Releases are driven by [Changesets](https://github.com/changesets/changesets). Every pull request that changes a published package needs one:

```bash
pnpm changeset
```

Pick the affected packages and the bump (`patch` for fixes, `minor` for features, for `0.x` packages a breaking change is `minor` too, and a `major` bump needs a maintainer's agreement) and describe the change for users: what changed and why it matters to them. Docs-only, test-only, example-only and website changes need no changeset.

When changes land on `main`, the release workflow versions the packages, writes the changelogs and publishes to npm.

### Commit Messages

We use [Conventional Commits](https://www.conventionalcommits.org/):

```
<type>(<scope>): <short description>

<what changed and why>
```

Types: `feat`, `fix`, `perf`, `refactor`, `docs`, `test`, `chore`, `ci`.

The scope is the package folder name (`core`, `workflows`, `memory`, `create-cogitator-app`, `dashboard`, …), or `e2e`, `examples`, `deps` for the rest of the repository. Keep the first line under 72 characters and explain _why_ in the body.

```
feat(workflows): resume approvals after a process restart
fix(memory): keep Redis thread order stable under concurrent writes
docs(rag): document the hybrid retriever options
```

## Coding Standards

### TypeScript

- Strict mode, ESM modules
- Prefer `interface` over `type` for object shapes
- No `any`, use `unknown` and narrow it. No `@ts-ignore`
- Validate external input with Zod
- Explicit return types on public APIs

```typescript
// Good
export interface RetryOptions {
  attempts: number;
  backoffMs?: number;
}

export function withRetry<T>(fn: () => Promise<T>, options: RetryOptions): Promise<T> {
  // ...
}

// Bad
export function withRetry(fn: any, options: any) {
  // ...
}
```

### Code Style

Prettier and ESLint are configured in the repository and run on staged files before every commit:

- 2 spaces, single quotes, semicolons, trailing commas (`es5`)
- Max line length: 100 characters
- Comments: JSDoc on public APIs, otherwise let names and structure explain the code (the pre-commit hook strips line comments from package sources)

```bash
pnpm format       # format everything
pnpm lint         # lint package sources
```

### Writing

Everything in the repository is in English. In docs, comments, changesets and commit messages use a plain hyphen `-` and straight quotes, and write a new sentence instead of a semicolon.

### Testing

- **Unit tests** live next to the code: `packages/<package>/src/__tests__/*.test.ts` (Vitest, `tetsu` uses `bun test`).
- **End-to-end tests** live in `packages/e2e/src/__tests__/<package>/*.e2e.ts` and run against real providers and services. Each suite is enabled by environment variables and skipped otherwise:

  | Variable                                              | Enables                                   |
  | ----------------------------------------------------- | ----------------------------------------- |
  | `TEST_OLLAMA=true`, `TEST_MODEL`                      | Local Ollama runs (default `gpt-oss:20b`) |
  | `OLLAMA_API_KEY`                                      | Ollama Cloud runs on a large model        |
  | `GOOGLE_API_KEY`, `OPENAI_API_KEY`                    | Hosted provider runs                      |
  | `TEST_REDIS=true`, `TEST_POSTGRES_URL`                | Redis and Postgres adapters               |
  | `TEST_DOCKER=true`                                    | Docker sandbox and deployment             |
  | `TEST_BROWSER=true`                                   | Browser automation (Playwright)           |
  | `DEEPGRAM_API_KEY`, `ELEVENLABS_API_KEY`              | Voice providers                           |
  | `E2B_API_KEY`, `DAYTONA_API_KEY`, `VERCEL_OIDC_TOKEN` | Remote workspaces (paid sandboxes)        |

  The Ollama suites run only when Ollama answers at `OLLAMA_URL` (default `http://localhost:11434`) and `TEST_MODEL` is pulled. Otherwise they are skipped and the reason is printed, for example `model qwen2.5:0.5b is not pulled, run: ollama pull qwen2.5:0.5b`. In CI (`CI=true`) that run fails instead, so a job that sets up Ollama cannot pass with those suites skipped.

  Before the tests start, one short request checks that the Ollama Cloud account still has credits. When it answers 402, the suites that need `OLLAMA_API_KEY` are skipped with a warning (an annotation on the run in GitHub Actions). Any other failure of the key or the service still fails them.

- Use `@cogitator-ai/test-utils` (`MockLLMBackend`, `MockMemoryAdapter`, fixtures) instead of calling real providers in unit tests.
- Every bug fix gets a regression test. Describe the behaviour in the test name.

```typescript
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { tool } from '../tool';

describe('tool()', () => {
  it('describes zod parameters as JSON Schema for the LLM', () => {
    const add = tool({
      name: 'add',
      description: 'Add two numbers',
      parameters: z.object({ a: z.number(), b: z.number() }),
      execute: async ({ a, b }) => a + b,
    });

    expect(add.toJSON().parameters).toMatchObject({
      type: 'object',
      properties: { a: { type: 'number' }, b: { type: 'number' } },
      required: ['a', 'b'],
    });
  });
});
```

Unit tests share one setup, [`vitest.shared.ts`](./vitest.shared.ts): a connection past loopback fails and names the host, and a run gets an empty home folder of its own. A test that needs a provider or a database goes to `packages/e2e`, or to the integration suites of `core` (`pnpm --filter @cogitator-ai/core test:integration`).

```bash
pnpm --filter @cogitator-ai/core test                       # one package
pnpm --filter @cogitator-ai/e2e exec vitest run src/__tests__/memory   # one e2e area
```

### The gauntlet

`packages/gauntlet` runs every published package together, the way users wire them, against real models through OpenRouter, and shows the result in a live dashboard. Run it before a release and after changes that cross packages:

```bash
docker compose -f packages/gauntlet/compose.yml up -d   # Postgres, Redis, Qdrant
echo "OPENROUTER_API_KEY=sk-or-..." > packages/gauntlet/.env
pnpm build && pnpm gauntlet                             # dashboard at http://localhost:4400
```

A full run costs a few cents. A new package must be exercised by a gauntlet stage, the coverage check fails otherwise. When a stage exposes a bug, fix the package and keep the stage as its acceptance test. See [packages/gauntlet/README.md](./packages/gauntlet/README.md).

### Documentation

When behaviour or API changes, update in the same pull request:

- the package `README.md`,
- the website docs in `packages/dashboard/content/docs/` (MDX),
- the runnable examples in `examples/`,
- the root `README.md`, if the change is user-visible enough to belong there.

A new example runs from the repository root with `npx tsx examples/<area>/<file>.ts` and asks for no API key unless it needs one. List it in the README of its folder and in the root `README.md`, and raise the counts there and `EXAMPLE_COUNT` in `packages/dashboard/src/lib/stats.ts`.

## Development Workflow

### Working on One Package

```bash
pnpm --filter "@cogitator-ai/core..." build   # with the packages it depends on
pnpm --filter @cogitator-ai/core build        # only itself, once those are built
pnpm --filter @cogitator-ai/core test
pnpm --filter @cogitator-ai/core test:watch   # tests again on every change
pnpm dashboard                                # website at http://localhost:3000
```

### Adding Dependencies

```bash
pnpm --filter @cogitator-ai/core add zod      # runtime dependency
pnpm --filter @cogitator-ai/core add -D msw   # dev dependency
pnpm add -w -D typescript                     # workspace tooling
```

### Creating a New Package

1. Copy the layout of a small existing package (for example `packages/redis`): `package.json`, `tsconfig.json`, `src/index.ts`, `src/__tests__/`, `README.md`.
2. Name it `@cogitator-ai/<name>`, the workspace picks it up automatically. Declare `"sideEffects": false` unless a module runs code at import time that must not be dropped (registrations into shared state, global or process changes, CSS).
3. Add it to the package table and examples in the root `README.md`, add a docs section in `packages/dashboard/content/docs/`, and add e2e tests in `packages/e2e/src/__tests__/<name>/`.

## Where Help Is Welcome

1. **LLM backends and models**: new providers and keeping the model registry current
2. **Memory and RAG**: storage adapters, loaders, retrievers
3. **Server adapters and channels**: new frameworks and messaging platforms
4. **Documentation and examples**: guides, recipes for the [cookbook](https://cogitator.app/cookbook)
5. **Tests**: end-to-end coverage against real providers
6. **Performance**: profiling and benchmarks

## Getting Help

- **Questions and ideas**: [GitHub Discussions](https://github.com/cogitator-ai/Cogitator-AI/discussions)
- **Bugs and feature requests**: [GitHub Issues](https://github.com/cogitator-ai/Cogitator-AI/issues)
- **Docs**: [cogitator.app/docs](https://cogitator.app/docs)

## License

By contributing to Cogitator, you agree that your contributions will be licensed under the [MIT License](./LICENSE).

---

Thank you for contributing to Cogitator!
