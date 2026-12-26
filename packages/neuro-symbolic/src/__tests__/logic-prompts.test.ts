import { describe, it, expect } from 'vitest';
import {
  createDebugQueryPrompt,
  createExplainResultPrompt,
  createKnowledgeBase,
  createNLToQueryPrompt,
  formatKnowledgeBaseForLLM,
  parseLLMFactsResponse,
  parseLLMQueryResponse,
  parseQuery,
  queryKnowledgeBase,
} from '../logic';

describe('model answers', () => {
  it('reads queries with and without numbering, a period or a question mark', () => {
    const response =
      '# older(X, Y)\n// taller(X, Y)\n\n1. parent(X, john).\n12.age(john, A)?\n  likes(X, Y)\n';
    expect(parseLLMQueryResponse(response)).toEqual({
      success: true,
      queries: ['parent(X, john)?', 'age(john, A)?', 'likes(X, Y)?'],
      error: undefined,
    });
  });

  it('finds the query in the prose, in a list and in backticks', () => {
    const response = [
      'Here is the query you asked for.',
      '- `parent(X, john).`',
      '2) ?- age(X, A), A > 30.',
      'The query `likes(X, Y)` uses `X` for the person.',
      '```prolog',
      '* old(X)?',
      '```',
      'Done.',
    ].join('\n');
    expect(parseLLMQueryResponse(response).queries).toEqual([
      'parent(X, john)?',
      '?- age(X, A), A > 30?',
      'likes(X, Y)?',
      'old(X)?',
    ]);
    expect(parseLLMFactsResponse('- `old(tom).`\nThese (roughly) are all. \np(1). p(2).')).toEqual({
      success: true,
      facts: ['old(tom).', 'p(1).', 'p(2).'],
    });
  });

  it('tells facts from rules and drops the prose around them', () => {
    const response =
      'Here are the facts:\n# old(tom).\n// old(ann).\n10. parent(tom, bob).\nold(X) :- age(X, A), A > 90.\nadult(tom)\nDone.';
    expect(parseLLMFactsResponse(response)).toEqual({
      success: true,
      facts: ['parent(tom, bob).'],
      rules: ['old(X) :- age(X, A), A > 90.'],
      error: undefined,
    });
  });

  it('is content with facts or rules alone', () => {
    expect(parseLLMFactsResponse('p(1).')).toEqual({ success: true, facts: ['p(1).'] });
    expect(parseLLMFactsResponse('p(X) :- q(X).')).toEqual({
      success: true,
      rules: ['p(X) :- q(X).'],
    });
  });

  it('fails with a reason when nothing can be read', () => {
    expect(parseLLMQueryResponse('I do not know')).toEqual({
      success: false,
      queries: undefined,
      error: 'No valid queries found in response',
    });
    expect(parseLLMFactsResponse('I do not know.')).toMatchObject({
      success: false,
      error: 'No valid facts or rules found in response',
    });
  });
});

describe('prompts', () => {
  const kb = createKnowledgeBase('p(1). p(2). q(X) :- p(X).');

  it('shows the model the predicates and the question', () => {
    const prompt = createNLToQueryPrompt({
      naturalLanguageQuery: 'Which p?',
      knowledgeBase: kb,
      examples: [],
    });
    expect(prompt).toContain('  - p/1\n  - q/1');
    expect(prompt).toContain('2 facts\n  - 1 rules');
    expect(prompt).toContain('Q: "Which p?"\nA:');
    expect(prompt).not.toContain('Examples:');
  });

  it('shows solutions without the underscore variables, and a failure as one', () => {
    const goals = parseQuery('p(X)').value!;
    const prompt = createExplainResultPrompt({
      query: goals,
      knowledgeBase: kb,
      result: queryKnowledgeBase(kb, 'p(X)'),
    });
    expect(prompt).toContain('Found 2 solution(s):\n  Solution 1: X = 1\n  Solution 2: X = 2');
    expect(
      createDebugQueryPrompt({
        query: goals,
        knowledgeBase: kb,
        result: queryKnowledgeBase(kb, 'p(3)'),
      })
    ).toContain('Result: failure with 0 solutions');
  });

  it('cuts a long knowledge base and says how much is left', () => {
    expect(formatKnowledgeBaseForLLM(kb, 2)).toBe('p(1).\np(2).\n... and 1 more clauses');
    expect(formatKnowledgeBaseForLLM(kb)).toBe('p(1).\np(2).\nq(X) :- p(X).');
  });
});
