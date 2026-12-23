/** What a model is good at, told by the family its name belongs to. */
export interface ModelTraits {
  /** A frontier or large model, for hard reasoning */
  advanced: boolean;
  /** A small model that answers quickly */
  fast: boolean;
  /** A model that is strong at writing code */
  code: boolean;
}

/** Open models at or above this many billions of parameters count as advanced. */
const LARGE_MODEL_SIZE = 65;
/** Open models at or below this many billions of parameters count as fast, and never as advanced. */
const SMALL_MODEL_SIZE = 9;

const GPT = /\bgpt-(\d+)(?:\.\d+)?(o?)(?![\d.])/;
const GPT_SMALL = /-(?:luna|mini|nano)\b/;
const GPT_MIDDLE = /-(?:terra|oss)\b/;
const O_SERIES = /\bo[1-9](?![\w.])(-mini\b)?/;
const CLAUDE_LARGE = /\bclaude-(?:fable|mythos|opus|sonnet)\b/;
const CLAUDE_SMALL = /\bclaude-(?:[\d.-]+)?haiku\b/;
const GEMINI_LARGE = /\bgemini-(?:(?:[2-9]|\d{2,})(?:\.\d+)?-pro|\d+-(?:argon|carbon|neon))\b/;
const GEMINI_SMALL = /\bgemini-(?:(?:[\d.]+-)?flash|(?:\d+-)?(?:helium|hydrogen))\b/;
const OPEN_LARGE = /\b(?:mixtral|deepseek-(?:r\d|v\d+(?:\.\d+)?-pro))\b/;
const OPEN_SMALL = /\b(?:phi-?\d|deepseek-(?:v\d+(?:\.\d+)?-)?flash|llama3\.2(?=$|:latest))/;
const OPEN_CODE = /\b(?:codellama|codestral|starcoder|deepseek-coder|qwen[\d.]*-coder)/;
const SIZE = /[:-](?:e)?(\d+(?:\.\d+)?)b\b/;

/**
 * What the model is good at, from its name alone: `gpt-6.2-sol`, `anthropic/claude-opus-5-6`,
 * `openrouter/google/gemini-4-carbon` or `qwen3.5:4b`. The rules name families and sizes, not
 * versions, so the next version of a known family is placed without a change here. A model of
 * an unknown family has no traits.
 */
export function modelTraits(modelId: string): ModelTraits {
  const id = modelId.toLowerCase();

  const gpt = GPT.exec(id);
  if (gpt && !GPT_MIDDLE.test(id)) {
    const small = GPT_SMALL.test(id);
    const large = !small && (Number(gpt[1]) >= 5 || gpt[2] === 'o' || id.includes('gpt-4.1'));
    return { advanced: large, fast: small, code: large };
  }

  const o = O_SERIES.exec(id);
  if (o) return { advanced: !o[1], fast: Boolean(o[1]), code: false };

  if (CLAUDE_LARGE.test(id)) return { advanced: true, fast: false, code: true };
  if (CLAUDE_SMALL.test(id)) return { advanced: false, fast: true, code: false };
  if (GEMINI_LARGE.test(id)) return { advanced: true, fast: false, code: false };
  if (GEMINI_SMALL.test(id)) return { advanced: false, fast: true, code: false };

  const size = Number(SIZE.exec(id)?.[1] ?? NaN);
  const fast = size <= SMALL_MODEL_SIZE || (Number.isNaN(size) && OPEN_SMALL.test(id));
  return {
    advanced: !fast && (size >= LARGE_MODEL_SIZE || OPEN_LARGE.test(id)),
    fast,
    code: OPEN_CODE.test(id),
  };
}
