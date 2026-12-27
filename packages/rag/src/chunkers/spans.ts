export interface Span {
  start: number;
  end: number;
}

export function trimSpan(text: string, span: Span): Span | null {
  let { start, end } = span;
  while (start < end && /\s/.test(text[start]!)) start++;
  while (end > start && /\s/.test(text[end - 1]!)) end--;
  return start < end ? { start, end } : null;
}

function splitsCharacter(text: string, at: number): boolean {
  return /[\uD800-\uDBFF]/.test(text[at - 1] ?? '') && /[\uDC00-\uDFFF]/.test(text[at] ?? '');
}

/**
 * Cuts a span into pieces of `size` characters, each starting `overlap` characters before
 * the end of the previous one. A cut never lands inside a surrogate pair: the piece gets a
 * character shorter, or longer when the pair alone does not fit.
 */
export function windows(text: string, span: Span, size: number, overlap: number): Span[] {
  const result: Span[] = [];
  let start = span.start;
  while (start < span.end) {
    let end = Math.min(start + size, span.end);
    if (end < span.end && splitsCharacter(text, end)) end += end - 1 > start ? -1 : 1;
    result.push({ start, end });
    if (end >= span.end) break;

    const next = end - overlap;
    const whole = splitsCharacter(text, next) ? next - 1 : next;
    start = whole > start ? whole : end;
  }
  return result;
}
