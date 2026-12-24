---
'@cogitator-ai/koa': patch
'create-cogitator-app': patch
---

Work on `@koa/router` 16. The peer range already allowed it, and the tests of the adapter now run on 15 and 16. New projects of `create-cogitator-app` start on 16. The docs ask for 15.7.2 or later, the first version without the known ways around the middleware of `router.use()`.
