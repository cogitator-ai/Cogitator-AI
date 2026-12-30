---
'@cogitator-ai/channels': patch
---

Long streamed answers no longer stop in the middle on Slack. Slack refuses to edit a message past 4,000 characters, and the channel allowed ten times that, so everything after the first part of a long answer was lost. The answer now goes on in further messages, split by the length Slack counts, with `&`, `<` and `>` escaped. `StreamBuffer` measures the formatted text on every channel.
