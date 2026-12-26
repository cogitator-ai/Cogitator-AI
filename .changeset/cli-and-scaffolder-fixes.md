---
'@cogitator-ai/cli': patch
'create-cogitator-app': patch
---

Fixes in the CLI and the scaffolder:

- A second `cogitator add` keeps your edits in `package.json`, `cogitator.yml`, `.gitignore` and `AGENTS.md`. The first one recorded the merged files as generated, so the next one replaced them
- `cogitator wizard --edit` refuses a config that is not valid instead of writing it again without its `security` settings, which could open a bot to everyone
- `cogitator plugin install --yes` and `update --yes` print the permissions they grant, with `--json` to stderr
- One Ctrl-C or a stop by systemd lets `cogitator up` finish the answers in progress. The assistant got the signal twice, from the system and from its supervisor, and quit at once
- `cogitator daemon stop` kills the assistant too when it does not stop in time, not only its supervisor
- `cogitator daemon restart` runs the entry the daemon was started with by `--config`
- `cogitator daemon install` writes a systemd unit that works in a folder with a space in its path
- The `check_project` tool of `cogitator mcp` reads the `.env` of the project, as `cogitator doctor` does
- Secrets with `"`, `\` or a tab reach the generated `.env` unchanged for Node, dotenv and Docker Compose
- The generated `fetch_url` refuses the reserved address ranges the runtime refuses, and the calculator no longer knows names such as `constructor`
