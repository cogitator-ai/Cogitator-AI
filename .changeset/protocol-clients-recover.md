---
'@cogitator-ai/mcp': patch
'@cogitator-ai/acp': patch
'@cogitator-ai/app-server': patch
'@cogitator-ai/deploy': patch
'create-cogitator-app': patch
---

Protocol clients and servers that hold their checks and recover:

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
