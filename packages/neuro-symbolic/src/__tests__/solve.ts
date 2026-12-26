import type { LogicProgrammingConfig } from '@cogitator-ai/types';
import { createKnowledgeBase, formatSolutions, queryKnowledgeBase } from '../logic';

/** The answer to a query over a program, printed the way a Prolog prompt prints it. */
export function solve(
  program: string,
  query: string,
  config: Partial<LogicProgrammingConfig> = {}
): string {
  const result = queryKnowledgeBase(createKnowledgeBase(program), query, {
    maxSolutions: 50,
    ...config,
  });
  return formatSolutions(result);
}
