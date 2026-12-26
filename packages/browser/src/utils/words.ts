/** Letters of scripts written without spaces, where a word has no edge to look for */
const UNSPACED =
  '\\p{scx=Han}\\p{scx=Hira}\\p{scx=Kana}\\p{scx=Thai}\\p{scx=Laoo}\\p{scx=Khmr}\\p{scx=Mymr}';
const WORD_CHARACTER = `(?![${UNSPACED}])[\\p{L}\\p{M}\\p{N}_]`;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

/** Matches `words` as whole words of a text in any script, whatever the case */
export function wholeWords(words: string): RegExp {
  return new RegExp(`(?<!${WORD_CHARACTER})${escapeRegExp(words)}(?!${WORD_CHARACTER})`, 'iu');
}

/** Matches a text that is `label` alone, whatever the case, or with the marks forms put after it */
export function wholeLabel(label: string): RegExp {
  return new RegExp(`^\\s*${escapeRegExp(label.trim())}\\s*[*:]*\\s*$`, 'iu');
}
