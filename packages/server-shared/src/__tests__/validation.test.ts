import { describe, it, expect } from 'vitest';
import {
  MAX_RUN_TIMEOUT_MS,
  parseResumeRequest,
  parseRunRequest,
  runRequestRunOptions,
  parseSwarmRunRequest,
} from '../index';
import { parseDecision } from '../validation';

describe('parseRunRequest', () => {
  it.each([
    ['an empty input', { input: '' }, 'Field "input" must not be blank'],
    ['a whitespace-only input', { input: ' \t\n ' }, 'Field "input" must not be blank'],
    ['a missing input', {}, 'Missing required field: input'],
    ['a null input', { input: null }, 'Missing required field: input'],
    ['no body', undefined, 'Missing required field: input'],
    ['a numeric input', { input: 42 }, 'Field "input" must be a string'],
    ['an array context', { input: 'hi', context: [] }, 'Field "context" must be an object'],
    [
      'a numeric threadId',
      { input: 'hi', threadId: 7 },
      'Field "threadId" must be a non-empty string',
    ],
    [
      'a blank threadId',
      { input: 'hi', threadId: '  ' },
      'Field "threadId" must be a non-empty string',
    ],
  ])('refuses %s', (_name, body, message) => {
    expect(parseRunRequest(body)).toEqual({ ok: false, message });
  });

  it('keeps the input as sent, surrounding whitespace included', () => {
    expect(
      parseRunRequest(
        { input: '  hi  ', context: { a: 1 }, threadId: 't-1' },
        { acceptContext: ['a'] }
      )
    ).toEqual({
      ok: true,
      value: { input: '  hi  ', context: { a: 1 }, threadId: 't-1' },
    });
  });

  it('leaves out optional fields that were not sent', () => {
    expect(parseRunRequest({ input: 'hi' })).toEqual({ ok: true, value: { input: 'hi' } });
  });
});

describe('parseSwarmRunRequest', () => {
  it('refuses a whitespace-only input before looking at the timeout', () => {
    expect(parseSwarmRunRequest({ input: '   ', timeout: 1000 })).toEqual({
      ok: false,
      message: 'Field "input" must not be blank',
    });
  });

  it.each([0, -1, Number.NaN, '5'])('refuses the timeout %j', (timeout) => {
    expect(parseSwarmRunRequest({ input: 'go', timeout })).toEqual({
      ok: false,
      message: 'Field "timeout" must be a positive number',
    });
  });

  it('accepts the longest timeout a timer can hold', () => {
    expect(parseSwarmRunRequest({ input: 'go', timeout: MAX_RUN_TIMEOUT_MS })).toEqual({
      ok: true,
      value: { input: 'go', timeout: MAX_RUN_TIMEOUT_MS },
    });
  });

  it('refuses a timeout a timer would overflow and fire at once', () => {
    expect(parseSwarmRunRequest({ input: 'go', timeout: MAX_RUN_TIMEOUT_MS + 1 })).toEqual({
      ok: false,
      message: `Field "timeout" must be at most ${MAX_RUN_TIMEOUT_MS} ms`,
    });
  });
});

describe('double-texting and interrupt answers in requests', () => {
  it('reads a multitask strategy and refuses an unknown one', () => {
    const parsed = parseRunRequest({ input: 'hi', multitaskStrategy: 'rollback' });
    expect(parsed).toEqual({ ok: true, value: { input: 'hi', multitaskStrategy: 'rollback' } });
    expect(parsed.ok && runRequestRunOptions(parsed.value)).toEqual({
      multitaskStrategy: 'rollback',
    });
    expect(runRequestRunOptions({})).toEqual({});
    expect(parseRunRequest({ input: 'hi', multitaskStrategy: 'later' })).toEqual({
      ok: false,
      message: 'Field "multitaskStrategy" must be one of enqueue, reject, interrupt, rollback',
    });
  });

  it('reads the answers of a resume and refuses answers that are not an object', () => {
    expect(parseResumeRequest({ threadId: 't', responses: { 'c1#0': { ok: true } } })).toEqual({
      ok: true,
      value: { threadId: 't', responses: { 'c1#0': { ok: true } } },
    });
    expect(parseResumeRequest({ threadId: 't', responses: ['yes'] })).toEqual({
      ok: false,
      message: 'Field "responses" must be an object',
    });
  });
});

describe('approval decisions in a resume', () => {
  const shape =
    '{ approved: boolean, reason?: string, updatedArguments?: object, remember?: boolean | { rule?: string, layer?: session | local | project | user } }';

  it('reads changed arguments and an "always allow" of an approval', () => {
    expect(
      parseResumeRequest({
        threadId: 't',
        decisions: {
          c1: { approved: true, updatedArguments: { path: 'a.txt' }, remember: true },
          c2: { approved: true, remember: { rule: 'run_command(npm test *)', layer: 'local' } },
          c3: { approved: true, remember: {} },
        },
        defaultDecision: { approved: true, remember: false },
      })
    ).toEqual({
      ok: true,
      value: {
        threadId: 't',
        decisions: {
          c1: { approved: true, updatedArguments: { path: 'a.txt' }, remember: true },
          c2: { approved: true, remember: { rule: 'run_command(npm test *)', layer: 'local' } },
          c3: { approved: true, remember: {} },
        },
        defaultDecision: { approved: true, remember: false },
      },
    });
  });

  it('keeps only the reason of a refusal, and of an approval neither the reason nor unknown fields', () => {
    expect(parseDecision({ approved: false, reason: 'no', remember: true })).toEqual({
      approved: false,
      reason: 'no',
    });
    expect(
      parseDecision({ approved: false, updatedArguments: { path: 'a.txt' }, extra: 1 })
    ).toEqual({ approved: false });
    expect(
      parseDecision({ approved: true, reason: 'ok', remember: { layer: 'user', origin: '/x' } })
    ).toEqual({ approved: true, remember: { layer: 'user' } });
  });

  it('refuses arguments that are not an object and an "always allow" of the wrong shape', () => {
    for (const decision of [
      { approved: true, updatedArguments: ['a.txt'] },
      { approved: true, updatedArguments: null },
      { approved: true, updatedArguments: 'a.txt' },
      { approved: true, remember: 'yes' },
      { approved: true, remember: { rule: 42 } },
      { approved: true, remember: { layer: 'managed' } },
      { approved: false, remember: [] },
    ]) {
      expect(parseDecision(decision)).toBeUndefined();
      expect(parseResumeRequest({ threadId: 't', decisions: { c1: decision } })).toEqual({
        ok: false,
        message: `Each entry of "decisions" must be ${shape}`,
      });
      expect(parseResumeRequest({ threadId: 't', defaultDecision: decision })).toEqual({
        ok: false,
        message: `Field "defaultDecision" must be ${shape}`,
      });
    }
  });
});

describe('parseSwarmRunRequest and multitaskStrategy', () => {
  it('reads a swarm body without its multitaskStrategy, whatever it holds', () => {
    expect(parseSwarmRunRequest({ input: 'hi', multitaskStrategy: 'later', timeout: 5 })).toEqual({
      ok: true,
      value: { input: 'hi', timeout: 5 },
    });
  });
});
