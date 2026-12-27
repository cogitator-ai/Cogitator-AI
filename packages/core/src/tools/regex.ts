/**
 * Regex tools - pattern matching and replacement
 */

import { Worker } from 'node:worker_threads';
import { z } from 'zod';
import { tool } from '../tool';

const MAX_TEXT_LENGTH = 1_000_000;
const REGEX_TIMEOUT_MS = 5_000;
const WORKER_MEMORY_MB = 512;

interface RegexMatch {
  match: string;
  index: number;
  groups?: Record<string, string>;
}

interface RegexAnswer {
  matches: RegexMatch[];
  /** The text after the replacement, when one was asked for */
  result?: string;
}

const WORKER_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads');
const { text, pattern, flags, replacement } = workerData;
const regex = new RegExp(pattern, flags);
const first = () => {
  const match = regex.exec(text);
  return match ? [match] : [];
};
const matches = Array.from(regex.global ? text.matchAll(regex) : first(), (match) => ({
  match: match[0],
  index: match.index,
  groups: match.groups && { ...match.groups },
}));
regex.lastIndex = 0;
parentPort.postMessage({
  matches,
  ...(replacement !== undefined && { result: text.replace(regex, replacement) }),
});
`;

/**
 * Runs the pattern in a thread of its own: one that backtracks without end, such as `(a+)+$`,
 * cannot be stopped from inside and would block the whole process
 */
function runRegex(
  job: { text: string; pattern: string; flags: string; replacement?: string },
  signal: AbortSignal | undefined
): Promise<RegexAnswer> {
  void new RegExp(job.pattern, job.flags);
  return new Promise((resolve, reject) => {
    const worker = new Worker(WORKER_SOURCE, {
      eval: true,
      execArgv: [],
      workerData: job,
      resourceLimits: { maxOldGenerationSizeMb: WORKER_MEMORY_MB },
    });
    const finish = (settle: () => void) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      void worker.terminate();
      settle();
    };
    const onAbort = () => finish(() => reject(new Error('Regex execution aborted')));
    const timer = setTimeout(
      () =>
        finish(() => reject(new Error(`Regex execution timed out after ${REGEX_TIMEOUT_MS}ms`))),
      REGEX_TIMEOUT_MS
    );
    worker.once('message', (answer: RegexAnswer) => finish(() => resolve(answer)));
    worker.once('error', (error) => finish(() => reject(error)));
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
  });
}

const regexMatchParams = z.object({
  text: z.string().describe('The text to search in'),
  pattern: z.string().describe('Regular expression pattern'),
  flags: z
    .string()
    .optional()
    .describe('Regex flags (default: "g"). Common: g=global, i=case-insensitive, m=multiline'),
});

export const regexMatch = tool({
  name: 'regex_match',
  description:
    'Find all matches of a regular expression in text. Returns an array of matches with their positions.',
  parameters: regexMatchParams,
  execute: async ({ text, pattern, flags = 'g' }, context) => {
    if (text.length > MAX_TEXT_LENGTH) {
      return { error: `Text too large (${text.length} chars). Maximum: ${MAX_TEXT_LENGTH}` };
    }

    try {
      const { matches } = await runRegex({ text, pattern, flags }, context?.signal);
      return { matches, count: matches.length, pattern, flags };
    } catch (err) {
      return { error: (err as Error).message, pattern };
    }
  },
});

const regexReplaceParams = z.object({
  text: z.string().describe('The text to perform replacement on'),
  pattern: z.string().describe('Regular expression pattern to match'),
  replacement: z.string().describe('Replacement string. Use $1, $2, etc. for capture groups'),
  flags: z.string().optional().describe('Regex flags (default: "g")'),
});

export const regexReplace = tool({
  name: 'regex_replace',
  description:
    'Replace matches of a regular expression in text. Use $1, $2, etc. to reference capture groups in the replacement.',
  parameters: regexReplaceParams,
  execute: async ({ text, pattern, replacement, flags = 'g' }, context) => {
    if (text.length > MAX_TEXT_LENGTH) {
      return { error: `Text too large (${text.length} chars). Maximum: ${MAX_TEXT_LENGTH}` };
    }

    try {
      const { matches, result } = await runRegex(
        { text, pattern, flags, replacement },
        context?.signal
      );
      return { result, replacements: matches.length, pattern, flags };
    } catch (err) {
      return { error: (err as Error).message, pattern };
    }
  },
});
