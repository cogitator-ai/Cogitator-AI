---
'@cogitator-ai/core': patch
---

Permission rules read a command through `env` only when it is the system's one: `env`, `/usr/bin/env` or `/bin/env`. `Bash(git status)` used to allow `./env git status` as well, which runs whatever program named `env` lies in the working directory. Deny rules still see the command behind any `env`.
