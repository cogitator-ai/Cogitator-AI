---
'@cogitator-ai/browser': patch
---

Stealth sessions no longer name `HeadlessChrome` in client hints. The `Sec-CH-UA` headers and `navigator.userAgentData` of Chromium now say the same as the user agent, Chrome or Edge, in tabs, popups from their first request, cross-site frames and workers. `applyClientHints` does this for a Playwright context of your own.
