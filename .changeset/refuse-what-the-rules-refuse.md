---
'@cogitator-ai/core': patch
---

Fix what tests of permissions, guards and workspaces found. Several calls a rule or a mode should have stopped went through.

Paths:

- `restrictFileTools`, path rules and `acceptEdits` follow symlinks as the system does: a link to a file that does not exist yet and `link/../key` no longer lead out of the allowed folder unnoticed
- `acceptEdits` asks before a `cp` that writes through a symlink in its target folder, or merges a folder into one that is there
- "Always allow" of a file for the session is kept by its absolute path, it used to cover a file of the same name when the thread went on in another project

Command lines:

- `$'...'` strings, nested braces, `A+=1` and `env a.b=1` in front of a command are read as the shell reads them, and on macOS and Windows a program is known in any case (`BASH -c`, `SUDO`)
- `Edit` deny rules cover what `sed -i`, `perl -i`, `ruby -i`, `dd of=`, `sort -o`, `curl -o`, `wget -O`, `patch`, `git restore` and `git checkout --` write
- `python3 -` and other interpreters reading a program from stdin are not understood, so no rule allows them, and `git log -pn 1` and `git stash list -p` count as patches in `plan` mode
- Removals of `.git` by a pattern (`.[!.]*`, `.[[:alpha:]]it`) and `rsync --del` ask like the plain ones

Rules and settings:

- `WebFetch(domain:...)` matches hosts with a trailing dot and international names, and `domain:*` every host
- A tool whose `access` function throws no longer slips past the deny rules about it
- `mcp__fs__read(path:./secret*)` works for `path`, `url` and `command` arguments of MCP tools
- A settings file whose `allow` is not a list keeps its `deny` rules, they were dropped with it. Saving a rule keeps the mode of the file and a symlink to it
- An allow rule of several commands in one (`git log "--oneline" | head *`) no longer allows a part of it
- The OS sandbox reads relative paths of user and managed rules from the project root, as the permission rules do, so `Read(.env)` in `~/.claude/settings.json` hides the project's `.env`

Security:

- PII masking hides the whole of a value that ends with another one (`bob.ann@corp.io` next to `ann@corp.io`) and never masks its own placeholders
- `isPrivateAddress` recognizes an IPv4 address inside an IPv6 one written in full (`64:ff9b:0:0:0:0:7f00:1`)
- Prompt injection detection lets plain Russian, Ukrainian, Persian, Hebrew and emoji through, finds lookalike letters only inside Latin words, checks only the kinds switched on, and with `failMode: 'open'` a failed LLM analysis lets the input pass

Tools: `exec` says when it cut the output of a failed command, and that a command was stopped for printing over 10 MB, not for its time. `file_list` lists a folder with a broken symlink, `file_delete` deletes an empty folder and a broken symlink.
