---
'@cogitator-ai/core': patch
---

Support the thinking and stop rules of Claude 5.6 and Gemini 4

- `reasoning: { effort: 'none' }` no longer fails on Claude Sonnet 5.6, which always thinks: it runs at the lowest effort, as Opus 5.5 and later do
- Claude's `schema_enforcement_failed` stop reason ends the turn with an error instead of passing broken output off as an answer
- Gemini gets a thinking level its model takes: `none` and `minimal` are `low` on Gemini 3.8 Flash, Gemini 4 and the Pro models, which reject `minimal`, and `xhigh` and `max` reach Gemini 4 Hydrogen, Neon and Helium as `xhigh`
- `reasoning.budgetTokens` is no longer sent to Gemini 3 and later, where it is deprecated or rejected: use `effort` there
- `reasoning` works on `gemini-helium`, where it was ignored
- The `gemini-2-flash` alias points at `gemini-3.5-flash-lite`, the replacement of the retired Gemini 2.5 Flash
