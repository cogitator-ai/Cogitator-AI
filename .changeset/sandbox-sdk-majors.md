---
'@cogitator-ai/sandbox': minor
---

Support `@daytona/sdk` 2.x and `@vercel/sandbox` 5.x next to the versions that worked before. `DaytonaWorkspace` uses the `v0` client of 2.x, the same platform and sandboxes as 0.x. 2.x connects only to Daytona's cloud, so with a server of your own in `apiUrl` or `DAYTONA_API_URL` the workspace asks for `@daytona/sdk@0` instead of sending the key to the cloud. `@vercel/sandbox` 5 ignores `runtime`, so `VercelSandboxWorkspace` starts the image Vercel names as its replacement and refuses a runtime that has none.
