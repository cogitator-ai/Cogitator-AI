import type { CausalEdge } from '@cogitator-ai/types';

/** Whether a value means that a variable is absent or switched off */
export function isOff(value: unknown): boolean {
  return value === false || value === 0;
}

/** Whether more of the first variable of a path means more of the last one */
export function promotes(edges: Array<Pick<CausalEdge, 'relationType'>>): boolean {
  return edges.filter((edge) => edge.relationType === 'prevents').length % 2 === 0;
}
