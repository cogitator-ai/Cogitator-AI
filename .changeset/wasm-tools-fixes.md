---
'@cogitator-ai/wasm-tools': patch
---

`WasmToolManager.watch('./plugins/*.wasm')`, the way the docs show it, loaded nothing: the file watcher underneath no longer reads globs. It works again, with `*`, `**`, `?`, `[ab]` and `{a,b}`. Deleting a file no longer unloads the tool of another file with the same name.

The regex tool now finds every pattern with a repeated group that can match one text in several ways, such as `(a|aa)+$` or `(a{1,3})+`, and `[^]` in front of a pattern no longer switches the check off. A harmless `([\d*])+` is accepted.

- The timeout and the signal of a tool cover the start of its module too, so a remote module that never arrives no longer hangs the call
- compression: a header whose file name never ends looped forever, and files of several gzip members were refused
- xml: spaces between text and elements are kept (`Hello <b>big</b> world`)
- markdown: escapes and code spans in link targets, titles and image texts came out as placeholders
- csv: a row of one empty field is written as `""` and read back, and `$` works as the quote character
- semver: hyphen ranges with a wildcard side (`1.0.0 - *`)
- json: `$..[0]` looks at the root array too
- validation: a URL whose host is a number out of range (`http://999.1.1.1`) is invalid
- datetime: `24:00` on 31 December is the next year
- color: a hex alpha converts back to itself
- calc accepts spaces around the expression, slug takes `$$` as a separator
