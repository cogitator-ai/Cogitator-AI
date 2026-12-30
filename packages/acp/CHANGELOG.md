# @cogitator-ai/acp

## 0.2.30

### Patch Changes

- Updated dependencies []:
  - @cogitator-ai/core@0.88.1
  - @cogitator-ai/app-server@0.3.16
  - @cogitator-ai/mcp@19.13.1

## 0.2.29

### Patch Changes

- Updated dependencies [[`d063cdd`](https://github.com/cogitator-ai/Cogitator-AI/commit/d063cdd2a90405fa0c31b1477f624fa6973fc0a5), [`a5bb540`](https://github.com/cogitator-ai/Cogitator-AI/commit/a5bb5401bc4143fe485df00117123b37f7cbf0c1), [`713b882`](https://github.com/cogitator-ai/Cogitator-AI/commit/713b882735b04e417f511559bb979c9952033c95), [`713b882`](https://github.com/cogitator-ai/Cogitator-AI/commit/713b882735b04e417f511559bb979c9952033c95)]:
  - @cogitator-ai/core@0.88.0
  - @cogitator-ai/types@0.96.0
  - @cogitator-ai/mcp@19.13.0
  - @cogitator-ai/app-server@0.3.16
  - @cogitator-ai/server-shared@0.17.14

## 0.2.28

### Patch Changes

- Updated dependencies [[`14b6c9f`](https://github.com/cogitator-ai/Cogitator-AI/commit/14b6c9fbf7ea8d7a46fb5eacaf8237d12a0c5197), [`cc12e4e`](https://github.com/cogitator-ai/Cogitator-AI/commit/cc12e4e8c4e4dc69257a5d7f78ed398adecd1ebd), [`1b53224`](https://github.com/cogitator-ai/Cogitator-AI/commit/1b53224f8650a595d8a9bc031a20d464aa19b1b7), [`0c91655`](https://github.com/cogitator-ai/Cogitator-AI/commit/0c91655f7d379dfc44ddd602e3f7d192afbbd251), [`58b68eb`](https://github.com/cogitator-ai/Cogitator-AI/commit/58b68eb806516a158e24c7a9d4b71205429379cb)]:
  - @cogitator-ai/core@0.87.0
  - @cogitator-ai/types@0.95.0
  - @cogitator-ai/app-server@0.3.15
  - @cogitator-ai/mcp@19.12.22
  - @cogitator-ai/server-shared@0.17.13

## 0.2.27

### Patch Changes

- Updated dependencies []:
  - @cogitator-ai/core@0.86.9
  - @cogitator-ai/app-server@0.3.14
  - @cogitator-ai/mcp@19.12.21

## 0.2.26

### Patch Changes

- Updated dependencies [[`72eba70`](https://github.com/cogitator-ai/Cogitator-AI/commit/72eba7023be69a855dfce4e0efd36f29895f65df), [`64ad953`](https://github.com/cogitator-ai/Cogitator-AI/commit/64ad9530ada39c678c3bfa52f3d1287492ffe376), [`b288fd4`](https://github.com/cogitator-ai/Cogitator-AI/commit/b288fd4fa1273fc6849a807fc0448f9259313577)]:
  - @cogitator-ai/core@0.86.8
  - @cogitator-ai/types@0.94.3
  - @cogitator-ai/app-server@0.3.14
  - @cogitator-ai/mcp@19.12.20
  - @cogitator-ai/server-shared@0.17.12

## 0.2.25

### Patch Changes

- Updated dependencies [[`35c4ecc`](https://github.com/cogitator-ai/Cogitator-AI/commit/35c4ecc4cb878003e2de9378f49efcf95dd29567), [`db4b51b`](https://github.com/cogitator-ai/Cogitator-AI/commit/db4b51b2562fb318d4e95420c6ff8498ff6ae53b), [`c0b5c38`](https://github.com/cogitator-ai/Cogitator-AI/commit/c0b5c38507860b7ffb3472f1765d5aabbd622a5c), [`1d4b819`](https://github.com/cogitator-ai/Cogitator-AI/commit/1d4b81956f1bdab96dffa6b7aee908730f14c6d3)]:
  - @cogitator-ai/core@0.86.7
  - @cogitator-ai/types@0.94.2
  - @cogitator-ai/app-server@0.3.13
  - @cogitator-ai/mcp@19.12.19
  - @cogitator-ai/server-shared@0.17.11

## 0.2.24

### Patch Changes

- Updated dependencies [[`ccde838`](https://github.com/cogitator-ai/Cogitator-AI/commit/ccde838088861599aa4a0bd2989df499dc71a6fe)]:
  - @cogitator-ai/core@0.86.6
  - @cogitator-ai/types@0.94.1
  - @cogitator-ai/app-server@0.3.12
  - @cogitator-ai/mcp@19.12.18
  - @cogitator-ai/server-shared@0.17.10

## 0.2.23

### Patch Changes

- Updated dependencies [[`6cdcbc3`](https://github.com/cogitator-ai/Cogitator-AI/commit/6cdcbc3e993f5327e56ba9a1a05871828e835bda), [`bb7f7e3`](https://github.com/cogitator-ai/Cogitator-AI/commit/bb7f7e30b259d33ef184c6207ba69f66254aa963)]:
  - @cogitator-ai/core@0.86.5
  - @cogitator-ai/app-server@0.3.11
  - @cogitator-ai/mcp@19.12.17

## 0.2.22

### Patch Changes

- [#446](https://github.com/cogitator-ai/Cogitator-AI/pull/446) [`76bcac9`](https://github.com/cogitator-ai/Cogitator-AI/commit/76bcac9a84b0831649cb820ffe5a4463a8716237) - Protocol clients and servers that hold their checks and recover:

  - `MCPServer` over HTTP answers a request whose target is no URL (`GET //`) with `400`. It ended the process, before `auth` was asked. The voice server `create-cogitator-app` writes had the same fault
  - `MCPServer` on a loopback host refuses pages of hosts that only start like one, such as `127.0.0.1.evil.test`. The deploy analyzer took such a host for this machine too
  - An external ACP agent that runs `./bash -c '...'` is decided as that program. Its script was matched against the rules instead, so a program of the workspace named like a shell ran under a rule such as `Bash(echo *)`
  - `MCPClient` starts a new session when the server forgot its own, as after a restart. Every call failed until the client was made anew
  - A tool call whose HTTP connection breaks fails with `MCPToolInterruptedError`, and requests that are safe to repeat are repeated. It failed with a bare `fetch failed`
  - A task goes on being polled through an outage, up to `retry.maxRetries` reconnects with backoff. The second failed poll lost it
  - An aborted call to a 2025-11-25 server fails with the reason of the abort. It was reported as a timeout
  - `MCPClient.connect(config, { signal })` stops connecting once the signal aborts, and `experimental_mcpConnector()` passes the signal of the run on. A connect that fails, and a `connectMCPServer()` that cannot list the tools, leave no server process behind
  - An ACP agent that does not end an interrupted turn no longer holds its thread: the turn ends after `cancelTimeout` (5 seconds by default) and the agent is stopped once no other thread uses it
  - `onError` of `AcpAgentProvider` always hears how the agent's process exited, and a turn it died in says so
  - `serveStdio` stops the workflows and swarms of a client that went away. The process stayed until they ended

- Updated dependencies [[`76bcac9`](https://github.com/cogitator-ai/Cogitator-AI/commit/76bcac9a84b0831649cb820ffe5a4463a8716237), [`ed7cc0e`](https://github.com/cogitator-ai/Cogitator-AI/commit/ed7cc0e686dedd4e5ffa94aa4fe5a6b1518e48c6)]:
  - @cogitator-ai/mcp@19.12.16
  - @cogitator-ai/app-server@0.3.11
  - @cogitator-ai/server-shared@0.17.9

## 0.2.21

### Patch Changes

- Updated dependencies [[`30680fc`](https://github.com/cogitator-ai/Cogitator-AI/commit/30680fcb16ffdda29ec5b661a69510d5979280e6)]:
  - @cogitator-ai/core@0.86.4
  - @cogitator-ai/app-server@0.3.10
  - @cogitator-ai/mcp@19.12.15

## 0.2.20

### Patch Changes

- Updated dependencies [[`20e8a6d`](https://github.com/cogitator-ai/Cogitator-AI/commit/20e8a6d4900cf9f304b418d9e7f1adc94e9dc8f0)]:
  - @cogitator-ai/types@0.94.0
  - @cogitator-ai/app-server@0.3.10
  - @cogitator-ai/core@0.86.3
  - @cogitator-ai/mcp@19.12.14
  - @cogitator-ai/server-shared@0.17.8

## 0.2.19

### Patch Changes

- Updated dependencies [[`c7974bf`](https://github.com/cogitator-ai/Cogitator-AI/commit/c7974bf3ded0f25b29ba0e14ccdc0140e079d65f), [`f59d679`](https://github.com/cogitator-ai/Cogitator-AI/commit/f59d6793eae31acf9b8368e56a7320c1e77b0d59), [`911b7ae`](https://github.com/cogitator-ai/Cogitator-AI/commit/911b7aeb2f8aebbf770b8e0b8b756a1aee92aa76)]:
  - @cogitator-ai/types@0.93.1
  - @cogitator-ai/core@0.86.2
  - @cogitator-ai/app-server@0.3.9
  - @cogitator-ai/mcp@19.12.13
  - @cogitator-ai/server-shared@0.17.7

## 0.2.18

### Patch Changes

- Updated dependencies []:
  - @cogitator-ai/core@0.86.1
  - @cogitator-ai/app-server@0.3.8
  - @cogitator-ai/mcp@19.12.12

## 0.2.17

### Patch Changes

- Updated dependencies [[`c0ceee6`](https://github.com/cogitator-ai/Cogitator-AI/commit/c0ceee65bacb508fc45558c724ffd6f2664325fe)]:
  - @cogitator-ai/types@0.93.0
  - @cogitator-ai/core@0.86.0
  - @cogitator-ai/app-server@0.3.8
  - @cogitator-ai/mcp@19.12.11
  - @cogitator-ai/server-shared@0.17.6

## 0.2.16

### Patch Changes

- Updated dependencies []:
  - @cogitator-ai/core@0.85.1
  - @cogitator-ai/app-server@0.3.7
  - @cogitator-ai/mcp@19.12.10

## 0.2.15

### Patch Changes

- Updated dependencies [[`4de8de4`](https://github.com/cogitator-ai/Cogitator-AI/commit/4de8de42e4c5577db2d4b24827554331ef465c63)]:
  - @cogitator-ai/types@0.92.0
  - @cogitator-ai/core@0.85.0
  - @cogitator-ai/server-shared@0.17.5
  - @cogitator-ai/app-server@0.3.7
  - @cogitator-ai/mcp@19.12.9

## 0.2.14

### Patch Changes

- Updated dependencies []:
  - @cogitator-ai/core@0.84.1
  - @cogitator-ai/app-server@0.3.6
  - @cogitator-ai/mcp@19.12.8

## 0.2.13

### Patch Changes

- Updated dependencies [[`b84c910`](https://github.com/cogitator-ai/Cogitator-AI/commit/b84c91062dfb86422017593a3df5b33b191c3283), [`791cfdd`](https://github.com/cogitator-ai/Cogitator-AI/commit/791cfdd136a9a27a3e5ee9fe0db5d69a455708b0)]:
  - @cogitator-ai/core@0.84.0
  - @cogitator-ai/app-server@0.3.6
  - @cogitator-ai/mcp@19.12.7

## 0.2.12

### Patch Changes

- Updated dependencies [[`2bda9f0`](https://github.com/cogitator-ai/Cogitator-AI/commit/2bda9f021cdb3fda1b26c54b0d3fc66676ee7aa3)]:
  - @cogitator-ai/core@0.83.0
  - @cogitator-ai/app-server@0.3.6
  - @cogitator-ai/mcp@19.12.6

## 0.2.11

### Patch Changes

- Updated dependencies [[`881b9ac`](https://github.com/cogitator-ai/Cogitator-AI/commit/881b9ac4582e4d61107196a2d29ff79ebed18ba6), [`247d259`](https://github.com/cogitator-ai/Cogitator-AI/commit/247d2594452a8f5e9f0e8107f151f16f944fff73)]:
  - @cogitator-ai/core@0.82.0
  - @cogitator-ai/types@0.91.0
  - @cogitator-ai/app-server@0.3.6
  - @cogitator-ai/mcp@19.12.5
  - @cogitator-ai/server-shared@0.17.4

## 0.2.10

### Patch Changes

- Updated dependencies [[`1719f1e`](https://github.com/cogitator-ai/Cogitator-AI/commit/1719f1ec188aec02b29c13f03dd443a056de7b20), [`4bc0c4f`](https://github.com/cogitator-ai/Cogitator-AI/commit/4bc0c4f8281c0f379d0e46cac2edf3090f2b4ef2)]:
  - @cogitator-ai/core@0.81.0
  - @cogitator-ai/app-server@0.3.5
  - @cogitator-ai/mcp@19.12.4

## 0.2.9

### Patch Changes

- Updated dependencies [[`e9ed1a8`](https://github.com/cogitator-ai/Cogitator-AI/commit/e9ed1a83adfdf0ee500ccea03769635e73cf6810)]:
  - @cogitator-ai/types@0.90.0
  - @cogitator-ai/core@0.80.0
  - @cogitator-ai/app-server@0.3.5
  - @cogitator-ai/mcp@19.12.3
  - @cogitator-ai/server-shared@0.17.3

## 0.2.8

### Patch Changes

- Updated dependencies [[`b47d9a1`](https://github.com/cogitator-ai/Cogitator-AI/commit/b47d9a140deaceb28de7ca89f37dca87fd681db6)]:
  - @cogitator-ai/core@0.79.2
  - @cogitator-ai/app-server@0.3.4
  - @cogitator-ai/mcp@19.12.2

## 0.2.7

### Patch Changes

- Updated dependencies [[`91c763e`](https://github.com/cogitator-ai/Cogitator-AI/commit/91c763e98c1d0a53d41bfa202183cf8dc1e9aa11)]:
  - @cogitator-ai/server-shared@0.17.2
  - @cogitator-ai/app-server@0.3.4

## 0.2.6

### Patch Changes

- Updated dependencies [[`2535be8`](https://github.com/cogitator-ai/Cogitator-AI/commit/2535be865cf32c6b86be122c6145aa93781b7043)]:
  - @cogitator-ai/types@0.89.1
  - @cogitator-ai/app-server@0.3.3
  - @cogitator-ai/core@0.79.1
  - @cogitator-ai/mcp@19.12.1
  - @cogitator-ai/server-shared@0.17.1

## 0.2.5

### Patch Changes

- Updated dependencies [[`1349034`](https://github.com/cogitator-ai/Cogitator-AI/commit/13490342cbe2bd9455589273a5cb06cc88e25885)]:
  - @cogitator-ai/core@0.79.0
  - @cogitator-ai/mcp@19.12.0
  - @cogitator-ai/app-server@0.3.2

## 0.2.4

### Patch Changes

- Updated dependencies [[`f2f3552`](https://github.com/cogitator-ai/Cogitator-AI/commit/f2f35525ba43b1033e3683d65f02c81ca5391792)]:
  - @cogitator-ai/mcp@19.11.0

## 0.2.3

### Patch Changes

- [#360](https://github.com/cogitator-ai/Cogitator-AI/pull/360) [`5e0ad73`](https://github.com/cogitator-ai/Cogitator-AI/commit/5e0ad73b8d507e1e9b85ac7af41519f8848ba497) - `AcpAgentProvider` no longer hangs on an agent that starts but never answers `initialize`, as an agent that is not signed in often does. The new `handshakeTimeout` option (30 seconds by default, `0` for no limit) stops such an agent and fails the turn with an error that names its command. `close()` now ends a start in progress and stops the agent it launched, where it used to wait for the connection forever and leave the agent running. An agent that exits before it answered is reported with its command and exit code instead of "ACP connection closed".

## 0.2.2

### Patch Changes

- Updated dependencies [[`4483b63`](https://github.com/cogitator-ai/Cogitator-AI/commit/4483b63469c0c43b3a5f496186f56be0e512edfa), [`4483b63`](https://github.com/cogitator-ai/Cogitator-AI/commit/4483b63469c0c43b3a5f496186f56be0e512edfa)]:
  - @cogitator-ai/app-server@0.3.2
  - @cogitator-ai/core@0.78.1
  - @cogitator-ai/mcp@19.10.1

## 0.2.1

### Patch Changes

- Updated dependencies [[`25087c3`](https://github.com/cogitator-ai/Cogitator-AI/commit/25087c3b0cac1340a9a3a9d9823045ed0c5a580c), [`25087c3`](https://github.com/cogitator-ai/Cogitator-AI/commit/25087c3b0cac1340a9a3a9d9823045ed0c5a580c)]:
  - @cogitator-ai/server-shared@0.17.0
  - @cogitator-ai/types@0.89.0
  - @cogitator-ai/core@0.78.0
  - @cogitator-ai/app-server@0.3.1
  - @cogitator-ai/mcp@19.10.0

## 0.2.0

### Minor Changes

- [#317](https://github.com/cogitator-ai/Cogitator-AI/pull/317) [`ac89cec`](https://github.com/cogitator-ai/Cogitator-AI/commit/ac89cec9ea8d288afd58f7dbbe1531f8425d757a) - The Agent Client Protocol, both ways: Cogitator agents now work inside Zed, JetBrains, Neovim, VS Code and every other ACP editor, and Claude Code, Codex, Gemini CLI or any agent of the ACP registry can run as an agent of your own app-server.

  New package `@cogitator-ai/acp`, built on the official SDK `@agentclientprotocol/sdk` (ACP v1):

  - `createAcpAgent({ host, cogitator })` serves the agent of an app-server `SessionHost` to an editor, `serveAcpStdio()` over stdio. A thread is an ACP session: `session/new`, `load` (replaying the conversation), `resume`, `list`, `close`, `delete`, `set_mode`, `set_config_option` and `prompt` and `cancel` all map onto the host. `initialize` offers an auth method, which the ACP registry asks of its agents.
  - The turn streams as `session/update`: message and thought chunks, tool calls with a title from the tool's presentation, their kind, the files they touch, the diff of an edit and the terminal a command ran in, the plan from `write_todos`, the session's title, and compaction notices (`compaction_update`, a notice or a thought, as the editor takes them).
  - Tool approvals ask with `session/request_permission`, with the diff of an edit in the question. `allow_always` and `reject_always` save the rule the request suggests as an allow or a deny rule. A plan of `plan` mode is approved in the editor ("Ready to code?"), a budget raised, and the questions of tools are asked as forms (`elicitation/create`) or answered by the next prompt.
  - Configuration options for the permission mode, the model and the reasoning effort, next to the session modes. The `/` menu lists the runtime's commands and the agent's `SKILL.md` skills.
  - `AcpClientWorkspace` is a `Workspace` over the editor: files read and written through `fs/*`, so the agent sees unsaved changes and the editor follows its edits, commands run in the editor's `terminal/*`, each as the editor advertised it, everything else and every path check on the session's directory. The MCP servers the editor gives a session connect through `MCPClient`.
  - `AcpAgentProvider` runs an external ACP agent as a session provider: a command it launches (`resolveAcpAgent()` knows `claude`, `codex`, `gemini`, `registry:<id>` and command lines) or an `AgentApp` in the process. Each thread is a session of the agent, kept across launches. Its `session/update` stream becomes stream events, so app-server clients see its turns as any other. Every `session/request_permission` is decided by `resolvePermission` in the thread's mode, a command as `run_command`, an edit as `edit_file`, its own tools as `acp__<agent>__<tool>`, and what would ask goes to the client of the turn. Its file and terminal requests are served from the provider's workspace with the same checks.
  - `registry/cogitator/` holds the card of `cogitator acp` for the ACP registry, ready to submit.

  App-server:

  - `SessionHost` takes `providers`, agents that run outside the runtime (`SessionProvider`), next to `agents`. `initialize` lists them with `external: true`. The host keeps their threads, messages and turns, their threads cannot be forked, rewound or reviewed and their turns take no steering.
  - `startTurn()` takes `run`: the workspace, reasoning and middleware of the turn, an agent made from the thread's, and listeners of the todo list and the tool results. `runOptions` passes options to every run, `updateThread()`, `getThread()` and `deleteThread()` are new.
  - `approval/request` offers `reject_always`, and a decision of a paused turn takes `remember` on a rejection too.

  CLI:

  - `cogitator acp` serves the `coding` harness agent to the editor that launches it, on the model of `-m`, the config or a local Ollama, the sessions in the session store. `--models` adds models a session may pick, `--trust` trusts the project, so its own definitions and allow rules apply and "always" answers are saved to `.cogitator/settings.local.json`. It starts without a model too, and `authenticate` then says how to set one up.
  - `cogitator app-server --acp-agent <spec...>` serves external ACP agents next to the agent.

  Runtime:

  - An approval that rejects with `remember` ("always reject") saves the suggested rule as a deny rule, for the session or to a settings file as "always allow" does, and the decision event says so with `remembered.behavior`. `addPermissionRule()` writes allow and deny rules, `skillLoadersOf()` is exported.

### Patch Changes

- Updated dependencies [[`ac89cec`](https://github.com/cogitator-ai/Cogitator-AI/commit/ac89cec9ea8d288afd58f7dbbe1531f8425d757a)]:
  - @cogitator-ai/app-server@0.3.0
  - @cogitator-ai/core@0.77.0
  - @cogitator-ai/types@0.88.0
  - @cogitator-ai/mcp@19.9.1
  - @cogitator-ai/server-shared@0.16.2
