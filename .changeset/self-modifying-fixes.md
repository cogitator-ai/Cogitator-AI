---
'@cogitator-ai/self-modifying': patch
---

Security: a generated tool could leave the sandbox. `import/**/('x')` passed the check of the code, and the error it fails with belongs to the host and led to its `process`. Any `import` is refused now, and the worker holds no host constructor that could build code.

More fixes:

- A required review that fails, cannot be read, or says `"Reject"` or `"false"` no longer lets the tool pass
- `maxMemory` counts typed arrays, and holds when the process runs with `--max-old-space-size`, for example through `NODE_OPTIONS`. V8 puts that flag above the limit of a worker, so a tool could take gigabytes
- Limits of `0` in resource constraints are limits, and `maxToolsActive` is checked against the generated tools in use
- Safety rules for `config_change` see the values that change, such as `temperature <= 1`
- A rollback restores the reflection depth and the tool strategy, takes back the tools made since the checkpoint also after the run, and picks the newest of checkpoints made in one millisecond
- Checkpoints keep the whole agent config and tools that are instances of a class
- A mode switch that did not help gives the agent its own temperature back
- `generateTool()` asked twice for the same tool does not activate it twice
- JSON after a bracket in the prose of an answer is found, and a brace inside a string no longer cuts a generated function short
