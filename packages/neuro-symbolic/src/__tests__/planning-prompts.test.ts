import { describe, it, expect } from 'vitest';
import type { Plan } from '@cogitator-ai/types';
import {
  createAction,
  createPlanGenerationPrompt,
  formatPlanForPrompt,
  parseActionSuggestionResponse,
  parsePlanResponse,
} from '../planning';

describe('parsePlanResponse', () => {
  it('reads the plan out of the prose and drops malformed steps', () => {
    expect(
      parsePlanResponse(
        `Use {curly} notation. ${JSON.stringify({
          plan: [
            { action: 'unlock', parameters: { door: 1 } },
            { action: 'open', parameters: ['x'] },
            { action: 'wait', parameters: 'now' },
            { action: 'stop' },
            { parameters: {} },
            'walk',
            null,
          ],
          explanation: 3,
        })}`
      )
    ).toEqual({
      plan: [
        { action: 'unlock', parameters: { door: 1 } },
        { action: 'open', parameters: {} },
        { action: 'wait', parameters: {} },
        { action: 'stop', parameters: {} },
      ],
      explanation: undefined,
    });
    expect(parsePlanResponse('{"plan": "none", "explanation": "impossible"}')).toEqual({
      plan: [],
      explanation: 'impossible',
    });
  });

  it.each(['no json', '{broken', '{not: json}'])('gives null for %j', (answer) => {
    expect(parsePlanResponse(answer)).toBeNull();
    expect(parseActionSuggestionResponse(answer)).toBeNull();
  });
});

describe('parseActionSuggestionResponse', () => {
  it.each([
    [
      '{"action": "move", "parameters": {"to": "B"}, "reasoning": "closer"}',
      { action: 'move', parameters: { to: 'B' }, reasoning: 'closer' },
    ],
    ['{"action": "move", "parameters": ["a"]}', { action: 'move', parameters: {}, reasoning: '' }],
    ['{"action": "move", "parameters": "a"}', { action: 'move', parameters: {}, reasoning: '' }],
    ['{}', { action: '', parameters: {}, reasoning: '' }],
  ])('reads %s', (answer, parsed) => {
    expect(parseActionSuggestionResponse(answer)).toEqual(parsed);
  });
});

describe('prompts', () => {
  it('spell out the plan step by step', () => {
    const plan: Plan = {
      id: 'p1',
      initialState: { id: 's', variables: { at: 'A', free: true } },
      actions: [createAction('move', { to: 'B', speed: 2 }), createAction('stop', {})],
      goalConditions: [{ type: 'simple', variable: 'at', value: 'B' }],
    };
    const lines = [
      'Plan: p1',
      '',
      'Initial State:',
      '  at = "A"',
      '  free = true',
      '',
      'Actions:',
      '  1. move(to="B", speed=2)',
      '  2. stop()',
      '',
      'Goals:',
      '  - at = "B"',
    ];
    expect(formatPlanForPrompt(plan)).toBe(lines.join('\n'));
    expect(formatPlanForPrompt({ ...plan, name: 'Trip' })).toMatch(/^Plan: Trip\n/);
  });

  it('give the model the goal, the state, the actions and the constraints', () => {
    const wait = { name: 'wait', parameters: [], preconditions: [], effects: [] };
    const context = { goal: 'be home', initialState: { at: 'A' }, availableActions: [wait] };
    const prompt = createPlanGenerationPrompt({ ...context, constraints: ['no trains'] });
    expect(prompt).toContain('Goal: be home');
    expect(prompt).toContain('Initial State:\n  at = "A"');
    expect(prompt).toContain('Available Actions:\nAction: wait\n\nConstraints:\n  - no trains');
    expect(createPlanGenerationPrompt(context)).not.toContain('Constraints:');
  });
});
