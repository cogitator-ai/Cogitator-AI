---
'@cogitator-ai/channels': patch
---

Fixes in delivery and access:

- A malformed request line (`POST //%`) to the Telegram or Threads webhook server no longer takes the process down, it gets a 400.
- A message whose streamed run wrote nothing before `gateway.stop()` aborted it goes back through `channel.redeliver`, as it did without streaming.
- Telegram: a streamed answer over 4096 characters that cannot be shown as a rich message goes on in more messages instead of losing its end, a file that cannot be downloaded no longer takes its caption with it, and long polling starts again after a conflict with another instance instead of ending silently. Deleting an answer of several messages can be tried again after a failure without leaving some of them behind.
- Streaming sends a full message that failed again before the text after it, and `finish()` throws when it never arrives. An update that waited behind another message no longer writes an older text over a full one. It also checks for new text once per `flushInterval` instead of in a tight loop.
- WhatsApp tries again when a reconnect fails, and opens no connection after `stop()`.
- WebChat with `routes` rejects `start()` on a port that is taken instead of throwing an uncaught error.
- `dmPolicy` no longer copies the `allowlist` of the config into its store, so a user removed from the config loses access. Users an earlier version copied stay in `storePath` until you remove them there.
- Discord: a line that does not fit moves to the next message whole, code no longer sticks to the reopened fence, and a long text is never cut in the middle of an emoji.
