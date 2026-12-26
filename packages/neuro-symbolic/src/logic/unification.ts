import type {
  Term,
  AtomTerm,
  VariableTerm,
  NumberTerm,
  StringTerm,
  CompoundTerm,
  ListTerm,
  Substitution,
} from '@cogitator-ai/types';
import {
  INFIX_OPERATORS,
  PREFIX_OPERATORS,
  MAX_PRIORITY,
  ARGUMENT_PRIORITY,
  formatAtom,
  escapeQuoted,
} from './operators';

export function isAtom(term: Term): term is AtomTerm {
  return term.type === 'atom';
}

export function isVariable(term: Term): term is VariableTerm {
  return term.type === 'variable';
}

export function isNumber(term: Term): term is NumberTerm {
  return term.type === 'number';
}

export function isString(term: Term): term is StringTerm {
  return term.type === 'string';
}

export function isCompound(term: Term): term is CompoundTerm {
  return term.type === 'compound';
}

export function isList(term: Term): term is ListTerm {
  return term.type === 'list';
}

export function termsEqual(t1: Term, t2: Term): boolean {
  if (t1.type !== t2.type) return false;

  switch (t1.type) {
    case 'atom':
      return (t2 as AtomTerm).value === t1.value;
    case 'variable':
      return (t2 as VariableTerm).name === t1.name;
    case 'number':
      return (t2 as NumberTerm).value === t1.value;
    case 'string':
      return (t2 as StringTerm).value === t1.value;
    case 'compound': {
      const c2 = t2 as CompoundTerm;
      if (t1.functor !== c2.functor) return false;
      if (t1.args.length !== c2.args.length) return false;
      return t1.args.every((arg, i) => termsEqual(arg, c2.args[i]));
    }
    case 'list': {
      const l2 = t2 as ListTerm;
      if (t1.elements.length !== l2.elements.length) return false;
      if (!t1.elements.every((el, i) => termsEqual(el, l2.elements[i]))) return false;
      if (t1.tail && l2.tail) return termsEqual(t1.tail, l2.tail);
      return !t1.tail && !l2.tail;
    }
  }
}

export function occursIn(variable: VariableTerm, term: Term): boolean {
  if (isVariable(term)) {
    return term.name === variable.name;
  }
  if (isCompound(term)) {
    return term.args.some((arg) => occursIn(variable, arg));
  }
  if (isList(term)) {
    if (term.elements.some((el) => occursIn(variable, el))) return true;
    if (term.tail) return occursIn(variable, term.tail);
  }
  return false;
}

export function applySubstitution(term: Term, subst: Substitution): Term {
  return resolveTerm(term, subst, new Set());
}

function resolveTerm(term: Term, subst: Substitution, resolving: Set<string>): Term {
  switch (term.type) {
    case 'variable': {
      if (resolving.has(term.name)) return term;
      const bound = subst.get(term.name);
      if (!bound) return term;
      resolving.add(term.name);
      const resolved = resolveTerm(bound, subst, resolving);
      resolving.delete(term.name);
      return resolved;
    }

    case 'compound':
      return {
        type: 'compound',
        functor: term.functor,
        args: term.args.map((arg) => resolveTerm(arg, subst, resolving)),
      };

    case 'list': {
      const elements = term.elements.map((el) => resolveTerm(el, subst, resolving));
      if (!term.tail) return { type: 'list', elements };

      const tail = resolveTerm(term.tail, subst, resolving);
      if (tail.type !== 'list') return { type: 'list', elements, tail };

      const merged = [...elements, ...tail.elements];
      return tail.tail
        ? { type: 'list', elements: merged, tail: tail.tail }
        : { type: 'list', elements: merged };
    }

    default:
      return term;
  }
}

export function composeSubstitutions(s1: Substitution, s2: Substitution): Substitution {
  const result = new Map<string, Term>();

  for (const [varName, term] of s1) {
    result.set(varName, applySubstitution(term, s2));
  }

  for (const [varName, term] of s2) {
    if (!result.has(varName)) {
      result.set(varName, term);
    }
  }

  return result;
}

/** What a variable stands for so far, and the open end of a list whose elements are used up */
function walk(term: Term, bindings: Substitution): Term {
  let current = term;
  for (;;) {
    if (current.type === 'variable') {
      const bound = bindings.get(current.name);
      if (!bound) return current;
      current = bound;
    } else if (current.type === 'list' && current.elements.length === 0 && current.tail) {
      current = current.tail;
    } else {
      return current;
    }
  }
}

function listFrom(list: ListTerm, start: number): ListTerm {
  const elements = list.elements.slice(start);
  return list.tail ? { type: 'list', elements, tail: list.tail } : { type: 'list', elements };
}

/** Works through the terms with a list of what is left instead of recursion, so long lists fit. */
export function unify(
  term1: Term,
  term2: Term,
  subst: Substitution = new Map()
): Substitution | null {
  const pending: [Term, Term][] = [
    [applySubstitution(term1, subst), applySubstitution(term2, subst)],
  ];
  let bindings = subst;

  for (let pair = pending.pop(); pair; pair = pending.pop()) {
    const left = walk(pair[0], bindings);
    const right = walk(pair[1], bindings);

    if (isVariable(left) || isVariable(right)) {
      const [variable, value] = isVariable(left) ? [left, right] : [right as VariableTerm, left];
      if (isVariable(value) && value.name === variable.name) continue;
      const resolved = applySubstitution(value, bindings);
      if (occursIn(variable, resolved)) return null;
      if (bindings === subst) bindings = new Map(subst);
      bindings.set(variable.name, resolved);
      continue;
    }

    if (isCompound(left) && isCompound(right)) {
      if (left.functor !== right.functor || left.args.length !== right.args.length) return null;
      for (let i = left.args.length - 1; i >= 0; i--) pending.push([left.args[i], right.args[i]]);
      continue;
    }

    if (isList(left) && isList(right)) {
      const shared = Math.min(left.elements.length, right.elements.length);
      if (shared === 0) {
        if (left.elements.length !== right.elements.length) return null;
        continue;
      }
      pending.push([listFrom(left, shared), listFrom(right, shared)]);
      for (let i = shared - 1; i >= 0; i--) pending.push([left.elements[i], right.elements[i]]);
      continue;
    }

    if (!termsEqual(left, right)) return null;
  }

  return bindings;
}

export function getVariables(term: Term): Set<string> {
  const vars = new Set<string>();

  function collect(t: Term): void {
    if (isVariable(t)) {
      vars.add(t.name);
    } else if (isCompound(t)) {
      t.args.forEach(collect);
    } else if (isList(t)) {
      t.elements.forEach(collect);
      if (t.tail) collect(t.tail);
    }
  }

  collect(term);
  return vars;
}

export function renameVariables(term: Term, suffix: string): Term {
  if (isVariable(term)) {
    return { type: 'variable', name: `${term.name}_${suffix}` };
  }

  if (isCompound(term)) {
    return {
      type: 'compound',
      functor: term.functor,
      args: term.args.map((arg) => renameVariables(arg, suffix)),
    };
  }

  if (isList(term)) {
    return {
      type: 'list',
      elements: term.elements.map((el) => renameVariables(el, suffix)),
      tail: term.tail ? renameVariables(term.tail, suffix) : undefined,
    };
  }

  return term;
}

export function substitutionToString(subst: Substitution): string {
  if (subst.size === 0) return '{}';
  const entries = Array.from(subst.entries())
    .map(([name, term]) => `${name} = ${termToString(term)}`)
    .join(', ');
  return `{${entries}}`;
}

export function termToString(term: Term): string {
  return formatTerm(term, MAX_PRIORITY);
}

/** Goals the way they stand in the body of a clause or in a query, so that they read back the same */
export function goalsToString(goals: CompoundTerm[]): string {
  if (goals.length === 1) return formatTerm(goals[0], MAX_PRIORITY - 1);
  return goals.map((goal) => formatTerm(goal, ARGUMENT_PRIORITY)).join(', ');
}

function formatNumber(value: number): string {
  if (Number.isNaN(value)) return 'nan';
  if (value === Infinity) return 'inf';
  if (value === -Infinity) return '-inf';
  return String(value);
}

function formatTerm(term: Term, maxPriority: number): string {
  switch (term.type) {
    case 'atom':
      return formatAtom(term.value);
    case 'variable':
      return term.name;
    case 'number':
      return formatNumber(term.value);
    case 'string':
      return `"${escapeQuoted(term.value, '"')}"`;
    case 'list': {
      if (term.elements.length === 0 && !term.tail) return '[]';
      const elements = term.elements.map((el) => formatTerm(el, ARGUMENT_PRIORITY)).join(', ');
      return term.tail
        ? `[${elements}|${formatTerm(term.tail, ARGUMENT_PRIORITY)}]`
        : `[${elements}]`;
    }
    case 'compound':
      return formatCompound(term, maxPriority);
  }
}

function formatCompound(term: CompoundTerm, maxPriority: number): string {
  if (term.args.length === 0) return formatAtom(term.functor);

  const infix = term.args.length === 2 ? INFIX_OPERATORS.get(term.functor) : undefined;
  if (infix) {
    const leftMax = infix.type === 'yfx' ? infix.priority : infix.priority - 1;
    const rightMax = infix.type === 'xfy' ? infix.priority : infix.priority - 1;
    const left = formatTerm(term.args[0], leftMax);
    const right = formatTerm(term.args[1], rightMax);
    const text = term.functor === ',' ? `${left}, ${right}` : `${left} ${term.functor} ${right}`;
    return infix.priority > maxPriority ? `(${text})` : text;
  }

  const prefix = term.args.length === 1 ? PREFIX_OPERATORS.get(term.functor) : undefined;
  if (prefix) {
    const operandMax = prefix.type === 'fy' ? prefix.priority : prefix.priority - 1;
    const text = `${term.functor} ${formatTerm(term.args[0], operandMax)}`;
    return prefix.priority > maxPriority ? `(${text})` : text;
  }

  const args = term.args.map((arg) => formatTerm(arg, ARGUMENT_PRIORITY)).join(', ');
  return `${formatAtom(term.functor)}(${args})`;
}
