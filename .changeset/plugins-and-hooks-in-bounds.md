---
'@cogitator-ai/core': patch
'@cogitator-ai/cli': patch
---

Fix what tests of plugins and hooks found.

Security:

- A plugin's shell-form hook reads its folders from the environment. The path used to be put into the command, so a project folder named `$(...)` ran as code
- Secrets of a plugin no longer show in the reason of a hook, the run log and `onHookRun` when they are in its arguments
- An update that leaves out a `deny` rule keeps the rule until a person agrees to drop it. The question to `confirm` names such rules in `dropped`, and the CLI prints them
- Default components of a plugin (`skills/`, `commands/`, `agents/`, `hooks/hooks.json`, `.mcp.json`) that are links out of its folder are skipped, as listed ones are, and an npm tarball whose `package` is such a link is refused
- `localhost.` and `metadata.google.internal.` with a trailing dot are refused like the names without it, and a tarball over http is taken only from the registry npm is set to, not from a host whose name starts the same
- A plugin in its own process may not signal the host
- A settings file with permission rules, hooks or plugins that is there and cannot be read gives a warning. A managed file with deny rules used to be skipped in silence

Hooks:

- A run stopped while a hook's program could not start no longer signals the process group of the host itself
- JSON cut at `maxOutputBytes` is a failure of the hook instead of plain text, so a cut `deny` with `onFailure: 'block'` blocks
- A timeout that is not a whole number of milliseconds, or longer than a timer takes, works
- A header value an HTTP request cannot have is reported by the header's name, without the value
- PowerShell hooks get the plugin's folders

Plugins:

- Writing `installed_plugins.json` or `known_marketplaces.json` keeps records this version cannot read, and a broken file is an error that names it. Both used to lose every other plugin
- Settings files keep their mode and links, are written one change after another together with the permission rules saved there, and are not created just to remove something
- An install whose settings cannot be written is undone, and a failed uninstall leaves the plugin working
- A dependency in a folder of a repository given as `owner/repo` is found by its version tags
- A relative path of a marketplace in `extraKnownMarketplaces` no longer depends on the working directory
- `context.exec` and `context.files` work in the disposers of a plugin, and end after them
- `context.logger` in an isolated plugin passes the fields beside the message on
- The npm registry is read from a workspace folder too
- A marketplace entry with a field of the wrong type says which field it is
