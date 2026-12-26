---
'@cogitator-ai/server-shared': patch
'@cogitator-ai/express': patch
'@cogitator-ai/fastify': patch
'@cogitator-ai/koa': patch
'@cogitator-ai/tetsu': patch
---

Servers that recover, shut down and hold their limits:

- `GET /ready` recovers once the memory is back. A health check that never answered was reused by every later probe, so the server stayed at `503` until a restart
- Tetsu checks the memory on `GET /ready` and answers `503` when it is down, as the other adapters do. It always answered `200`
- Fastify closes a WebSocket that sends a message over 1 MiB, with code `1009`. It took messages of up to 100 MiB. `websocket.maxPayloadSize` sets another limit
- Fastify shuts down at once under a client that reads a stream on a connection it keeps, where `close()` could wait over a minute
- Express reads JSON bodies up to 1 MiB, the default of the other adapters, where it refused them over 100 kB. `bodyLimit` sets another limit. Bodies sent as `application/<anything>+json` are read too
- `close()` of the WebSocket server of Express and Koa sends the clients away with code `1001` and cuts off one that has not left after a second. It waited for every client to leave on its own
- A JSON-RPC request with an `id` that is not a string, a number or null is answered with `invalidRequest`. It was taken for a notification and its sender waited forever
- Express lets pages on other origins read `Retry-After` by default
