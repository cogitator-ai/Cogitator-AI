const marked = new WeakSet<object>();

/**
 * Marks an agent whose instructions belong to the run it is made for, such as a replay with its
 * history in them: a deployed prompt version or an A/B test does not replace them
 */
export function keepOwnInstructions<T extends object>(agent: T): T {
  marked.add(agent);
  return agent;
}

export function hasOwnInstructions(agent: object): boolean {
  return marked.has(agent);
}

/** Carries the mark over to a copy of the agent */
export function copyOwnInstructions(from: object, to: object): void {
  if (marked.has(from)) marked.add(to);
}
