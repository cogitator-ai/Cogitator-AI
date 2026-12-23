---
'@cogitator-ai/core': minor
'@cogitator-ai/types': minor
---

Keep Claude's thinking in step with the conversation. Claude 5.5 and later, Fable 5.1 and later reject a thinking block once anything before it has changed, so after tool outputs were cleared or a turn was compressed every request of the run was refused and sent again without thinking, and a run that streamed its tokens failed. The Anthropic and Bedrock backends now keep a hash of the conversation with each block (`ToolCallReplayState.prefix`) and send only the blocks that are still valid. A stream and a Bedrock request the API refuses for its thinking are now sent once more without it, as `chat()` of the Anthropic backend already was.
