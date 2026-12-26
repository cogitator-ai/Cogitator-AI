import { describe, it, expect } from 'vitest';
import type { RunInterrupt, ToolApprovalRequest } from '@cogitator-ai/types';
import {
  DEFAULT_ALWAYS_WORDS,
  DEFAULT_APPROVE_WORDS,
  DEFAULT_DENY_WORDS,
  formatApprovalPrompt,
  formatQuestionPrompt,
  parseApprovalReply,
} from '../approvals';

const words = {
  approveWords: DEFAULT_APPROVE_WORDS,
  denyWords: DEFAULT_DENY_WORDS,
  alwaysWords: DEFAULT_ALWAYS_WORDS,
};

describe('parseApprovalReply', () => {
  it.each([
    ['approve', { approved: true }],
    ['  YES! ', { approved: true }],
    ['Да', { approved: true }],
    ['одобряю.', { approved: true }],
    ['always', { approved: true, remember: true }],
    ['Всегда!', { approved: true, remember: true }],
    ['deny', { approved: false }],
    ['Отклоняю', { approved: false }],
    ['No: too risky', { approved: false, reason: 'too risky' }],
    ['нет, слишком рискованно', { approved: false, reason: 'слишком рискованно' }],
  ])('reads %j as %j', (reply, decision) => {
    expect(parseApprovalReply(reply, words)).toEqual(decision);
  });

  it.each([
    'yes please change the name',
    'yesterday',
    'always ask me first',
    'nobody asked',
    'давай',
    'I approve',
    '   ',
  ])('does not take %j for an answer', (reply) => {
    expect(parseApprovalReply(reply, words)).toBeNull();
  });

  it('knows only the words it is given, the longest first', () => {
    const custom = { approveWords: ['go', 'go ahead', ' '], denyWords: ['stop', 'stop it'] };
    expect(parseApprovalReply('Go ahead', custom)).toEqual({ approved: true });
    expect(parseApprovalReply('stop it now', custom)).toEqual({ approved: false, reason: 'now' });
    expect(parseApprovalReply('yes', custom)).toBeNull();
    expect(parseApprovalReply('always', custom)).toBeNull();
    expect(parseApprovalReply('!', custom)).toBeNull();
  });
});

describe('formatApprovalPrompt', () => {
  const create: ToolApprovalRequest = {
    toolCallId: 'call_1',
    toolName: 'create_tool',
    arguments: { name: 'weather' },
    description: 'Create a new tool',
  };

  it('shows a call with its arguments and the replies it takes', () => {
    const lines = formatApprovalPrompt([create], words).split('\n');
    expect(lines).toEqual([
      'I need your approval before running this action:',
      '',
      expect.stringMatching(/^\*\*create_tool\*\* .* Create a new tool$/),
      '```json',
      '{"name":"weather"}',
      '```',
      '',
      'Reply "approve" or "yes" to allow it, or "deny" or "no" to refuse (you can add a reason after it).',
    ]);
  });

  it('numbers several calls and cuts long arguments between characters', () => {
    const write = { ...create, toolName: 'write_file', arguments: { content: '😀'.repeat(400) } };
    const prompt = formatApprovalPrompt([create, write], words);
    expect(prompt).toContain('these 2 actions');
    expect(prompt).toContain('1. **create_tool**');
    expect(prompt).toContain('2. **write_file**');
    expect(prompt).toContain('to allow them');
    expect(prompt.match(/😀/gu)).toHaveLength(300 - '{"content":"'.length);
    expect(prompt).not.toMatch(/\p{Surrogate}/u);
  });

  it('says why a call asks, and offers "always" with the rule it saves only when there is one', () => {
    const asking = {
      ...create,
      reason: 'The ask rule create_tool(*) asks before the call',
      suggestedRule: 'create_tool(name:weather)',
    };
    const prompt = formatApprovalPrompt([asking, create], words);
    expect(prompt).toContain('Why it asks: The ask rule create_tool(*) asks before the call');
    expect(
      prompt.match(/Always allowing saves the rule `create_tool\(name:weather\)`/g)
    ).toHaveLength(1);
    expect(prompt).toContain('"always" or "всегда" to allow them from now on');

    for (const alwaysWords of [undefined, []]) {
      const without = formatApprovalPrompt([asking], { ...words, alwaysWords });
      expect(without).not.toContain('from now on');
      expect(without).not.toContain('Always allowing');
    }
  });

  it('shows a call whose arguments cannot be written as JSON', () => {
    const args: Record<string, unknown> = {};
    args.self = args;
    expect(formatApprovalPrompt([{ ...create, arguments: args }], words)).toContain(
      '[unserializable arguments]'
    );
  });
});

describe('formatQuestionPrompt', () => {
  const question: RunInterrupt = {
    id: 'q1',
    kind: 'input',
    reason: 'pick',
    message: 'Go ahead?',
    responseSchema: { type: 'string' },
  };

  it.each<[string, Partial<RunInterrupt>, string]>([
    ['free text', {}, 'Go ahead?'],
    ['yes or no', { responseSchema: { type: 'boolean' } }, 'Go ahead? (yes or no)'],
    ['a plan', { kind: 'plan', details: { plan: ' 1. Read \n' } }, '1. Read\n\nGo ahead?'],
    ['an empty plan', { kind: 'plan', details: { plan: ' ' } }, 'Go ahead?'],
    ['a plan of another question', { details: { plan: 'x' } }, 'Go ahead?'],
  ])('asks for %s', (_name, asked, prompt) => {
    expect(formatQuestionPrompt({ ...question, ...asked })).toBe(prompt);
  });
});
