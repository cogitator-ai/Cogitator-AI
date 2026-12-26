export { llmChat } from './llm-helper';

/**
 * The JSON of a model's answer: the longest value in it that parses, so a bracket in the prose
 * around it, such as `[draft]`, does not hide it.
 */
export function extractJson(text: string): string | null {
  let cleaned = text;

  const fenceStart = text.indexOf('```');
  const fenceEnd = fenceStart === -1 ? -1 : text.indexOf('```', fenceStart + 3);
  if (fenceEnd !== -1) {
    const bodyStart = text.startsWith('json', fenceStart + 3) ? fenceStart + 7 : fenceStart + 3;
    cleaned = text.slice(bodyStart, fenceEnd).trim();
  }

  let longest: string | null = null;
  let first: string | null = null;
  for (let i = nextBracket(cleaned, 0); i !== -1;) {
    const { text: candidate, closed } = jsonAt(cleaned, i);
    first ??= candidate;
    const found = candidate !== null && parses(candidate);
    if (found && candidate.length > (longest?.length ?? 0)) longest = candidate;
    if (found && !closed) break;
    i = nextBracket(cleaned, found ? i + candidate.length : i + 1);
  }
  return longest ?? first;
}

function nextBracket(text: string, from: number): number {
  const offset = text.slice(from).search(/[{[]/);
  return offset === -1 ? -1 : from + offset;
}

function parses(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** The value that opens at `start`. One that was cut off is closed when that makes it readable. */
function jsonAt(text: string, start: number): { text: string | null; closed: boolean } {
  const open = text[start];
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  let inString = false;
  let escape = false;

  for (let i = start; i < text.length; i++) {
    const ch = text[i];

    if (escape) {
      escape = false;
    } else if (ch === '\\' && inString) {
      escape = true;
    } else if (ch === '"') {
      inString = !inString;
    } else if (!inString && ch === open) {
      depth++;
    } else if (!inString && ch === close) {
      depth--;
      if (depth === 0) return { text: text.slice(start, i + 1), closed: true };
    }
  }

  const repaired = text.slice(start).replace(/,\s*$/, '') + close.repeat(depth);
  return { text: parses(repaired) ? repaired : null, closed: false };
}
