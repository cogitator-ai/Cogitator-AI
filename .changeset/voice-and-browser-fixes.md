---
'@cogitator-ai/voice': patch
'@cogitator-ai/browser': patch
---

Fixes found while reworking the tests of both packages.

`@cogitator-ai/voice`:

- A phone call whose playback mark got lost stayed `speaking` and never emitted `turn_end` when the runner does not stream
- `endAudio()` in the middle of speech left the VAD in it, so the next utterance was lost
- An OpenAI realtime response that failed, such as over a quota, only ended the turn. It emits `error` with the reason first
- The answer to a tool call no longer asks OpenAI for a response while another one is active, and a text sent during a response with a tool call no longer asks for one before the output of the tool
- `SileroVAD.reset()` holds while the model evaluates a frame, and drops the audio pushed before it
- Raw PCM16 that starts with a sample such as -1 is not taken for MP3 any more
- `wavToPcm` reads files with a chunk before `fmt` or a chunk of odd length
- `validateTwilioWebhook` refuses a body with a parameter named `constructor`, `toString` or `__proto__` instead of throwing, and accepts a signed one
- A speech to text provider that throws in `createStream` is reported as `error` instead of making `pushAudio` throw
- A `null` message from Gemini is ignored instead of throwing

`@cogitator-ai/browser`:

- `saveCookies` writes a file only its owner can read
- `browser_capture_har` does not follow symbolic links out of the working directory, and a refused path keeps the capture
- `browser_fill_form` matches whole words of a label, so `Name` does not fill `Username`, and finds labels tied to a field with `for`
- `browser_find_by_description` finds names in any script inside a longer description
- `newTab` keeps to `pool.maxPages` when called several times at once, and goes back to the tab that was active when the new one does not open
