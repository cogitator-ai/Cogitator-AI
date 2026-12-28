---
'@cogitator-ai/core': patch
'@cogitator-ai/types': patch
---

In `acceptEdits` mode an edit of `.git`, `.claude`, `.cogitator`, `.vscode`, `.idea`, `.mcp.json`, a git config or a shell's startup file asks first, by name or through a symlink, from a file tool or a command. Such a file decides what may run later: an agent could write itself an allow rule or a git hook without anyone asked. An `Edit` allow rule that names the file still lets it through.
