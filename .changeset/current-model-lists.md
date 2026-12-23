---
'@cogitator-ai/models': minor
'@cogitator-ai/core': minor
'@cogitator-ai/swarms': minor
'create-cogitator-app': minor
'@cogitator-ai/cli': patch
---

Choose models by family instead of by hand-written lists.

- `modelTraits(id)` in `@cogitator-ai/models` tells from a model's name whether it is advanced, fast or strong at code. Cost routing and the swarm assessor both use it, so the next version of a known family is placed right without a release.
- The swarm assessor takes the price, the window and the capabilities of its cloud models from the registry, and stops offering one the registry says is retired. It now offers GPT-6.3 Astra, GPT-6.2 Sol, Claude Opus 5.6, Sonnet 5.6 and Haiku 5.5, and Gemini 4 Carbon.
- New built-in models: GPT-6.3 Astra, GPT-6.2 Astra and Sol, GPT-6.1 Terra, Claude Fable 5.2, Opus 5.6, Sonnet 5.6 and Haiku 5.5, Gemini 4 Carbon, Neon and Hydrogen, Gemini Helium. The bundled catalogues are of 2026-12-23.
- `create-cogitator-app` starts OpenAI projects on `gpt-6.2-sol` and Anthropic ones on `claude-sonnet-5-6`, and `cogitator run` prefers the newer of the installed Ollama models.
