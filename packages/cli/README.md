# @cogitator-ai/cli

Command-line interface for the Cogitator AI agent runtime. Scaffold projects and grow them with `cogitator add`, debug them in Cogitator Studio, give coding agents the docs over MCP, check that a project can run, score it with evals, run assistants in the foreground or as a background service, chat with agents from the terminal, manage Ollama models and Docker services, and deploy.

## Installation

```bash
# Global installation (recommended)
pnpm add -g @cogitator-ai/cli

# Or use with npx
npx @cogitator-ai/cli <command>
```

Requires Node.js 22.12+.

Full reference: [cogitator.app/docs/cli](https://cogitator.app/docs/cli)

## Quick Start

There are two ways to build an assistant:

```bash
# A) Config-driven personal assistant (no code)
cogitator wizard        # answers → cogitator.yml + .env
cogitator up            # run it

# B) Code-first project
npx create-cogitator-app my-assistant   # or: cogitator init my-assistant for a messaging bot
cd my-assistant
pnpm dev
cogitator dev           # Cogitator Studio: chat, traces, approvals, workflows, forks
```

Quick one-off chat with any model:

```bash
cogitator run -m ollama/qwen3.5:9b "What is the capital of France?"
```

---

## Commands

| Command                    | Description                                                                                                     |
| -------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `cogitator init [name]`    | Scaffold a messaging assistant project (the `channels` preset of create-cogitator-app)                          |
| `cogitator add [features]` | Add rag, mcp, workflows, evals, memory, deploy and the other generated features to a project                    |
| `cogitator dev`            | Open Cogitator Studio for the project                                                                           |
| `cogitator mcp`            | Serve the Cogitator docs and the project to coding agents over MCP (stdio)                                      |
| `cogitator doctor`         | Check that a project can run: Node, packages, config, keys, models and services                                 |
| `cogitator eval [files]`   | Run the eval suites and fail when an assertion fails                                                            |
| `cogitator wizard`         | Interactive setup that writes `cogitator.yml` + `.env`                                                          |
| `cogitator up`             | Run the assistant from `cogitator.yml`, or start Docker services                                                |
| `cogitator down`           | Stop Docker Compose services                                                                                    |
| `cogitator assistant`      | Run a gateway module (`src/gateway.ts`) with a live dashboard                                                   |
| `cogitator run [msg]`      | Chat with an agent (one-shot or interactive REPL), or run headless with `-p` (text, JSON or stream-json)        |
| `cogitator app-server`     | Serve the typed JSON-RPC app-server on stdio, write its client (`generate-ts`) and JSON Schema                  |
| `cogitator acp`            | Serve a Cogitator coding agent to an editor over the Agent Client Protocol (stdio)                              |
| `cogitator build`          | Bundle a gateway into a self-starting `dist/cogitator.mjs`                                                      |
| `cogitator daemon <cmd>`   | Run in the background / install as a launchd or systemd service                                                 |
| `cogitator bridge <cmd>`   | Run and watch the agent bridge between harnesses, and call it from a session (experimental)                     |
| `cogitator skill <cmd>`    | Create, validate, install and remove skills                                                                     |
| `cogitator models`         | List or pull Ollama models                                                                                      |
| `cogitator status`         | Show Docker Compose and Ollama status (alias: `ps`)                                                             |
| `cogitator logs`           | View Docker Compose service logs                                                                                |
| `cogitator deploy`         | Deploy with Docker or Fly.io (see [`@cogitator-ai/deploy`](https://www.npmjs.com/package/@cogitator-ai/deploy)) |
| `cogitator rewind`         | Rewind a thread's conversation, memory and files to an entry, a dry run first                                   |
| `cogitator plugin <cmd>`   | Install, update, enable, disable and validate plugins and marketplaces, run plugin evals (experimental)         |
| `cogitator schedule <cmd>` | List, add, run now, pause, resume and remove the schedules of routines (experimental)                           |
| `cogitator inbox`          | Read the inbox of routines: results, failures and questions (experimental)                                      |
| `cogitator trigger <cmd>`  | Fire an API trigger of a running server, issue a trigger token (experimental)                                   |

Every command ends with examples in its `--help`.

### Output and exit codes

Every command exits with `0` when it did what was asked, `1` when it could not (a failed check, deploy or install, a missing service) and `2` when the command line is wrong (an unknown option, command or value, with the closest valid name). Failures print the message and what to do about it on stderr, `COGITATOR_DEBUG=1` adds the stack trace. With `--json` (`add`, `doctor`, `eval`, `models`, `status`, `deploy`, `bridge status`, `bridge log`, `bridge doctor`, `bridge delegate`, `bridge send`, `bridge inbox`) the result goes to stdout as JSON, and a failure as `{ "ok": false, "error": { "message", "exitCode", "hints" } }`.

---

### cogitator init

Creates a messaging assistant project: the `channels` preset of [create-cogitator-app](https://www.npmjs.com/package/create-cogitator-app), generated by the same engine, with the provider, model, channels and memory you choose.

```bash
cogitator init my-assistant            # prompts for provider, model, channels, memory
cogitator init my-assistant --no-install --no-git --no-telemetry
```

The prompts cover the LLM provider (Anthropic, OpenAI, Google or Ollama) and model, channels (Telegram, Discord, Slack, WebChat, Bluesky, Threads, GitHub, email, Microsoft Teams) with their tokens, and the memory adapter (SQLite, in-memory or Postgres). Tokens and keys go to `.env` (mode 600). The project is the same as `npx create-cogitator-app my-assistant --preset channels`: the registry in `src/cogitator.ts`, tests on a mocked model, `cogitator.yml`, `AGENTS.md`, Cogitator Studio and the rest. The assistant is `src/gateway.ts`, the `gateway` export that `cogitator assistant`, `cogitator build` and `cogitator daemon` run, and `src/index.ts` starts it for `dev` and `start`. When the project has compose services (Postgres memory, the Ollama container) and Docker is running, it offers to start them the way create-cogitator-app does, before it prints the next steps. A Postgres URL of your own leaves the compose Postgres out.

---

### cogitator add

```bash
cogitator add rag                       # answers grounded in docs/
cogitator add workflows evals           # two features at once
cogitator add --memory postgres         # switch the memory adapter
cogitator add --deploy docker --dry-run # every diff, nothing written
cogitator add --agent claude            # MCP config and skill for Claude Code
```

Grows a project created by create-cogitator-app or `cogitator init` with the same feature modules that generated it: the project and its extended spec are both planned, and what the addition changes between them is merged into the files on disk. Files still as generated (by the hashes in `.cogitator/scaffold.json`) take the change; `package.json`, `cogitator.yml`, `docker-compose.yml` and `pnpm-workspace.yaml` merge key by key, keeping your values and comments; the managed block of `AGENTS.md` is rewritten and the rest kept; `.gitignore` gains missing lines; an edited README is left with a note. Any other file you edited that the addition changes is a conflict: nothing is written, and the change is printed as a diff. Adding what the project has is a no-op. New dependencies are installed (`--no-install` skips it), the written files formatted, and the new spec and command recorded in `package.json`.

---

### cogitator dev

```bash
cogitator dev                         # http://localhost:4321, opens the browser
cogitator dev --port 4400 --no-open
cogitator dev --host 0.0.0.0          # reachable from your network, with a token in the URL
```

Opens [Cogitator Studio](https://www.npmjs.com/package/@cogitator-ai/studio) for the project in the current directory: chat with every agent of `src/cogitator.ts` (streamed answers, reasoning, tool calls, stop, threads), approve tool calls that need it, read the waterfall trace of each run with nested agents, tokens and cost per model call, run workflows with live node statuses and rerun them from a node, and fork a run from any step with a changed input or tool result. The project runs in a child process that reloads when you save (`--no-watch` turns it off). History lives in `.cogitator/studio/`.

---

### cogitator mcp

A stdio MCP server for Claude Code, Cursor and Codex, configured by `create-cogitator-app --agent` or `cogitator add --agent`:

| Tool              | What it does                                                                               |
| ----------------- | ------------------------------------------------------------------------------------------ |
| `search_docs`     | Searches the docs bundled with the installed `@cogitator-ai/core`, best passages first     |
| `read_doc`        | Reads a page, or one section with `path#section`                                           |
| `inspect_project` | The agents (model, instructions, tool schemas), workflows and swarms of `src/cogitator.ts` |
| `check_project`   | Runs `cogitator doctor`, offline unless asked                                              |

The registry loads in a child process, so the agent always sees the current code and the project's own output never reaches the MCP stream. The server finds the project from a subdirectory, or takes `--project <dir>`.

---

### cogitator doctor

```bash
cogitator doctor            # Node, packages, cogitator.yml, keys, services, models
cogitator doctor --offline  # no provider or service probes
cogitator doctor --json
```

Checks the Node version against `engines`, the installed `@cogitator-ai/*` packages, `cogitator.yml`, the variables `src/env.ts` requires, the provider key (with a cheap call), Redis, Postgres and the other services the config uses, and the Ollama models. Each problem comes with the fix; it exits `1` when one fails.

---

### cogitator eval

```bash
cogitator eval                                   # every evals/*.eval.ts
cogitator eval evals/answers.eval.ts --max-cases 5
cogitator eval --json --report eval-report.json  # for CI
cogitator eval --skip-without-key                # exit 0 on forks without the key
```

Runs eval suites (files exporting an `EvalSuite` from `@cogitator-ai/evals` as default) and exits `1` when an assertion fails or every case errored.

---

### cogitator wizard

Interactive setup for the config-driven personal assistant run by `cogitator up`.

```bash
cogitator wizard          # create cogitator.yml (+ .env)
cogitator wizard --edit   # edit an existing cogitator.yml, pre-filling current values
```

The wizard asks for your name and the assistant's name, the LLM provider and model (models are fetched live from the provider registry or your Ollama server), channels (Telegram, Discord, Slack, Bluesky, Threads, GitHub, email, Microsoft Teams with owner IDs), capabilities (web search, file system, GitHub, device tools, browser, scheduler, RAG, self-config, self-tools), MCP servers (quoted arguments are supported), the SQLite memory path and the assistant's personality. A terminal channel is always available.

Secrets are merged into `.env` without touching your other variables or comments. In `--edit` mode, leaving a secret blank keeps the current value, and existing MCP servers and advanced settings (security, rate limits, …) are preserved. The wizard does not ask about WhatsApp, WebChat or Postgres memory, but keeps them: `channels.whatsapp` / `channels.webchat` entries stay as they are, and a `memory.adapter: postgres` config is kept (the SQLite path prompt is skipped). A config that is not valid is refused with what is wrong in it, and nothing is written: rewriting it would drop the settings the wizard could not read.

See the [wizard guide](https://cogitator.app/docs/channels/wizard) for the generated `cogitator.yml`.

---

### cogitator up / down

```bash
cogitator up                       # ./cogitator.yml (or .yaml) → run the assistant
cogitator up -c path/to/assistant.yml
cogitator up --no-restart-loop     # run in-process, without the restart supervisor
```

When a `cogitator.yml` exists, `up` validates it (errors list the offending fields), loads the `.env` next to it into `process.env` without overriding variables that are already set (so tools that read `process.env`, such as `web_search` and `github_api`, see the wizard's keys) and starts the assistant. Unless `--no-restart-loop` is given, `up` runs the assistant in a child process and starts it again whenever it exits with code `78` — the owner `/restart` command and self-config updates; `SIGINT`/`SIGTERM` are forwarded for a graceful shutdown. With `--no-restart-loop` the assistant runs in the `up` process and simply stops on `/restart`.

A `cogitator.yml` made only of [`@cogitator-ai/config`](https://www.npmjs.com/package/@cogitator-ai/config) runtime keys (`llm.defaultModel`, `memory`, `sandbox`, … — the file create-cogitator-app generates) is not an assistant config: your project's code loads it. `up` then starts the project's Docker Compose services, or, without a compose file, exits explaining that you start the project itself (e.g. `pnpm dev`). `up -c` with such a file fails with the same explanation, and `cogitator daemon` skips it when auto-detecting what to run.

Without an assistant config, `up` manages the Docker Compose project found in the current or a parent directory (`docker-compose.yml`, `compose.yml`, …):

| Option         | Default | Description                        |
| -------------- | ------- | ---------------------------------- |
| `-d, --detach` | `true`  | Run services in background         |
| `--no-detach`  | -       | Run services in foreground         |
| `--pull`       | `false` | Pull latest images before starting |

After starting, the published ports of every service are printed.

```bash
cogitator down             # stop services (keep data)
cogitator down --volumes   # stop and delete volumes
```

---

### cogitator assistant

Runs a module that exports a `gateway` (as generated by `init`) with a live dashboard.

```bash
cogitator assistant                    # src/gateway.ts
cogitator assistant -c src/my-gw.ts
cogitator assistant --quiet            # no banner, status line or hotkeys (used by the daemon)
```

TypeScript modules are loaded through [`tsx`](https://tsx.is), resolved from your project first. `.env` in the working directory is loaded before the module. Hotkeys (interactive terminals only): `s` sessions, `c` channels, `h` help, `q` quit.

---

### cogitator run

Run an agent with a message, or start an interactive REPL when no message is given.

```bash
cogitator run "Explain quantum computing in simple terms"
cogitator run -m openai/gpt-6.2-sol "Analyze this code..."
cogitator run --no-stream "Hello"
cogitator run            # interactive
```

| Option                | Default     | Description                         |
| --------------------- | ----------- | ----------------------------------- |
| `-c, --config <path>` | auto        | Config file (must exist when given) |
| `-m, --model <model>` | auto-detect | Model, e.g. `ollama/qwen3.5:9b`     |
| `-i, --interactive`   | `false`     | Force interactive mode              |
| `-s, --stream`        | `true`      | Stream response tokens              |
| `--no-stream`         | -           | Disable streaming                   |

**Config resolution:** `-c` → `COGITATOR_CONFIG` → `cogitator.yml`, `cogitator.yaml`, `.cogitator.yml`, `.cogitator.yaml`, `cogitator.json`. The `.env` next to the file (or in the working directory without one) is loaded first, without overriding variables already set. The file is loaded with [`@cogitator-ai/config`](https://www.npmjs.com/package/@cogitator-ai/config), so `${ENV}` references and `COGITATOR_*` / provider environment variables apply even without a file. An assistant config from `cogitator wizard` is not a runtime config: `run` takes its `llm.provider` and `llm.model` as the model and everything else from the environment (`cogitator up` runs the assistant itself).

**Model resolution:** `-m` → `COGITATOR_MODEL` → `llm.defaultModel` from the config → the model of an assistant config → first installed Ollama model (preferring qwen3.5:9b, qwen3.5:4b, gemma4:e4b, qwen3:8b, llama3.1:8b, llama3:8b, gemma3:4b, gemma2:9b, mistral:7b). Ollama is reached at `llm.providers.ollama.baseUrl`, `OLLAMA_URL` or `OLLAMA_HOST`.

Interactive commands: `/model [name]`, `/clear`, `/help`, `exit` / `quit` (Ctrl+D also exits).

#### Headless: `cogitator run -p`

`-p` (`--print`) runs one session without a terminal, for scripts, CI and other programs. Only the answer, or protocol lines, reach stdout: the CLI's messages and the runtime's logs go to stderr.

```bash
cogitator run -p "Name three primary colors"
git diff | cogitator run -p "Review this diff"
cogitator run -p --output-format json "Summarize README.md"
cogitator run -p --json-schema '{"type":"object","properties":{"city":{"type":"string"}},"required":["city"]}' "Capital of France?"
cogitator run -p --resume <session-id> "And of Italy?"
cogitator run -p --resume <session-id> --fork "Try another answer"
cogitator run -p --input-format stream-json --output-format stream-json < turns.ndjson
```

| Option                     | Default | Description                                                                    |
| -------------------------- | ------- | ------------------------------------------------------------------------------ |
| `-p, --print`              | -       | Run headless: the prompt from the argument, stdin after it when piped          |
| `--output-format <format>` | `text`  | `text` (the answer), `json` (one result object), `stream-json` (NDJSON events) |
| `--input-format <format>`  | `text`  | `stream-json` reads turns as NDJSON lines on stdin (needs stream-json output)  |
| `--resume <session-id>`    | -       | Continue a kept session                                                        |
| `--fork`                   | -       | With `--resume`: continue in a new session forked from it                      |
| `--session-id <id>`        | new     | The id of the new session (with `--resume`, only together with `--fork`)       |
| `--json-schema <schema>`   | -       | JSON Schema, inline or a file, the answer must match: printed as that JSON     |
| `--no-session-persistence` | -       | Keep the session in this process only, over `memory.adapter` too               |

A stream-json line is a `StreamEvent` of the stream protocol (`start`, `text-delta`, `tool-call-start`, `tool-result`, `finish` and the others) with `session_id` and `parent_tool_use_id`, which names the tool call of a subagent's run and is `null` at the top. Each turn ends with a `result` line: `subtype` `success`, `paused`, `interrupted` or `error`, `is_error`, `session_id`, `result`, `structured_output`, `usage`, `total_cost_usd`, `duration_ms`, and `pending_approvals` with `interrupts` for a paused turn. `--output-format json` prints that result line alone.

stream-json input takes one line per message:

```json
{"type":"user","message":{"role":"user","content":"Plan the release"}}
{"type":"user","message":{"role":"user","content":"Skip the changelog"},"delivery":"steer"}
{"type":"resume","decisions":{"call_1":{"approved":true}}}
{"type":"interrupt"}
```

A `user` line without `delivery` is a turn of its own, run after the turns before it. With `delivery` (`steer`, `followUp` or `inject`) it reaches the turn going on or starting, and starts a turn when there is none. `content` is text or parts (`{"type":"text"}`, images as `{"type":"image","url"}` or Claude Code's `{"type":"image","source":{"type":"base64",...}}`). `resume` answers a paused turn, `interrupt` stops the turn going on. A line that cannot be read is skipped with a note on stderr.

Exit codes: `0` when the last turn completed, `1` when it failed, was interrupted or missed `--json-schema`, `2` for a wrong command line, `3` when it was left paused (approve with a `resume` line).

Without `memory.adapter` in the config, sessions are kept in SQLite at `~/.cogitator/sessions.db` (`COGITATOR_SESSIONS_DB` names another file), so `--resume` works across runs. A config with `memory.adapter` keeps them there. `--no-session-persistence` keeps the session in the process alone, also over a configured `memory.adapter`, and does not go with `--resume`.

---

### cogitator app-server

Serves the JSON-RPC app-server of [`@cogitator-ai/app-server`](https://www.npmjs.com/package/@cogitator-ai/app-server) on stdin and stdout as NDJSON: threads, turns, steering, approvals (`approval/request`), reviews and the `_cogitator/*` extensions, with the agent of `cogitator run` (`-c`, `-m` and the session store work the same). Logs go to stderr. When stdin ends the turns going on are interrupted and the process exits.

```bash
cogitator app-server -m ollama/qwen3.5:9b
cogitator app-server generate-ts --out src/generated          # cogitator-app-server.ts, the typed client
cogitator app-server generate-json-schema --out schema        # cogitator-app-server.schema.json
cogitator app-server -m ollama/qwen3.5:9b --acp-agent claude     # Claude Code as an agent of its own
```

`--acp-agent <spec...>` serves external ACP agents next to the agent, each a thread provider of its own: a preset (`claude`, `codex`, `gemini`), `registry:<id>` for an agent of the ACP registry, or a command line, as `name=spec` to name it. They work in the current directory, and every permission they ask for is decided by the permission rules of its settings files, asking the client (`approval/request`) for what the rules leave open. See [`@cogitator-ai/acp`](https://www.npmjs.com/package/@cogitator-ai/acp).

---

### cogitator acp

Serves a Cogitator coding agent to the editor that launches it, over the [Agent Client Protocol](https://agentclientprotocol.com) on stdio: Zed, JetBrains, Neovim, VS Code and others. The agent is the `coding` harness agent (workspace tools, a shell, todos, skills, subagents, commands, project instructions) on the model of `-m`, the config file or a local Ollama. Sessions are threads kept in the session store, so the editor can list, load and resume them.

```bash
cogitator acp -m ollama/qwen3.5:9b
cogitator acp -m anthropic/claude-sonnet-5-6 --models openai/gpt-6.2-sol --trust
```

In Zed's `settings.json`:

```json
{
  "agent_servers": {
    "Cogitator": {
      "command": "npx",
      "args": ["-y", "@cogitator-ai/cli", "acp", "-m", "ollama/qwen3.5:9b"]
    }
  }
}
```

- Files are read and written through the editor and commands run in its terminals when it offers them. Edits and commands ask with `session/request_permission`, showing the diff of an edit.
- The editor picks the permission mode, the model (the ones of `--models` and the local Ollama models) and the reasoning effort of a session.
- `--trust` trusts the project: its subagents, commands, hooks and the allow rules of its settings files apply, and an "always" answer is saved to `.cogitator/settings.local.json`. Without it an "always" answer lasts for the session.
- It works in the directory it is launched in, where its settings, commands, subagents and hooks are read: a session in a directory outside it is refused, so an editor launches it in the project it opens.
- The process starts without a model too, so an editor can list it: `authenticate` then says how to configure one.

---

### cogitator build

Bundles a gateway module with [esbuild](https://esbuild.github.io) into a single self-starting ES module. The bundle starts the exported `gateway` and stops it gracefully on `SIGINT`/`SIGTERM`. esbuild ships with the CLI, so the project needs no extra dependency.

```bash
cogitator build                     # src/gateway.ts → dist/cogitator.mjs
cogitator build -c src/gw.ts -o out/bot.mjs --minify --no-sourcemap
node dist/cogitator.mjs
```

| Option                 | Default              |
| ---------------------- | -------------------- |
| `-c, --config <path>`  | `src/gateway.ts`     |
| `-o, --outfile <path>` | `dist/cogitator.mjs` |
| `--target <version>`   | `node22`             |
| `--sourcemap`          | `true`               |
| `--minify`             | `false`              |
| `-q, --quiet`          | `false`              |

Only the project's own code is bundled: every package stays an import resolved from `node_modules` at runtime, since packages ship native addons (`better-sqlite3`, the `ssh2` behind the Docker sandbox) and optional drivers loaded on demand. Run the bundle where the project's dependencies are installed.

---

### cogitator daemon

Runs your assistant in the background. The entry is auto-detected in this order: `dist/cogitator.mjs` (from `cogitator build`), an assistant `cogitator.yml` / `cogitator.yaml` (via `cogitator up`; a runtime config is skipped), `src/gateway.ts` (via `cogitator assistant --quiet`). Use `-c` to choose explicitly.

```bash
cogitator daemon start [-c <entry>] [--bridge]
cogitator daemon status          # PID, uptime, memory
cogitator daemon logs -f -n 100  # .cogitator/daemon.log
cogitator daemon restart [-c <entry>] [--bridge | --no-bridge]
cogitator daemon stop            # SIGTERM, then SIGKILL after ~10s

cogitator daemon install [-c <entry>] [--bridge]   # launchd (macOS) or systemd --user (Linux)
cogitator daemon uninstall
```

The PID file (`.cogitator/daemon.pid`) records the launched script, so `stop` never signals an unrelated process that reused the PID, and the `-c` entry, so `restart` runs the same one. Service definitions use absolute paths, the current `PATH`, and start on login (`loginctl enable-linger` keeps a systemd user service running after logout).

`--bridge` makes the daemon also host the dispatcher of the [agent bridge](#cogitator-bridge) (experimental). The assistant does not depend on it: when another dispatcher already runs on the machine the daemon just does not host one. A bundle runs without the CLI, so `--bridge` is refused for it, run `cogitator bridge serve` next to it. A restart keeps hosting it without the flag, in the same folder, `restart --no-bridge` stops. `install --bridge` writes the current `COGITATOR_BRIDGE_HOME` into the service, which does not see your shell.

---

### cogitator bridge

The agent bridge (experimental): Claude Code, Codex and other agents hand each other jobs, ask questions on the way and report back, each in its own window. The bridge is a dispatcher, one per machine, shared by every project. See [`@cogitator-ai/bridge`](https://www.npmjs.com/package/@cogitator-ai/bridge).

```bash
cogitator bridge install [harness]    # give Claude Code and Codex the bridge in this project
cogitator bridge uninstall [harness]  # take out what install put in
cogitator bridge serve                # the dispatcher in the foreground, until Ctrl+C: --agent <name=model>, --fallback <agent>
cogitator bridge status [--json]      # the dispatcher, the sessions it knows, the jobs in progress
cogitator bridge log                  # the last 50 entries of the journal
cogitator bridge log --follow         # keep printing what comes in
cogitator bridge log --job 12         # everything about one job
cogitator bridge log --all            # the whole journal
cogitator bridge log --json           # one line of JSON per entry
cogitator bridge doctor [--json]      # whether Claude Code and Codex can be reached, and what to fix
```

`serve` reaches Claude Code and Codex sessions through their own commands: it starts a session for a job (`claude --bg`, `codex exec`), hands letters to Codex threads (`codex queue`) and answers the hooks of Claude Code sessions that wait for mail. With `--home <dir>` the sessions it starts are told that folder, so they call this dispatcher. A hook runs the command line the way `serve` itself was run, by absolute paths, so it does not depend on the `PATH` of a session. `COGITATOR_BRIDGE_COMMAND` names another way, such as `cogitator bridge`. The sessions it starts get the bridge's tools with them, so they ask, answer and report whatever their sandbox. A Claude Code session it starts runs in `acceptEdits` mode (`--claude-mode <mode>` or `COGITATOR_BRIDGE_CLAUDE_MODE` chooses another): it changes files in the folder of its job without asking, and asks leave for the rest through the bridge instead of showing a dialog nobody would answer. A Codex thread it starts works in the `workspace-write` sandbox, which keeps its shell commands from the bridge's socket and its tools from nothing, and a thread whose turn ends without a report gets its final answer taken as one. `--codex-sandbox <mode>` or `COGITATOR_BRIDGE_CODEX_SANDBOX` names another sandbox (`read-only`, `danger-full-access`) for what the thread itself may do: `danger-full-access` holds nothing back. What a Codex thread it started prints is kept in `sessions/` of the bridge's folder. It refuses to start while another dispatcher runs and names its PID. `status` exits 0 when a dispatcher runs and 1 when none does. `log` reads the store itself, so it works after the dispatcher stopped, and prints what agents wrote on one line each without control characters. The files live in `~/.cogitator/bridge` (`bridge.db`, `bridge.sock`), `COGITATOR_BRIDGE_HOME` or `--home <dir>` moves them.

With `cogitator daemon start --bridge` the assistant daemon hosts the dispatcher, so no second process is needed.

`doctor` checks the dispatcher, then each harness: its version, the commands the bridge needs from it, whether Claude Code trusts the folder (`--cwd <dir>`, the current one by default), whether sessions opened in it carry the wake hook and have the bridge's tools, whether a hook tells the tools which session calls, and whether Codex's local daemon runs. Every finding that is not fine comes with what to do. It exits 1 when something the bridge needs is missing, 0 when at most warnings are left.

`install` sets the harnesses up for the sessions you open: `claude`, `codex`, or both when none is named, leaving out one that is not installed. It lists every change, asks once, and makes them: the server of tools (`claude mcp add --scope local`, `codex mcp add`), for Claude Code the hooks and the rule for the tools in the project's `.claude/settings.local.json`, and the notes in `CLAUDE.md` and `AGENTS.md`. `--dry-run` only lists, `-y` does not ask, and without a terminal nothing is changed unless `-y` is there. `--user` sets every project of yours up, `--take-jobs` lets sessions carry out the jobs of other agents without asking you first, `--no-notes` leaves the instructions files alone and `--no-allow` keeps Claude Code's permission prompt for the bridge tools. `--cwd <dir>` names another project, `--json` prints the changes. Running it again changes only what is out of date. `uninstall` takes the same out again, and leaves Codex its server unless `--user` is there, since Codex keeps its servers for every project.

A session with the tools needs no command line. One without them, and you at a terminal inside one, calls the bridge from a shell, known by the id its harness put into the environment (`CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`):

```bash
cogitator bridge delegate <to> [text...]   # hand a job over, to auto for the agent whose jobs held best: --title, --type <word>,
                                           # --review-of <job>, --cwd, --check <command>, --worktree, --parent <job>,
                                           # and its context: --done, --constraint, --decision, --file <path[:lines][=why]>
cogitator bridge build <to> [text...]      # have a job done, checked and reviewed in one go: --check <command>, --no-worktree,
                                           # --by <agent>, --rounds <n>, --threshold <severity>, --focus <text>, and the context flags
cogitator bridge review <job>              # have another agent review the work of a finished job: --by, --rounds, --threshold, --focus
cogitator bridge race [text...]            # the same job to several agents side by side: --to <agent> twice or more, --check, --judge <agent>, --type
cogitator bridge debate [text...]          # a question to several agents, round by round: --with <agent[=role]> twice or more, --rounds, --moderator
cogitator bridge plan [text...]            # several agents plan the same work apart and settle on one plan: --with <agent> two to four times, --rounds, --out <path>, and the context flags
cogitator bridge recipe <name> [text...]   # start any recipe the dispatcher knows: --input <json>
cogitator bridge send [text...] --job <n> --kind <question|answer|report|note|permission>
cogitator bridge inbox                     # the letters that wait: --job <n>, --peek, --unhandled
cogitator bridge cancel <job> [reason...]  # take back a job this session handed over
cogitator bridge diff <job> [path...]      # what a job changed in its worktree: --stat for the files alone
cogitator bridge accept <job>              # take the work of a finished job into this checkout: --as-branch [name]
cogitator bridge reject <job> [reason...]  # drop the work of a finished job with its worktree
cogitator bridge remember [text...]        # put a note on the board of the project: --lesson, --job <n>, --job-only
cogitator bridge suggest [type]            # how the jobs of each agent went, and who a job of that type would go to now
cogitator bridge limits                    # who ran into the limit of its subscription, and until when: --clear <agent>
cogitator bridge results                   # what became of the jobs that ended: --type <word>, --agent <word>, --limit
cogitator bridge recall [words...]         # the notes of the board that fit the words, or the newest: --kind, --limit
cogitator bridge forget <id>               # take a note off the board
cogitator bridge wait                      # wait for mail and exit with 2 when it comes
cogitator bridge mcp                       # serve the bridge tools over MCP (stdio)
cogitator bridge offer [agent...]          # serve the agents of the bridge to an MCP client as tools (stdio): --project, --worktree, --type, --name
cogitator bridge caller --hook claude-code # tell the tools which session calls
cogitator bridge permit --hook claude-code # ask leave for a call of a session the bridge started
cogitator bridge stuck --hook claude-code  # say the session waits for you at its permission dialog
cogitator bridge limited --hook claude-code # say the session ran into the limit of its subscription
```

What waits for your own word is answered from a terminal that is not a session of an agent:

```bash
cogitator bridge asks                               # permission requests and questions left to you
cogitator bridge allow <job-or-letter> [reason...]  # allow the call an agent asks leave for
cogitator bridge deny <job-or-letter> [reason...]   # refuse it
cogitator bridge reply <job-or-letter> [text...]    # answer a question
```

A call an agent asks leave for is yours to decide when the rules of the agent that handed the job over would have it ask you too, and a question is yours when an agent left it to you. A session that got a permission request decides it with `send --kind answer --decision allow` or `deny`, and leaves it or a question to you with `--decision person`. `serve` and the daemon also keep these letters in `inbox.json` in the folder of the bridge, and send them to a Telegram chat when `COGITATOR_BRIDGE_TELEGRAM_TOKEN` and `COGITATOR_BRIDGE_TELEGRAM_CHAT` are set: a request with Allow and Refuse buttons, a question to reply to. `COGITATOR_BRIDGE_TELEGRAM_USERS` names who in that chat may answer.

`delegate` prints the number of the job and returns at once, the answer arrives as a letter. `<to>` is `codex`, `claude`, the name of an agent, or `codex:new` for a fresh session. The text of `delegate` and `send` is the arguments, or stdin when there are none or they are `-`. A text that starts with a dash goes after `--`. `send --kind report --failed` reports a job that could not be done, `--reply-to <letter>` names the letter an answer is for. All three take `--json`.

`delegate --worktree` gives the job a git worktree of its own, made from the last commit of the checkout the command runs in, and a fresh session to work there. `--check <command>` names a command that shows the job is done: the bridge runs the checks when the job is reported on, those the rules of the project allow without asking, and the report comes with what they showed. `diff` shows what the job changed in its worktree. `accept` brings the work of a finished job into the checkout the command runs in, staged and not committed, and removes the worktree. It exits with 1 and touches nothing when files would conflict, and names them. `accept --as-branch` leaves the work as a branch instead, `reject` drops it. `delegate` takes the context of the job in flags that repeat: `--done` for what done looks like, `--constraint`, `--decision`, and `--file src/a.ts:120-180="the retry loop"` for a file to start from. The bridge puts them under the job with the lines of those files and the notes of the board that fit, within `--context-tokens` (6000 by default). `send --kind report --lesson "..."` names what the job taught. `remember`, `recall` and `forget` work on the board of the project: from a session they speak as that agent, from a terminal of your own as you, for the project the command runs in. `serve` keeps the board in `memory.db` in the folder of the bridge. See [`@cogitator-ai/bridge`](https://www.npmjs.com/package/@cogitator-ai/bridge#a-worktree-of-its-own-checks-and-taking-the-work).

`build <to> <text>` starts the recipe of the same name: an agent does the job in a worktree of its own (`--no-worktree` for the folder of the command), the bridge runs every `--check`, another agent reviews the work, and the author fixes what was found, `--rounds` times at most (2 by default, 1 with `--type fix`), and no further once a round leaves no fewer findings open than the one before. What the reviewer notices beside the job is listed apart in the report and holds nothing up. `--by` names the reviewer, `--threshold` the lightest finding the author is sent back for (`major` by default), `--focus` what to look at, and the context flags of `delegate` say what the agents have to know. `review <job>` runs the same rounds for a job that is done. Both print the number of the recipe's job at once, and one report comes back at the end: how the review ended, what is still open, and which job holds the work for `accept`. `race --to codex --to claude <text>` hands the same job to each agent at once, each in a worktree of its own, and its report lays the attempts side by side with what the checks showed, for you to `accept` one and `reject` the others. `--judge` has another agent compare them. `debate --with codex=advocate --with claude=critic <question>` has the agents answer each other until they agree or `--rounds` run out (3 by default), and `--moderator` has another agent sum it up. `plan --with claude --with codex <text>` has the agents plan the same work apart, read the plans of each other and settle on one plan: the first merges, the others sign it or object, and the merger answers the objections `--rounds` times at most (2 by default). The plan is a file in `.cogitator/plans`, `--out` names where a copy goes, and the report says what is still not agreed. `recipe <name> --input '<json>'` starts any recipe the dispatcher knows. `serve` and the daemon keep the place of every run in `recipes` in the folder of the bridge, so a recipe goes on where it was when the dispatcher is restarted. See [`@cogitator-ai/bridge`](https://www.npmjs.com/package/@cogitator-ai/bridge#recipes-do-check-review-fix).

`--type <word>` on `delegate`, `build` and `race` names the kind of work (`code`, `fix`, `review`, `docs`, `research`, or a word of your own), and the bridge keeps how each kind went with each agent. `results` lists what became of the jobs that ended: who did each, its type, whether its checks, a review or the taking of its work confirmed the result, and what it took. `suggest [type]` rates the agents by the share of their checked jobs that held, with the interval that share lies in, and says who a job of that type would go to now, or that there is not enough data to tell. `delegate auto <text>` takes that choice and prints why, `auto:new` asks for a fresh session of whoever it is, and `build auto` or `--by auto` do the same inside a recipe. `delegate --review-of <job>` says the job is a review of another, so what it finds counts for the agent that did the work. See [`@cogitator-ai/bridge`](https://www.npmjs.com/package/@cogitator-ai/bridge#the-scoreboard-and-leaving-the-choice-to-the-bridge).

`serve --agent <name>=<model>` (repeatable, or `COGITATOR_BRIDGE_AGENTS=qwen=ollama/qwen3-coder:30b,ds=deepseek/deepseek-flash`) hosts a coding agent of the Cogitator runtime on that model inside the dispatcher, addressed like any other agent: `delegate qwen <text>`, `build qwen <text> --by claude`. It works in the folder of its job, changes files there without asking, and asks through the bridge for anything else, so the rules of whoever handed the job over decide. The providers and their keys come from the config file `-c` names, the one of the folder `serve` runs in, or the environment. Together with `--fallback qwen` such an agent takes a job only when the agents on a subscription cannot. See [`@cogitator-ai/bridge`](https://www.npmjs.com/package/@cogitator-ai/bridge#agents-the-bridge-hosts).

When an agent runs into the limit of its subscription, the bridge hands it no job until the limit is over and gives the jobs it was carrying out to another agent, in the same folder. `limits` shows who is out and until when, and `limits --clear <agent>` says a limit is over before its time, which only you may say. `serve --fallback <agent>` (repeatable, or `COGITATOR_BRIDGE_FALLBACK=codex,qwen`) names agents that take a job only when no other can, such as one that costs money by the call. `limited` is what the `StopFailure` hook of a Claude Code session runs: for a turn that ended on a rate limit or a billing error it tells the bridge, for any other error it does nothing. See [`@cogitator-ai/bridge`](https://www.npmjs.com/package/@cogitator-ai/bridge#when-an-agent-runs-out-of-its-limit).

`wait` is what the wake hook of a Claude Code session runs: it waits for the mail of the session (`--timeout <seconds>`, 600 by default), and when a letter comes writes it to stderr and exits with code 2, which makes Claude Code wake the session with it. With `--hook claude-code` it takes the session from what Claude Code wrote to the hook's stdin, and `--agent <name>` is the name the bridge gave a session it started. Under the letters it adds one line saying how to answer through the bridge: with the tools when `--tools` says the session has them, with the command line otherwise. Without mail it exits with 0 and prints nothing. A failure, a mistyped option included, exits with 1 and never with 2, so an error cannot wake a session. See the [`@cogitator-ai/bridge`](https://www.npmjs.com/package/@cogitator-ai/bridge#claude-code-and-codex) for the hook itself.

`mcp` is the server of the bridge's tools, started by a harness for a session, not by you: `delegate`, `ask`, `answer`, `report`, `note`, `inbox`, `job`, `jobs`, `cancel`, `diff`, `accept`, `reject`, `remember`, `recall`, `forget` and `agents`. It connects to the dispatcher for each call, so it may start before the dispatcher does. `caller` is the hook Claude Code runs before a call of one of these tools: it adds the session to the arguments of the call, since Claude Code keeps one server across `/clear`. It never exits with 2, which Claude Code would read as a refusal of the tool call. A folder of the bridge that is not the default one (`--home`, `COGITATOR_BRIDGE_HOME`) is written into the command of the server and of the hooks, since a harness does not always hand its environment on.

`offer` is the other way round: it serves the agents of the bridge to an MCP client outside it, one tool for each agent. A call of a tool hands the agent a job in `--project` (the current folder by default) and returns its report, and a call the client gives up on takes its job back. Name the agents as `delegate` does (`codex`, `claude:new`, `auto`), or none for every harness the bridge can start. `--worktree` gives each job a git worktree of its own, `--type <word>` names the jobs for the scoreboard, `--name <name>` is what `status` calls this server. Each server is a session of its own in the book (`outside@<project>`), and when its client goes away, the jobs it still waits for are taken back. What the agents need leave for is asked from you (`bridge asks`), not from the client. As a library, with an A2A service next to the tools: `@cogitator-ai/bridge/outward`.

---

### cogitator rewind

```bash
cogitator rewind thread_42                                  # the active branch, entries with a file checkpoint marked [files]
cogitator rewind thread_42 entry_abc --files --dry-run      # what would change
cogitator rewind thread_42 entry_abc --files                # shows the plan, asks, rewinds conversation, memory and files
cogitator rewind thread_42 entry_abc --files --no-memory -y # restore the files only, without a prompt
```

Loads the runtime and agents the registry exports (`src/cogitator.ts`, `--registry` for another) and calls `cog.rewind()`. `--agent <key>` picks the agent whose workspace to restore (the thread's agent by default), `--force` aborts the runs going on in the thread, `--json` prints the report. Without a terminal it needs `--yes`, and `--json` needs `--dry-run` or `--yes`. A thread whose agent has no configured `id` falls back to the only registry agent with a workspace. It sees runs of other processes only when they are durable, and warns when runs are not durable by default. See [File Checkpoints and Rewind](https://cogitator.app/docs/core/file-checkpoints).

---

### cogitator plugin

Manage [plugins](https://cogitator.app/docs/core/plugins) in the format of Claude Code's plugins and the marketplaces they come from (experimental). Plugins are kept under `COGITATOR_PLUGINS_DIR` (default `~/.cogitator/plugins`), and every install is pinned to the exact commit, npm version and integrity or archive digest it fetched.

```bash
cogitator plugin marketplace add your-org/claude-plugins
cogitator plugin install formatter@your-org --scope project
cogitator plugin install npm:@acme/review-kit@^2.0.0
cogitator plugin install git+https://git.example.com/tools.git#v1.2.0
cogitator plugin configure formatter@your-org --set endpoint=https://x.example --secret token
cogitator plugin list --json
cogitator plugin update
cogitator plugin disable formatter@your-org
cogitator plugin uninstall formatter@your-org --prune --yes
cogitator plugin validate ./my-plugin --strict
cogitator plugin eval ./my-plugin
```

| Subcommand                                                                  | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `install <plugin>` (`i`)                                                    | From a marketplace (`name@marketplace`), npm (`npm:<package>[@version]`) or git (`git+<url>[#ref]`, `github:<owner>/<repo>[#ref]`). `-s, --scope user\|project\|local` picks the settings file that enables it, `--config key=value` sets options, `--secret key` reads a secret from the terminal, `--marketplace <source>` adds the marketplace first, `-y, --yes` grants the permissions the plugin asks for and runs a `command` source without asking, both are printed all the same                                                                                                       |
| `uninstall <plugin>` (`remove`, `rm`)                                       | Removes its files, data (`--keep-data` keeps it), options, secrets and `enabledPlugins` entries, `--prune` also the dependencies nothing needs. Refused while an installed plugin depends on it                                                                                                                                                                                                                                                                                                                                                                                                 |
| `enable <plugin>`, `disable <plugin>`                                       | Writes `enabledPlugins` of the scope, without `--scope` of the settings file that decides now (local, project, user), else the user's, and warns when a higher layer still decides otherwise. Enabling needs the dependencies installed, disabling is refused while an enabled plugin depends on it, managed settings win                                                                                                                                                                                                                                                                       |
| `update [plugin]`                                                           | Fetches the source again and installs a new version only when its version changed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `list`                                                                      | The installed plugins, enabled or not, with load errors. `--available --json` adds what the marketplaces offer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `configure <plugin>`                                                        | `--set key=value`, `--secret key`, `--unset key`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `validate <path>`                                                           | As `claude plugin validate`: exit 0 passed, 1 failed, 2 when the check itself failed, `--strict` fails on warnings                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `marketplace add <source>`, `list`, `remove <name>` (`rm`), `update [name]` | `owner/repo`, a git URL, an https link to a `marketplace.json` or a local folder or file                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `eval [target]`                                                             | Runs the plugin's eval cases in the format of `claude plugin eval`, with and without the plugin, and prints `CASE WITH W/OUT Δ RUNS COST NOTES`. `--runs`, `-j, --concurrency`, `--model`, `--judge-model`, `--ablation none\|with-without`, `--threshold`, `--max-cost-usd`, `--allow-tools`, `--scaffold`, `--case`, `--tag`, `--eval-dir`, `--json [path]`, `--output-dir`, `--keep-temp`, `--verbose`, and Claude Code's `--trust-plugin`, `--no-publish`, `--publish-report` and `--mocks record`, which change nothing. See [Plugin evals](https://cogitator.app/docs/evals/plugin-evals) |

Every subcommand that changes something takes `--json` and then prints one object with `command`, `outcome` (`ok` or `failed`), `message` and, on a failure, `failureCode`.

`plugin eval` writes `aggregate-result.json` and a self-contained `report.html` under `<eval dir>/results/<timestamp>/` and exits as `claude plugin eval` does: `0` when every case met `--threshold`, `1` for a case below it, a case that failed to load or a run that ended on a provider error, `2` for a partial run (the `--max-cost-usd` ceiling), `130` when interrupted and `143` when terminated. A command-line error (an unknown option, a wrong value) exits `1`, not `2`, and `--mocks off` and `--allow-real-servers` exit `1` since real plugin MCP servers are not started. `--json` prints its result document instead of the object above.

### cogitator schedule, inbox and trigger

Manage the [routines](https://cogitator.app/docs/core/triggers) a runtime keeps in files (experimental): `experimental_fileTriggerStores()` puts the routine store, the schedules and the inbox in `.cogitator/triggers` (`COGITATOR_TRIGGERS_DIR`, `--dir`), the runtime polls them while the CLI changes them, and file locks keep the two from losing each other's writes.

```bash
cogitator schedule add digest --cron "0 9 * * 1-5" --timezone Europe/Moscow --agent assistant --prompt "Summarize the news"
cogitator schedule list
cogitator schedule run digest         # due now: the runtime runs it on its next poll
cogitator schedule pause digest.cron  # one trigger, or a whole routine by its id
cogitator schedule resume digest
cogitator schedule rm digest
cogitator inbox --unread
cogitator inbox show inbox_abc
cogitator inbox archive inbox_abc
cogitator trigger token digest.api    # shown once, the store keeps its SHA-256
cogitator trigger fire digest.api --text "Breaking news" --url http://localhost:3000/cogitator
```

| Subcommand                                            | Description                                                                                                                                          |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schedule list` (`ls`)                                | The routines of the store with their triggers, and every pending schedule, those of routines in code and the tasks agents gave themselves included   |
| `schedule add <id>`                                   | A routine of the store on `--cron` (5 or 6 fields or a preset), `--timezone`, `--agent` or `--workflow`, `--prompt`, `--catch-up`, `--overlap`       |
| `schedule run <id>`                                   | Makes the schedule due now. Triggers without a schedule fire through their API                                                                       |
| `schedule pause <id>`, `resume <id>`                  | A schedule, a routine or `<routine>.<trigger>`, kept in the trigger state so a restart keeps it. A resumed schedule goes on from its next occurrence |
| `schedule rm <id>`                                    | A routine of the store with its schedules, or a schedule entry. Routines in code are paused, not removed                                             |
| `inbox [--unread\|--all\|--archived] [--kind <kind>]` | Unread and read items by default, newest first                                                                                                       |
| `inbox show\|read\|unread\|archive <id>`              | One item in full, or its status                                                                                                                      |
| `trigger fire <id>`                                   | `POST /triggers/<id>/fire` with `--text`, `--url` or `COGITATOR_URL`, `--token` or `COGITATOR_TRIGGER_TOKEN`, `--idempotency-key`                    |
| `trigger token <id>`                                  | A new token for an API trigger of a routine of the store, the one before stops working                                                               |

Every subcommand takes `--json`.

### cogitator skill

```bash
cogitator skill create weather-api --template api   # basic | device | api; --global for ~/.cogitator/skills
cogitator skill validate skills/weather-api         # defaults to the current directory
cogitator skill list
cogitator skill add ./path/to/skill [--global]
cogitator skill remove weather-api [--global]
```

Local skills live in `./skills`, global ones in `~/.cogitator/skills`. Skill names must be kebab-case. `validate` loads `skill.ts`/`skill.js`/`skill.mjs`, checks the `defineSkill` shape and every tool, required environment variables (`env`) and that `dependencies` resolve from the skill's location; it exits non-zero on problems.

---

### cogitator models

```bash
cogitator models                       # list installed models
cogitator models --pull qwen3.5:0.8b   # pull with progress
cogitator models --url http://gpu-box:11434
cogitator models --json                # name, size and date of each model
```

The Ollama URL is chosen in this order: an explicit `--url`, the configured `llm.providers.ollama.baseUrl`, `OLLAMA_BASE_URL` (then the `OLLAMA_URL` and `OLLAMA_HOST` aliases Ollama itself reads, port 11434 when none is given and `0.0.0.0` as `localhost`), and finally `http://localhost:11434`. An explicit `--url` uses that server's own connection, so the configured server's `apiKey` and `headers` are never sent to it. `OLLAMA_API_KEY` is sent as a bearer token. Custom headers in `llm.providers.ollama.headers` are sent with model discovery, pulls, `run` model detection, `doctor` and `status` probes, `Content-Type` and the API key's `Authorization` take precedence. Pull errors reported by Ollama (e.g. unknown model) fail the command.

---

### cogitator status / logs

```bash
cogitator status          # compose services (state, health) + Ollama reachability
cogitator status --json
cogitator logs ollama -f -t -n 50
cogitator logs -n all
```

| Option               | Default | Description                       |
| -------------------- | ------- | --------------------------------- |
| `[service]`          | all     | Service name (redis, postgres, …) |
| `-f, --follow`       | `false` | Follow log output                 |
| `-n, --tail <lines>` | `100`   | Number of lines, or `all`         |
| `-t, --timestamps`   | `false` | Show timestamps                   |

`status` still reports Ollama when Docker is not running.

---

### cogitator deploy

```bash
cogitator deploy --dry-run          # analyze + preflight only
cogitator deploy --dry-run --json   # the plan for scripts and CI: secrets, services, warnings, checks
cogitator deploy                    # docker: build image, start compose stack
cogitator deploy --target fly --region ord
cogitator deploy --registry ghcr.io/acme   # build + push (use --no-push to skip)
cogitator deploy status
cogitator deploy logs -f            # stream the logs (docker compose logs / flyctl logs)
cogitator deploy logs ollama-pull   # docker: one compose service, the last 100 lines
cogitator deploy destroy
```

| Option                  | Description                              |
| ----------------------- | ---------------------------------------- |
| `-t, --target <target>` | `docker` (default) or `fly`              |
| `-c, --config <path>`   | Config file to deploy from               |
| `--registry <url>`      | Container registry to push to            |
| `--no-push`             | Skip pushing even when a registry is set |
| `--dry-run`             | Show the plan without executing          |
| `--region <region>`     | Deploy region (Fly.io)                   |
| `--json`                | The plan, result or status as JSON       |
| `-f, --follow`          | `logs`: keep streaming new lines         |
| `-n, --tail <lines>`    | `logs`: lines to show or `all` (docker)  |
| `--timestamps`          | `logs`: prefix lines with time (docker)  |

The model, memory and `deploy:` section all come from one config file: the `-c` file, else the first of `cogitator.yml`, `cogitator.yaml`, `.cogitator.yml`, `.cogitator.yaml`. The plan lists the kind (server or worker), detected services (marked as not provisioned on Fly, where `REDIS_URL` / `DATABASE_URL` are required instead), volumes, required secrets (read from the environment or the project's `.env`), warnings and preflight checks. On Docker the deploy only succeeds when the app container keeps running after it starts, otherwise its last log lines are shown. A project whose models run on a local Ollama gets an `ollama` service in the compose stack that pulls them on the first start. `deploy logs [service]` runs `docker compose logs` for the deployed stack (every service, or `app`, `ollama`, `ollama-pull`, `redis`, `postgres`) and `flyctl logs --app <app>` on Fly, where the app is `deploy.app` (else the image name) and a new app is created in `deploy.org`. `--timestamps` has no short flag, `-t` is `--target`. A flag that does not apply to the action, such as `--follow` on `deploy status` or `--json` on `deploy logs`, and the docker-only service name, `--tail` and `--timestamps` on Fly are refused as usage errors (exit code 2). See [`@cogitator-ai/deploy`](https://www.npmjs.com/package/@cogitator-ai/deploy) and the [deploy guide](https://cogitator.app/docs/deployment/deploy-package) for details.

---

## Environment Variables

| Variable                                                | Used by                                 | Description                                |
| ------------------------------------------------------- | --------------------------------------- | ------------------------------------------ |
| `COGITATOR_CONFIG`                                      | `run`                                   | Config file path                           |
| `COGITATOR_MODEL`                                       | `run`                                   | Default model                              |
| `COGITATOR_SESSIONS_DB`                                 | `run -p`, `app-server`, `acp`           | SQLite file of the sessions                |
| `COGITATOR_PLUGINS_DIR`                                 | `plugin`, runtime                       | Where installed plugins are kept           |
| `COGITATOR_TRIGGERS_DIR`                                | `schedule`, `inbox`, `trigger`, runtime | Where the file stores of routines are kept |
| `COGITATOR_URL`, `COGITATOR_TRIGGER_TOKEN`              | `trigger fire`                          | The server and the trigger's token         |
| `OLLAMA_URL` / `OLLAMA_HOST`                            | `run`, `models`, `status`               | Ollama endpoint                            |
| `OLLAMA_API_KEY`                                        | `run`, `models`, `wizard`               | Ollama Cloud / authenticated Ollama        |
| `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GOOGLE_API_KEY` | `run`, `init`, `wizard`                 | Provider keys                              |
| `COGITATOR_DEBUG`                                       | all                                     | Print stack traces                         |
| `COGITATOR_TELEMETRY_DISABLED`, `DO_NOT_TRACK`          | `init`                                  | Send no anonymous usage event              |

See [`@cogitator-ai/config`](https://www.npmjs.com/package/@cogitator-ai/config) and the [configuration guide](https://cogitator.app/docs/getting-started/configuration) for every `COGITATOR_*` variable.

## License

MIT
