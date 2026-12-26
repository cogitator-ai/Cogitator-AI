---
'@cogitator-ai/core': patch
'@cogitator-ai/sandbox': patch
---

Security: a quoted space passed for a space between words when a command was compared with a pattern. The allow rule `Bash(docker *)` let `"docker x/evil"` run without asking, and `excludedCommands: ["docker *"]` ran it outside the OS sandbox, though it is a program in a folder named `docker x` that an earlier command could have left in the workspace. An allow rule that names a word with a space has to quote it now, as the shell does: `Bash(cat "my notes.txt")`. `deny` and `ask` rules match as before.

More fixes in the sandbox:

- The network proxy refuses a host that resolves to a local address in the NAT64 form for local use (`64:ff9b:1::/48`), or to a Teredo tunnel
- `git -C /tmp clone ...` stays in the sandbox like `git clone ... /tmp/x`
- A domain entry `*.` is an error and not every host
- A Docker `pidsLimit` of 0 or -1, which means no limit to Docker, is refused, and `DockerWorkspace` checks its limits too
