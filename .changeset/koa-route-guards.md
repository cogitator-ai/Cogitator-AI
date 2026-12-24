---
'@cogitator-ai/koa': patch
---

Check `auth` and `anonymous` on every route, not only in the middleware of the router. `@koa/router` before 15.7.2 can match a route and skip the middleware of `router.use()`, for example for `/API/inbox` when the adapter is mounted at `/api` ([GHSA-78g3-5m3v-3pq3](https://github.com/koajs/router/security/advisories/GHSA-78g3-5m3v-3pq3), [GHSA-cqcx-fqf2-6364](https://github.com/koajs/router/security/advisories/GHSA-cqcx-fqf2-6364)). Such a request then reached `GET /inbox` and `PATCH /inbox/:id` without `auth`, which mattered with `triggers` and `anonymous: 'allow'`, and the other routes answered it with 500. Update `@koa/router` too: routes and middleware of your own have the same problem on those versions.
