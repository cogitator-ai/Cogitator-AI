const MAX_FINITE_REPEAT = 100;
const MAX_POSITIONS = 1000;
const MAX_STEPS = 500_000;

type PatternNode =
  | { kind: 'char'; source: string }
  | { kind: 'empty' }
  | { kind: 'sequence'; items: PatternNode[] }
  | { kind: 'choice'; items: PatternNode[] }
  | { kind: 'repeat'; item: PatternNode; min: number; max: number };

const EMPTY: PatternNode = { kind: 'empty' };

function parsePattern(pattern: string, flags: string): PatternNode {
  const unicode = /[uv]/.test(flags);
  let pos = 0;

  const take = (expression: RegExp): string | undefined => {
    const found = expression.exec(pattern.slice(pos))?.[0];
    if (found !== undefined) pos += found.length;
    return found;
  };

  const parseClass = (): PatternNode => {
    const start = pos;
    let depth = 0;
    do {
      const char = pattern[pos];
      if (char === '\\') pos++;
      else if (char === '[' && (depth === 0 || flags.includes('v'))) depth++;
      else if (char === ']') depth--;
      pos++;
    } while (depth > 0 && pos < pattern.length);
    return { kind: 'char', source: pattern.slice(start, pos) };
  };

  const parseEscape = (): PatternNode => {
    if (take(/^\\[bB]/)) return EMPTY;
    if (take(/^\\(?:[1-9]\d*|k<[^>]*>)/)) return { kind: 'char', source: '[^]' };
    const long = unicode ? /^\\(?:u\{[^}]*\}|[pP]\{[^}]*\})/ : /^\\0[0-7]{0,2}/;
    const source =
      take(long) ?? take(/^\\(?:u[\da-fA-F]{4}|x[\da-fA-F]{2}|c[a-zA-Z])/) ?? take(/^\\[^]/) ?? '';
    return { kind: 'char', source };
  };

  const parseAtom = (): PatternNode => {
    const char = pattern[pos];
    if (char === '(') {
      take(/^\((?:\?(?:[:=!]|<[=!]|<[^>]*>|[a-z]*(?:-[a-z]*)?:))?/);
      const group = parseChoice();
      pos++;
      return group;
    }
    if (char === '[') return parseClass();
    if (char === '\\') return parseEscape();
    if (take(/^[\^$]/)) return EMPTY;
    const source = take(unicode ? /^[^]/u : /^[^]/) ?? '';
    return { kind: 'char', source: /[{}\]/]/.test(source) ? `\\${source}` : source };
  };

  const parseRepeat = (item: PatternNode): PatternNode => {
    const quantifier = take(/^(?:[*+?]|\{\d+(?:,\d*)?\})\??/);
    if (!quantifier) return item;
    const [min, max = min] = quantifier.startsWith('{')
      ? quantifier.replace(/[{}?]/g, '').split(',')
      : { '*': ['0', ''], '+': ['1', ''], '?': ['0', '1'] }[quantifier[0]]!;
    return { kind: 'repeat', item, min: Number(min), max: max === '' ? Infinity : Number(max) };
  };

  const parseChoice = (): PatternNode => {
    const items: PatternNode[] = [];
    let sequence: PatternNode[] = [];
    while (pos < pattern.length && pattern[pos] !== ')') {
      if (take(/^\|/)) {
        items.push({ kind: 'sequence', items: sequence });
        sequence = [];
      } else {
        sequence.push(parseRepeat(parseAtom()));
      }
    }
    items.push({ kind: 'sequence', items: sequence });
    return items.length === 1 ? items[0] : { kind: 'choice', items };
  };

  return parseChoice();
}

/** Characters that tell the sets of a pattern apart: the common ones, and every one it names, so the ends of its ranges are there. */
function sampleOf(pattern: string): string[] {
  const codes = new Set<number>();
  for (let code = 0; code < 0x250; code++) codes.add(code);
  for (const code of [0x2028, 0x20ac, 0x416, 0x5d0, 0x4e2d, 0x1f600]) codes.add(code);
  for (const char of pattern) codes.add(char.codePointAt(0)!);
  for (const match of pattern.matchAll(/\\(?:u\{([\da-fA-F]+)\}|u([\da-fA-F]{4}))/g)) {
    const code = parseInt(match[1] ?? match[2], 16);
    if (code <= 0x10ffff) codes.add(code);
  }
  return [...codes].map((code) => String.fromCodePoint(code));
}

interface Fragment {
  nullable: boolean;
  first: number[];
  last: number[];
}

/**
 * The positions of a repeated group and which one may follow which. A text the group can read in
 * two ways, each time it repeats, doubles the work of a match that fails.
 */
class RepeatedGroup {
  private readonly sources: string[] = [];
  private readonly follow: number[][] = [];
  private twoWays = false;
  private steps = 0;

  constructor(private readonly overlap: (a: string, b: string) => boolean) {}

  isAmbiguous(body: PatternNode): boolean {
    const { first, last } = this.build(body);
    this.link(last, first);
    return this.twoWays || this.sources.length > MAX_POSITIONS || this.hasTwoPaths();
  }

  private link(from: readonly number[], to: readonly number[]): void {
    for (const position of from) {
      for (const next of to) {
        if (this.follow[position].includes(next)) this.twoWays = true;
        else this.follow[position].push(next);
      }
    }
  }

  private build(node: PatternNode): Fragment {
    if (node.kind === 'empty' || this.sources.length > MAX_POSITIONS) {
      return { nullable: true, first: [], last: [] };
    }
    if (node.kind === 'char') {
      const position = this.sources.push(node.source) - 1;
      this.follow.push([]);
      return { nullable: false, first: [position], last: [position] };
    }
    if (node.kind === 'choice') {
      const parts = node.items.map((item) => this.build(item));
      return {
        nullable: parts.some((part) => part.nullable),
        first: parts.flatMap((part) => part.first),
        last: parts.flatMap((part) => part.last),
      };
    }
    if (node.kind === 'sequence') {
      return node.items.reduce<Fragment>((left, item) => this.join(left, this.build(item)), {
        nullable: true,
        first: [],
        last: [],
      });
    }
    return this.buildRepeat(node.item, node.min, node.max);
  }

  private join(left: Fragment, right: Fragment): Fragment {
    this.link(left.last, right.first);
    return {
      nullable: left.nullable && right.nullable,
      first: left.nullable ? [...left.first, ...right.first] : left.first,
      last: right.nullable ? [...left.last, ...right.last] : right.last,
    };
  }

  /** `x{2,4}` as `xx(x(x)?)?`, which counts the repeats in one way only. */
  private buildRepeat(item: PatternNode, min: number, max: number): Fragment {
    const copies: Fragment[] = [];
    for (let i = 0; i < Math.max(Math.min(max, MAX_FINITE_REPEAT), min); i++) {
      if (this.sources.length > MAX_POSITIONS) break;
      copies.push(this.build(item));
    }
    let tail: Fragment = { nullable: true, first: [], last: [] };
    for (let i = copies.length - 1; i >= 0; i--) {
      tail = this.join(copies[i], tail);
      if (i >= min) tail = { ...tail, nullable: true };
    }
    return tail;
  }

  /** Whether two different paths through the group read one text and meet again. */
  private hasTwoPaths(): boolean {
    const size = this.sources.length;
    const seen = new Set<number>();
    const queue: [number, number][] = [];
    const visit = (a: number, b: number): boolean => {
      if (++this.steps > MAX_STEPS) return true;
      if (a === b) return this.overlap(this.sources[a], this.sources[a]);
      const key = Math.min(a, b) * size + Math.max(a, b);
      if (!seen.has(key) && this.overlap(this.sources[a], this.sources[b])) {
        seen.add(key);
        queue.push([a, b]);
      }
      return false;
    };
    const groups = new Map(this.follow.map((next) => [next.join(), next]));
    for (const next of groups.values()) {
      for (let i = 0; i < next.length; i++) {
        for (let j = i + 1; j < next.length; j++) if (visit(next[i], next[j])) return true;
      }
    }
    for (let pair = queue.pop(); pair; pair = queue.pop()) {
      for (const a of this.follow[pair[0]]) {
        for (const b of this.follow[pair[1]]) if (visit(a, b)) return true;
      }
    }
    return false;
  }
}

function childrenOf(node: PatternNode): PatternNode[] {
  if (node.kind === 'repeat') return [node.item];
  return node.kind === 'sequence' || node.kind === 'choice' ? node.items : [];
}

function isUnbounded(node: PatternNode): boolean {
  return node.kind === 'repeat' && node.max > MAX_FINITE_REPEAT;
}

function contains(node: PatternNode, test: (node: PatternNode) => boolean): boolean {
  return test(node) || childrenOf(node).some((child) => contains(child, test));
}

/**
 * Whether a match of `pattern`, a valid one, may take exponential time: an unbounded repeat inside
 * another, or a repeated group that can read one text in more than one way, such as `(a|a)+`.
 */
export function backtracksExponentially(pattern: string, flags: string): boolean {
  const root = parsePattern(pattern, flags);
  const sample = sampleOf(pattern);
  const members = new Map<string, Set<string>>();
  const charsOf = (source: string): Set<string> => {
    let found = members.get(source);
    if (!found) {
      const one = new RegExp(`^(?:${source})$`, flags.replace(/[^isuv]/g, ''));
      found = new Set(sample.filter((char) => one.test(char)));
      members.set(source, found);
    }
    return found;
  };
  const overlaps = new Map<string, boolean>();
  const overlap = (a: string, b: string): boolean => {
    const key = `${a}\n${b}`;
    let answer = overlaps.get(key);
    if (answer === undefined) {
      const other = charsOf(b);
      answer = [...charsOf(a)].some((char) => other.has(char));
      overlaps.set(key, answer);
    }
    return answer;
  };
  return contains(
    root,
    (node) =>
      node.kind === 'repeat' &&
      isUnbounded(node) &&
      (contains(node.item, isUnbounded) || new RepeatedGroup(overlap).isAmbiguous(node.item))
  );
}
