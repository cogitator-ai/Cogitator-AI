---
'@cogitator-ai/types': minor
'@cogitator-ai/core': minor
'@cogitator-ai/voice': minor
---

OpenAI speech runs over the Realtime API with `gpt-realtime-2.1-mini` by default, in `OpenAITTS` and in the `generateSpeech` tool. OpenAI turns off `gpt-4o-mini-tts`, `tts-1` and `tts-1-hd` on 2027-01-06, and no other model speaks over its Speech API.

What changes for you with the default model:

- the audio is `wav` when you set no format, not `mp3`, and `mp3`, `opus`, `aac` and `flac` throw: the Realtime API has no compressed output
- the voices `fable`, `nova` and `onyx` are gone, and the speed goes up to 1.5
- the model is told to read the text word for word, but it is a conversational model: where every word has to be exact, use `ElevenLabsTTS`

Name a Speech API model to stay on the old endpoint until that date. With a `baseURL`, `OpenAITTS` keeps using `/audio/speech`, as OpenAI-compatible servers do. `OpenAITTS` also returns `mulaw` now, so a phone call no longer transcodes its audio.

A `TTSProvider` can list its `formats`, and `speak_text` offers the agent only those. `wavToPcm` reads a WAV stream whose header leaves the length open.
