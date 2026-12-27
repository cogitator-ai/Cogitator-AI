import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ErrorCode, type InterruptRequest, type RunInterrupt } from '@cogitator-ai/types';
import {
  answerInterrupts,
  approvalInterrupt,
  InterruptSchemas,
  ToolInterruptSignal,
  toolInterrupter,
} from '../cogitator/interrupts';

const NOON = Date.parse('2026-01-01T12:00:00.000Z');

const approval = approvalInterrupt({
  toolCallId: 'pay',
  toolName: 'pay',
  arguments: { amount: 1 },
  description: 'Pays',
});

function question(changes: Partial<RunInterrupt> = {}): RunInterrupt {
  return { id: 'ask#0', kind: 'input', reason: 'pick', message: 'Which one?', ...changes };
}

const thrownBy = (work: () => unknown): unknown => {
  try {
    work();
  } catch (error) {
    return error;
  }
  throw new Error('It threw nothing');
};

describe('the answer to an approval', () => {
  const decide = (response: unknown) =>
    answerInterrupts([approval], { pay: response }, NOON).decisions.pay;

  it('approves with the changed arguments and what to remember', () => {
    expect(
      decide({ approved: true, updatedArguments: { amount: 2 }, remember: { layer: 'session' } })
    ).toEqual({ approved: true, updatedArguments: { amount: 2 }, remember: { layer: 'session' } });
    expect(decide({ approved: true, remember: false })).toEqual({ approved: true });
  });

  it('declines without arguments to run it with, whatever else it says', () => {
    expect(
      decide({ approved: false, updatedArguments: { amount: 2 }, remember: true, reason: 'no' })
    ).toEqual({ approved: false, reason: 'no' });
    expect(decide({ approved: false })).toEqual({ approved: false });
  });

  it.each([
    ['nothing in it', {}],
    ['a text for approved', { approved: 'true' }],
    ['a field it does not know', { approved: true, aproved: false }],
  ])('is refused when it is %s', (_name, response) => {
    expect(thrownBy(() => decide(response))).toMatchObject({
      code: ErrorCode.INTERRUPT_ANSWER_INVALID,
    });
  });
});

describe('the answers to a paused run', () => {
  it('fill in the question answered and leave the others and the given list as they were', () => {
    const given = [approval, question(), question({ id: 'ask#1' })];
    const result = answerInterrupts(given, { 'ask#1': 'the second', 'ask#0': undefined }, NOON);

    expect(result.answered.map((entry) => entry.id)).toEqual(['ask#1']);
    expect(result.interrupts).toEqual([
      approval,
      question(),
      question({ id: 'ask#1', response: 'the second' }),
    ]);
    expect(result.decisions).toEqual({});
    expect(given[2]).not.toHaveProperty('response');
  });

  it('keep an answer that is false, zero or null', () => {
    for (const response of [false, 0, null, '']) {
      expect(answerInterrupts([question()], { 'ask#0': response }, NOON).answered).toEqual([
        question({ response }),
      ]);
    }
  });

  it.each([
    [
      'a question at the moment it expires',
      question({ expiresAt: '2026-01-01T12:00:00.000Z' }),
      ErrorCode.INTERRUPT_EXPIRED,
    ],
    [
      'a question whose schema cannot be read',
      question({ responseSchema: { type: 'no such type' } }),
      ErrorCode.INTERRUPT_ANSWER_INVALID,
    ],
  ])('are refused for %s', (_name, entry, code) => {
    expect(thrownBy(() => answerInterrupts([entry], { 'ask#0': 'late' }, NOON))).toMatchObject({
      code,
    });
  });

  it('are taken until the last moment before a question expires', () => {
    const entry = question({ expiresAt: '2026-01-01T12:00:00.001Z' });
    expect(answerInterrupts([entry], { 'ask#0': 'in time' }, NOON).answered).toHaveLength(1);
  });
});

describe('a question of a tool', () => {
  const call = { id: 'ask', name: 'pick', arguments: {} };
  const asked = async (request: InterruptRequest, kept: RunInterrupt[] = []) => {
    const outcome = await toolInterrupter(
      call,
      kept
    )(request).then(
      () => undefined,
      (error: unknown) => error
    );
    return outcome instanceof ToolInterruptSignal ? outcome.interrupt : outcome;
  };
  const request = { reason: 'pick', message: 'Which one?' };

  it('keeps its schema and details as they were when it was asked', async () => {
    const details = { choices: ['a'] };
    const responseSchema = { type: 'string', enum: ['a'] };
    const interrupt = await asked({ ...request, details, responseSchema });
    details.choices.push('b');
    responseSchema.enum.push('b');

    expect(interrupt).toEqual({
      ...question(),
      toolCallId: 'ask',
      toolName: 'pick',
      details: { choices: ['a'] },
      responseSchema: { type: 'string', enum: ['a'] },
    });
  });

  it.each([
    ['an end that is no time', { ...request, expiresAt: 'soon' }],
    ['a blank reason', { ...request, reason: ' ' }],
    ['a blank message', { ...request, message: '' }],
  ])('is refused with %s', async (_name, bad) => {
    expect(await asked(bad)).toMatchObject({ code: ErrorCode.VALIDATION_ERROR });
  });

  it('is a plan only when the tool says so', async () => {
    expect(await asked({ ...request, kind: 'plan' })).toMatchObject({ kind: 'plan' });
    expect(await asked({ ...request, kind: 'input' })).toMatchObject({ kind: 'input' });
  });

  it('asked again keeps when it expires, and drops an answer its schema refuses', async () => {
    const expiresAt = '2026-01-01T12:00:00.000Z';
    const responseSchema = z.number().min(5);
    const kept = question({ expiresAt, response: 1 });
    const again = await asked({ ...request, responseSchema, expiresAt: NOON + 1 }, [kept]);

    expect(again).toEqual(question({ expiresAt }));
    expect(kept.response).toBe(1);
  });
});

describe('the schemas of questions', () => {
  it('are kept for the last thousand, one asked again counted as new', () => {
    const schemas = new InterruptSchemas();
    for (let index = 0; index < 1000; index++) schemas.remember('run', `q${index}`, z.string());
    schemas.remember('run', 'q0', z.number());
    schemas.remember('run', 'one more', z.string());

    expect(schemas.size).toBe(1000);
    expect(schemas.get('run', 'q0')).toBeInstanceOf(z.ZodNumber);
    expect(schemas.get('run', 'q1')).toBeUndefined();
    expect(schemas.get('run', 'q2')).toBeDefined();
  });

  it('are forgotten for one run, not for one whose id starts the same', () => {
    const schemas = new InterruptSchemas();
    schemas.remember('run', 'q', z.string());
    schemas.remember('run2', 'q', z.string());
    schemas.forgetRun('run');

    expect(schemas.get('run', 'q')).toBeUndefined();
    expect(schemas.get('run2', 'q')).toBeDefined();
  });
});
