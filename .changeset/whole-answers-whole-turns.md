---
'@cogitator-ai/core': patch
'@cogitator-ai/types': patch
---

Fix what tests of runs and LLM backends found.

Models and providers:

- An answer stream that ends before the provider said it was complete fails with `LLM_UNAVAILABLE` instead of passing for a whole answer without its tool calls (OpenAI-compatible servers, Anthropic, Gemini, Ollama, Bedrock). An answer of Gemini or Ollama cut off on the way is retried and falls back too, it threw a bare `SyntaxError`
- DeepSeek gets the reasoning it wrote before tool calls back, as its API requires, so an agent with tools no longer fails with 400 on its second model call. `replayReasoning` of an OpenAI-compatible `profile` turns this on for other servers
- Azure calls the deployment the agent's model names when a default `deployment` is configured, which used to win over every agent's model
- Bedrock requests mark the prompt cache only for Claude and Amazon Nova, other models refuse a cache point, and `toolChoice: 'none'` is respected there
- Requests to OpenAI-compatible servers leave out `tools` and `tool_choice` when there are no tools
- An empty answer in a thread no longer breaks it on Claude, Bedrock and Gemini, which refuse an empty turn
- A Bedrock client that cannot be set up says why, not that the AWS SDK is missing

Runs:

- `cog.forget()` and `cog.redactEntries()` fail and remove nothing when the store cannot be read while they look for the agents that remember, instead of reporting success with data left behind
- The breaker of `fallbackModels` works with default settings: a model that keeps failing is skipped, and one skipped is tried again after 30 seconds. It was never skipped, or skipped until the process ended
- A tool result with a `BigInt` or a cycle reaches the model instead of ending the run, and a tool that throws an error without a message no longer looks successful
- A run without a context builder starts from a whole turn of its thread, not from the middle of one
- Context compression keeps the question of the turn and all its tool calls with their results, and cuts what it keeps when that alone is longer than the window
- A run stopped before its first model call has an empty `output`, not the answer of the run before

Utilities: `withRetry`, `CircuitBreaker` and `CircuitBreakerRegistry` take a setting given as `undefined` for one left out, `withFallback` moves on at once from an operation whose breaker is open and takes a `primaryName`, and `createLLMFallbackExecutor` names each breaker after its model (`openai:gpt-6.2-sol`), the first one was always `primary`.
