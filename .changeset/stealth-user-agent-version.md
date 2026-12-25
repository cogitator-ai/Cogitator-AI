---
'@cogitator-ai/browser': patch
---

The stealth user agent names the version of the browser that really runs. It used to come from a fixed list (Chrome 134-138), while the client hints of the same request told the real version. A session with `persistentContext` first starts a short-lived browser to ask for the version. `getRandomUserAgent` and `getStealthLaunchOptions` take that version as an optional last argument, and `getAllUserAgents` lists one version per browser.
