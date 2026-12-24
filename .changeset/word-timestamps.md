---
'@cogitator-ai/core': minor
'@cogitator-ai/voice': patch
---

Keep word timestamps after OpenAI turns `whisper-1` off on 2027-02-26, when none of its models returns them. `createTranscribeAudioTool` takes a `baseUrl`, a server that runs Whisper behind the same API, such as Groq, and any model name as `defaultModel`. `timestamps` with an OpenAI model that has none now fails with an explanation, where the words were silently missing before.
