import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fetchLiteLLMData } from '../packages/models/src/fetcher';

/**
 * Fails when the code, the docs or the examples name a model its provider has turned off or
 * turns off within `--days` (60 by default), by the dates of the live LiteLLM catalogue. Run
 * with `pnpm check:models`, and every week by `.github/workflows/model-dates.yml`.
 * `--today YYYY-MM-DD` asks the same for another day.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Where old models are named on purpose: a file, a folder with a trailing slash, or '' for all.
 * With `until` only before that day, when the old model has to go from there.
 */
const EXPECTED: readonly { path: string; models?: RegExp; reason: string; until?: string }[] = [
  { path: 'scripts/check-model-dates.ts', reason: 'this list' },
  { path: 'packages/models/', reason: 'the catalogue itself, which keeps retired models priced' },
  { path: 'docs/plans/', reason: 'plans name what they replace' },
  { path: 'docs/audits/', reason: 'audits describe the past' },
  { path: 'packages/core/test/', reason: 'tests' },
  { path: 'packages/core/src/context/model-window.ts', reason: 'windows of every family' },
  {
    path: 'packages/core/src/llm/claude-models.ts',
    models: /^gpt-4o$/,
    reason: 'an example of a name that is not a Claude model',
  },
  {
    path: 'packages/dashboard/content/docs/core/llm-backends.mdx',
    models: /^gpt-4(?:o|\.1)$/,
    reason: 'the rules for sampling parameters by family',
  },
  {
    path: 'packages/dashboard/content/docs/core/model-registry.mdx',
    models: /^(?:o\d|gpt-4|claude-sonnet-4-5)/,
    reason: 'the list of retired models',
  },
  { path: '', models: /^gpt-realtime$/, reason: 'the prefix the Realtime models are told by' },
  ...[
    'packages/core/src/tools/audio-generate.ts',
    'packages/voice/src/tts/openai-tts.ts',
    'packages/voice/README.md',
    'packages/dashboard/content/docs/core/vision-and-audio.mdx',
    'packages/dashboard/content/docs/voice/tts-providers.mdx',
  ].map((path) => ({
    path,
    models: /^(?:tts-1(?:-hd)?|gpt-4o-mini-tts)$/,
    reason: 'speech over /audio/speech, for OpenAI until 2027-01-06 and for servers with its API',
  })),
  ...[
    'packages/core/src/tools/audio-transcribe.ts',
    'packages/voice/src/stt/openai-stt.ts',
    'packages/core/README.md',
    'packages/voice/README.md',
    'packages/dashboard/content/docs/core/vision-and-audio.mdx',
    'packages/dashboard/content/docs/tools/built-in.mdx',
    'packages/dashboard/content/docs/voice/stt-providers.mdx',
  ].map((path) => ({
    path,
    models: /^(?:whisper-1|gpt-4o(?:-mini)?-transcribe)$/,
    reason: 'marked as going off, the last OpenAI model with word timestamps among them',
    until: '2027-02-26',
  })),
];

/** The catalogue keys of a model string: `google/x` is LiteLLM's `gemini/x`, `openai/x` is `x`. */
function catalogueKeys(name: string): string[] {
  const slash = name.indexOf('/');
  if (slash === -1) return [name, `gemini/${name}`, `deepseek/${name}`];
  const rest = name.slice(slash + 1);
  switch (name.slice(0, slash)) {
    case 'openai':
    case 'anthropic':
      return [rest];
    case 'google':
      return [`gemini/${rest}`];
    case 'together':
      return [`together_ai/${rest}`];
    default:
      return [name];
  }
}

function option(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

function trackedFiles(): string[] {
  return execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8', maxBuffer: 1 << 26 })
    .split('\0')
    .filter(
      (file) =>
        /\.(?:ts|tsx|mdx?|ya?ml)$|\.env\.example$/.test(file) &&
        !/(?:^|\/)(?:__tests__|CHANGELOG\.md$)|^\.changeset\/|^packages\/(?:e2e|gauntlet)\//.test(
          file
        )
    );
}

const days = Number(option('days') ?? 60);
const today = Date.parse(option('today') ?? new Date().toISOString().slice(0, 10));
if (!Number.isFinite(days) || Number.isNaN(today)) {
  throw new Error('Usage: check-model-dates [--days 60] [--today YYYY-MM-DD]');
}

const ending = new Map<string, string>();
const catalogue = Object.entries(await fetchLiteLLMData());
for (const [id, entry] of catalogue) {
  const date = entry.deprecation_date;
  if (date && Date.parse(date) <= today + days * DAY_MS) ending.set(id, date);
}
if (ending.size === 0) {
  throw new Error(`None of ${catalogue.length} catalogue models has a date, its format changed`);
}

const found: string[] = [];
for (const file of trackedFiles()) {
  const expected = EXPECTED.filter(
    ({ path, until }) =>
      (path === '' || path.endsWith('/') ? file.startsWith(path) : file === path) &&
      (!until || today < Date.parse(until))
  );
  if (expected.some(({ models }) => !models)) continue;
  readFileSync(file, 'utf8')
    .split('\n')
    .forEach((line, index) => {
      for (const [token] of line.matchAll(/(?<![\w./:-])[a-z][\w./:-]*\w/gi)) {
        const key = catalogueKeys(token).find((candidate) => ending.has(candidate));
        if (!key || expected.some(({ models }) => models?.test(token))) continue;
        found.push(`${file}:${index + 1}  ${token}  ${ending.get(key)}`);
      }
    });
}

if (found.length > 0) {
  console.error(`Models that are off or go off within ${days} days:\n\n${found.join('\n')}\n`);
  console.error('Name a current model, or add the file to EXPECTED when the old one is meant.');
  process.exit(1);
}
console.log(`No model named in the repository goes off within ${days} days.`);
