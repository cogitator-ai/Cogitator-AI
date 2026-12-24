---
'@cogitator-ai/hono': patch
'@cogitator-ai/a2a': patch
'create-cogitator-app': patch
---

Work on Hono 5. The Hono adapters already allowed it, and their tests now run on it. The tests of `@cogitator-ai/hono` run on Hono 4 as well. New projects of `create-cogitator-app` start on Hono 5. The docs name `@hono/bun`, `@hono/deno` and `@hono/cloudflare-workers` for `upgradeWebSocket`, as Hono 5 no longer has it in `hono/bun` and the like.
