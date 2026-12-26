# @cogitator-ai/models

## 18.8.2

### Patch Changes

- [#442](https://github.com/cogitator-ai/Cogitator-AI/pull/442) [`dbcd8ca`](https://github.com/cogitator-ai/Cogitator-AI/commit/dbcd8ca11be72e7214bc858182a3574922691511) - Three small fixes. A `.env` line with nothing but a comment after `=` is empty now: `OPENAI_API_KEY= # put your key here` used to give the comment as the key. `lazyConnect` works for a Redis cluster, which used to connect at once whatever the option said. A `mistral` or `mixtral` model that names no provider belongs to `mistral`, not `meta`.

## 18.8.1

### Patch Changes

- [#436](https://github.com/cogitator-ai/Cogitator-AI/pull/436) [`a98cb0a`](https://github.com/cogitator-ai/Cogitator-AI/commit/a98cb0afe8e17cfa1c54bb6eb8bfafa2489745ac) - Mark `gpt-4o`, `gpt-4o-mini`, `gpt-4.1` and `gpt-4.1-mini` as deprecated: OpenAI turns them off on 2027-01-14 and names `gpt-6-luna` as the replacement. `excludeDeprecated`, cost routing and the model lists leave them out from now on, lookups and prices work as before. A catalogue entry that is an alias of a deprecated built-in model is now deprecated as well.

## 18.8.0

### Minor Changes

- [#430](https://github.com/cogitator-ai/Cogitator-AI/pull/430) [`5eba3b4`](https://github.com/cogitator-ai/Cogitator-AI/commit/5eba3b406e05eea470e0d5445a44579ad8bed2a4) Thanks [@bhushan4work](https://github.com/bhushan4work)! - Expose `deprecationDate` (`YYYY-MM-DD`) on `ModelInfo` and `ModelInfoSchema`, populated from LiteLLM `deprecation_date` and OpenRouter `expiration_date` and preserved across catalogue merges.

## 18.7.0

### Minor Changes

- [#427](https://github.com/cogitator-ai/Cogitator-AI/pull/427) [`1719f1e`](https://github.com/cogitator-ai/Cogitator-AI/commit/1719f1ec188aec02b29c13f03dd443a056de7b20) - Choose models by family instead of by hand-written lists.

  - `modelTraits(id)` in `@cogitator-ai/models` tells from a model's name whether it is advanced, fast or strong at code. Cost routing and the swarm assessor both use it, so the next version of a known family is placed right without a release.
  - The swarm assessor takes the price, the window and the capabilities of its cloud models from the registry, and stops offering one the registry says is retired. It now offers GPT-6.3 Astra, GPT-6.2 Sol, Claude Opus 5.6, Sonnet 5.6 and Haiku 5.5, and Gemini 4 Carbon.
  - New built-in models: GPT-6.3 Astra, GPT-6.2 Astra and Sol, GPT-6.1 Terra, Claude Fable 5.2, Opus 5.6, Sonnet 5.6 and Haiku 5.5, Gemini 4 Carbon, Neon and Hydrogen, Gemini Helium. The bundled catalogues are of 2026-12-23.
  - `create-cogitator-app` starts OpenAI projects on `gpt-6.2-sol` and Anthropic ones on `claude-sonnet-5-6`, and `cogitator run` prefers the newer of the installed Ollama models.

## 18.6.0

### Minor Changes

- [#321](https://github.com/cogitator-ai/Cogitator-AI/pull/321) [`4483b63`](https://github.com/cogitator-ai/Cogitator-AI/commit/4483b63469c0c43b3a5f496186f56be0e512edfa) - `openrouter/*` models are priced from OpenRouter's public model list again. LiteLLM no longer lists OpenRouter, so `openrouter/deepseek/deepseek-v4-pro` fell through to DeepSeek's direct price.

  - The registry fetches `GET https://openrouter.ai/api/v1/models` (no key) next to the LiteLLM catalogue and caches both together. Its models get provider `openrouter`, `catalogId` `openrouter/<id>` and OpenRouter's prices, cache reads and writes included, over any LiteLLM listing. Routers without a fixed price (`openrouter/auto`) carry `priceUnknown`, expired models are deprecated, models that do not answer in text are left out.
  - A copy of the list ships with the package (`OPENROUTER_SNAPSHOT`), so `openrouter/*` models are priced offline and when only OpenRouter cannot be fetched. Then the copy takes the place of the live list (over LiteLLM, as offline), a warning is logged, and the catalogue stays fresh in the cache for 15 minutes instead of the whole `ttl`, so the next load asks OpenRouter again. `ModelCache.set()` takes an optional shorter `ttl` for that. `pnpm --filter @cogitator-ai/models snapshot` refreshes the copy together with the LiteLLM one.
  - OpenRouter's vendor names `z-ai` and `x-ai` are read as the providers `zai` and `xai`, so `z-ai/glm-5.3` finds Z.ai's own listing.
  - New exports: `fetchOpenRouterData`, `parseOpenRouterModels`, `transformOpenRouterData`, `OpenRouterModelEntrySchema`, `OPENROUTER_MODELS_URL`, `OPENROUTER_SNAPSHOT`.
  - The cache version is bumped, so caches written before are fetched again.

## 18.5.0

### Minor Changes

- [#202](https://github.com/cogitator-ai/Cogitator-AI/pull/202) [`06ea6ec`](https://github.com/cogitator-ai/Cogitator-AI/commit/06ea6ec3eb96b4530d5f90f255c2e3abe630dfbd) - Model prices of your own and an offline catalogue. `llm.pricing` sets prices in USD per million tokens by model, for a fine-tune, a model newer than the catalogue or a negotiated rate: `pricing: { 'openai/gpt-4o': { input: 2, output: 8 } }`. A key matches the model string a run uses or its tail after any `/`: `openai/gpt-4o` prices that model string and the ones ending in it, such as `openrouter/openai/gpt-4o`, and `gpt-4o` the model at every provider that serves it under that name. These prices win over the model registry for run costs, cost-routing budgets, `estimateCost()`, Tree of Thoughts and `decide()`, and `Cogitator.pricer` exposes them.

  A call whose provider reports no cost and whose model has no price used to count as $0 without a word. It still counts as $0, and the runtime now warns once per model, naming the `llm.pricing` key that fixes it. Ollama and vLLM run on your own hardware, so their calls are free unless `llm.pricing` prices them, even when a reseller lists a model of the same name, and stay quiet. A call is priced by the provider it routes to, under the name it is registered by (`llm.backends.vllm` prices as `vllm/...`), and a model string without a provider by the provider it runs on, `cog.pricedModel(model)` says which.

  An Ollama or vLLM backend you register under a name of your own (`llm.backends.gpu2`) is free the same way.

  A catalogue model listed without a price is no longer priced at $0: it keeps its context window and capabilities, carries `priceUnknown: true`, and the price lookups answer `null`, so its calls warn like any model without a price. A listing with a price wins over one without when a name matches several, automatic model selection skips cloud models without a price, and file caches written by earlier versions are fetched again (offline, an older cache gives way to the bundled copy).

  `@cogitator-ai/models` ships a trimmed copy of the LiteLLM catalogue with its MIT notice (`LITELLM_SNAPSHOT`), the priced text and embedding models at a pinned LiteLLM commit named in `source`. The registry prices models from it when it can neither fetch the catalogue nor read its cache, and for lookups made before `initializeModels()`, where it used to know only the built-in models. Refresh it with `pnpm --filter @cogitator-ai/models snapshot`. `ModelPricer` prices by overrides of your own over the registry and `costOf` prices usage at a given `ModelPricing`.

## 18.4.1

### Patch Changes

- [#199](https://github.com/cogitator-ai/Cogitator-AI/pull/199) [`fd99224`](https://github.com/cogitator-ai/Cogitator-AI/commit/fd992243b89f3941f76c2acb607b59468a35480a) - Packages declare `"sideEffects": false`, so bundlers can leave out the modules an app does not use. None of them runs code at import time that depends on being kept. The repository URL in each package.json uses the `git+https` form npm expects.

## 18.4.0

### Minor Changes

- [#155](https://github.com/cogitator-ai/Cogitator-AI/pull/155) [`6f09cc8`](https://github.com/cogitator-ai/Cogitator-AI/commit/6f09cc8b941ea02fd8dff1cc2f28c16b22783292) - Decision models and OpenRouter as a built-in provider.

  - `cog.decide()` asks a decision model typed questions about a state and returns typed answers with probabilities instead of text: `noul` for yes or no, `choice` for one of several options, `score` for a level on a scale. Answers are typed by the questions, the request is checked before the call and the answer after it, and the call goes through the LLM retry policy, is checked against cost-routing budgets before it is sent, goes through `security.pii` masking or blocking, is priced and is reported to run observers as a run with one `llm.decide` span.
  - `decisionTool()` turns fixed questions into a tool an agent passes the state to.
  - OpenRouter's Decisions API is built in, with TypeSafe's Jev (`openrouter/typesafe/jev-1.13`). Other providers plug in through `llm.decisionBackends` and the `DecisionBackend` interface.
  - OpenRouter is a built-in provider for chat too: `llm.providers.openrouter` with `apiKey` and an optional `baseUrl`, or `OPENROUTER_API_KEY` through `@cogitator-ai/config`.
  - A chat run on a decision model fails at once with `CONFIGURATION_ERROR` instead of a provider error.
  - `LLMRetryPolicy` and `retryLLMCall` give calls that are not chat the retry policy of LLM backends.
  - `@cogitator-ai/models` knows Jev with its price, marks models with `kind: 'chat' | 'decision'` and adds `isDecisionModel()`.
  - Studio shows `llm.decide` spans.

  **Breaking:** a model string starting with `openrouter/` now runs on the OpenRouter provider. Before, the prefix stayed part of the model name on `llm.defaultProvider`.

## 18.3.0

### Minor Changes

- [#136](https://github.com/cogitator-ai/Cogitator-AI/pull/136) [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281) - Prompt-cache writes with Anthropic's 1-hour TTL are priced at their own rate. With `llm.promptCache: { ttl: '1h' }` every write was counted at the 5-minute price, 37.5% under what Anthropic bills. `ChatUsage.cacheWrite1hTokens` reports the part of `cacheWriteTokens` written for an hour, `ModelPricing.inputCacheWrite1h` holds its price (read from LiteLLM and set on the built-in Claude models), and `calculateCost()` takes `cacheWrite1hTokens`.

### Patch Changes

- [#136](https://github.com/cogitator-ai/Cogitator-AI/pull/136) [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281) - CommonJS consumers can load the packages again. The exports maps only had an `import` condition, so `require('@cogitator-ai/core')` from NestJS, Jest in CommonJS mode or a script outside `"type": "module"` failed with `ERR_PACKAGE_PATH_NOT_EXPORTED`, although Node 22.12+ can `require()` these ES modules. Every entry now ends with a `default` condition pointing at the same file.

- [#136](https://github.com/cogitator-ai/Cogitator-AI/pull/136) [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281) - `initializeModels()` loads the full model catalogue even after a price lookup ran first. A lookup before it loaded the built-in models and marked the registry initialized, so a later `initializeModels()` did nothing, models outside the built-in list (DeepSeek, Groq, Mistral, Together, Bedrock and more) stayed unpriced, their runs reported `usage.cost: 0` and a cost-routing budget never counted them. Overlapping `initialize()` calls now share one load, and with a `budget` configured the runtime warns once per model whose calls it cannot price.

## 18.2.1

### Patch Changes

- [#117](https://github.com/cogitator-ai/Cogitator-AI/pull/117) [`0caa714`](https://github.com/cogitator-ai/Cogitator-AI/commit/0caa714e0d52b0effb983f63c5edca499a22235b) - npm keywords for every package, so a search for what a package does finds it, and packages are now published with provenance: npm shows that each version was built and signed by the repository's release workflow, from which commit.

## 18.2.0

### Minor Changes

- [`5caa2aa`](https://github.com/cogitator-ai/Cogitator-AI/commit/5caa2aa17e737fb7c5fcd56f3acab57744af7217) - Provider-qualified model ids now get that provider's price. The registry used to key every LiteLLM model by the last segment of its id, keep whichever provider the catalogue listed first and ignore any `provider/` prefix on lookups, so `getModel('openrouter/deepseek/deepseek-v4-pro')` returned Azure's entry at 1.74/3.48 USD per million tokens instead of OpenRouter's 0.2088/0.4176, and `calculateCost` priced runs the same wrong way. The registry now keeps one entry per provider: `id` is the model's name at that provider (`deepseek/deepseek-v4-pro` on OpenRouter), and the new `catalogId` field holds the LiteLLM key (`openrouter/deepseek/deepseek-v4-pro`).

  Lookups find the named provider's entry for both Cogitator model strings (`openai/gpt-6.1-sol`, `google/gemini-3.8-flash`) and LiteLLM keys (`azure_ai/...`, `gemini/...`). When that provider does not list the model, the prefix is dropped and the rest is looked up. A bare name picks a listing by fixed rules instead of catalogue order, the vendor's own listing first, so `deepseek-v4-pro` is DeepSeek's price. Built-in models and the pricing helpers follow the same rules. Prices keep their exact value instead of being rounded to a thousandth of a dollar per million tokens, and OpenRouter is listed among `BUILTIN_PROVIDERS`. The cache format version changed, so existing model caches are refetched once.

## 18.1.0

### Minor Changes

- 7bee3ef: Reasoning models and prompt caching work the same way on every provider.

  - **Reasoning.** `reasoning: { effort, budgetTokens?, summary? }` on an agent, a run or a `ChatRequest` (`effort` from `none` to `max`). Anthropic and Bedrock get adaptive thinking with the closest effort the Claude model accepts (`disabled` / `between_tools` / lowest effort for `none`, a thinking budget on Claude 3.7 – 4.5); OpenAI gets `reasoning.effort` and summaries; OpenAI-compatible servers `reasoning_effort`; Gemini `thinkingLevel` (3+) or `thinkingBudget` (2.5) with `includeThoughts`; Ollama `think`. The summary comes back as `ChatResponse.reasoning` / `delta.reasoning`, `RunResult.reasoning` and `onReasoning`; server adapters, Next.js handlers and hooks, and the AI SDK adapter stream it as `reasoning-start` / `reasoning-delta` / `reasoning-end` parts.
  - **Thinking across tool calls.** Claude thinking blocks (Anthropic and Bedrock) are kept with the tool calls they preceded and sent back during the tool loop — only after the latest user message, since they are bound to the conversation that produced them — and a request whose replayed blocks the API refuses is retried once without them.
  - **Prompt caching.** Agent runs cache by default (`llm.promptCache`, `false` turns it off): Anthropic requests carry `cache_control`, Bedrock requests cache points; every backend reports `usage.cachedInputTokens` / `cacheWriteTokens` / `reasoningTokens`. `@cogitator-ai/models` prices cache reads and writes (`inputCached`, new `inputCacheWrite`, `calculateCost()`), so run costs account for them.

  **Fixes:** Anthropic and Bedrock `inputTokens` now include cache reads and writes (they counted only uncached input); Gemini `outputTokens` now include thinking tokens (`thoughtsTokenCount`), which were billed but not counted.

### Patch Changes

- a7cb81b: Cogitator runs on Cloudflare Workers and on Deno without extra permissions. Agents no longer draw a random id in their constructor — it is generated on first read — so they can be created at module scope, where Workers forbid random values. The runtime, logger and built-in tools read environment variables through a guard, and only when a feature needs them: a run no longer asks for `OPENAI_API_KEY` unless it has audio, and runtimes without `process` or with env access denied get `undefined` instead of an error. The model price cache in `@cogitator-ai/models` loads the file system lazily and stays in memory where there is none, so importing it no longer reads the home directory. `validateSkill` checks dependencies through `process.getBuiltinModule` and warns where packages cannot be resolved.

## 18.0.0

### Major Changes

- Registry adds GPT-6, gpt-5.6, Claude 5.5 / Fable 5.1 and Gemini 3.8 / 3.5 Flash-Lite and marks retired models deprecated.
- **Breaking:** requires Node.js 22.12 or newer (Node 20 reached end of life).

## 17.1.9

### Patch Changes

- Fix model registry metadata merging and refresh builtin fallback models.
  - Validate file cache entries before loading them.
  - Preserve builtin deprecation and capability metadata when LiteLLM refreshes.
  - Add current OpenAI, Anthropic, and Google fallback model metadata.

## 17.1.8

### Patch Changes

- Publish audit hardening fixes for provider configuration, model registry data, core runtime behavior, shared runtime types, and channel delivery reliability.

## 17.1.6

### Patch Changes

- fix(models): audit — 7 bugs fixed, +21 tests, v17.1.6
  - Fix autoRefresh timer not starting when data loaded from cache
  - Remove redundant sample_spec check in fetcher
  - Export LiteLLM types and Zod schemas for public API completeness
  - Remove phantom @cogitator-ai/types peer dependency
  - Move @types/node to devDependencies
  - Add 21 new unit tests (51 → 72 total)
  - Update README with current model listings

## 17.1.5

### Patch Changes

- Updated dependencies
  - @cogitator-ai/types@0.21.1

## 17.1.4

### Patch Changes

- Updated dependencies
- Updated dependencies
  - @cogitator-ai/types@0.20.0

## 17.1.2

### Patch Changes

- fix: update repository URLs for GitHub Packages linking
- Updated dependencies
  - @cogitator-ai/types@0.19.2

## 17.1.1

### Patch Changes

- Configure GitHub Packages publishing
  - Add GitHub Packages registry configuration to all packages
  - Add integration tests for LLM backends (OpenAI, Anthropic, Google, Ollama)
  - Add comprehensive context-manager tests

- Updated dependencies
  - @cogitator-ai/types@0.19.1

## 17.1.0

### Minor Changes

- Update model registry to January 2026 models
  - Add Claude Opus 4.5, Sonnet 4.5, Haiku 4.5
  - Add GPT-4.1, GPT-4.1 Mini/Nano, o3, o4-mini
  - Add Gemini 3 Pro/Flash Preview, Gemini 2.5 Pro/Flash/Flash-Lite
  - Mark deprecated models (Claude 3.x, GPT-4 Turbo, Gemini 1.5/2.0)
  - Fix model selector and cost estimator for new models
  - Export all 26 built-in tools from @cogitator-ai/core

## 17.0.0

### Patch Changes

- Updated dependencies
  - @cogitator-ai/types@0.19.0

## 16.0.0

### Patch Changes

- Updated dependencies
  - @cogitator-ai/types@0.18.0

## 15.0.0

### Patch Changes

- Updated dependencies
  - @cogitator-ai/types@0.17.0

## 14.0.0

### Patch Changes

- Updated dependencies [6b09d54]
  - @cogitator-ai/types@0.16.0

## 13.0.0

### Patch Changes

- Updated dependencies
  - @cogitator-ai/types@0.15.0

## 12.0.0

### Patch Changes

- Updated dependencies
  - @cogitator-ai/types@0.14.0

## 11.0.0

### Patch Changes

- Updated dependencies
  - @cogitator-ai/types@0.13.0

## 10.0.0

### Patch Changes

- Updated dependencies
  - @cogitator-ai/types@0.12.0

## 9.0.0

### Patch Changes

- Updated dependencies
  - @cogitator-ai/types@0.11.0

## 8.0.1

### Patch Changes

- Updated dependencies
  - @cogitator-ai/types@0.10.1

## 8.0.0

### Patch Changes

- Updated dependencies [58a7271]
  - @cogitator-ai/types@0.10.0

## 7.0.0

### Patch Changes

- Updated dependencies
  - @cogitator-ai/types@0.9.0

## 6.0.1

### Patch Changes

- Updated dependencies [faed1e7]
  - @cogitator-ai/types@0.8.1

## 6.0.0

### Patch Changes

- Updated dependencies [70679b8]
- Updated dependencies [2f599f0]
- Updated dependencies [10956ae]
- Updated dependencies [218d91f]
  - @cogitator-ai/types@0.8.0

## 5.0.0

### Patch Changes

- Updated dependencies [a7c2b43]
  - @cogitator-ai/types@0.7.0

## 4.0.0

### Patch Changes

- Updated dependencies [f874e69]
  - @cogitator-ai/types@0.6.0

## 3.0.0

### Patch Changes

- Updated dependencies
- Updated dependencies [05de0f1]
- Updated dependencies [fb21b64]
- Updated dependencies [05de0f1]
  - @cogitator-ai/types@0.5.0

## 2.0.0

### Patch Changes

- Updated dependencies
  - @cogitator-ai/types@0.4.0

## 1.1.0

### Minor Changes

- Add cache tests (memory/file storage, TTL, stale fallback, version mismatch)
- Add fetcher tests (fetch, transform, provider mapping, pricing calculation)
- Fix silent error handling: background refresh and auto-refresh now log warnings
- Add `shutdownModels()` export to properly cleanup singleton registry
- Fix deprecated field: now consistently returns `boolean` instead of `boolean | undefined`

### Breaking Changes

- Remove imprecise model lookup (substring matching). Now requires exact model ID or alias.

## 1.0.0

### Patch Changes

- Updated dependencies
  - @cogitator-ai/types@0.2.0
