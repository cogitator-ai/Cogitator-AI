---
'@cogitator-ai/browser': patch
---

`browser_wait_for_response` no longer hangs on a response that never ends, such as an event stream. Its timeout covers the body too, and such a response comes back without it, with `bodyIncomplete: true`. Cancelling the run stops the wait for the body.
