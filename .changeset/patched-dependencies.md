---
'create-cogitator-app': patch
'@cogitator-ai/evals': patch
'@cogitator-ai/express': patch
'@cogitator-ai/koa': patch
'@cogitator-ai/rag': patch
'@cogitator-ai/voice': patch
---

Raise dependencies to versions without known vulnerabilities: `tar` 8 for unpacking templates in `create-cogitator-app`, `ws` 8.23 in express, koa and voice, and `papaparse` 5.7.1 for CSV files in evals and rag.
