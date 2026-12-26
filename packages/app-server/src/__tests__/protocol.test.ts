import { describe, expect, it } from 'vitest';
import {
  APP_SERVER_ERROR_CODES,
  APP_SERVER_METHODS,
  APP_SERVER_NOTIFICATIONS,
  APP_SERVER_SCHEMAS,
  APP_SERVER_SERVER_REQUESTS,
  InitializeParamsSchema,
  ReviewOutputSchema,
  ReviewStartParamsSchema,
  ThreadListParamsSchema,
  TurnStartParamsSchema,
  TurnSteerParamsSchema,
  UserInputSchema,
} from '../protocol/index';

describe('app-server protocol', () => {
  it('keeps _meta and drops keys it does not know', () => {
    const parsed = TurnStartParamsSchema.parse({
      threadId: 't',
      input: [{ type: 'text', text: 'hi', _meta: { from: 'ui' } }],
      _meta: { trace: 'x' },
      later: true,
    });
    expect(parsed).toEqual({
      threadId: 't',
      input: [{ type: 'text', text: 'hi', _meta: { from: 'ui' } }],
      _meta: { trace: 'x' },
    });
  });

  it.each([
    ['an image without a source', UserInputSchema, { type: 'image' }],
    ['an input of an unknown type', UserInputSchema, { type: 'audio', url: 'x' }],
    ['a turn with empty input', TurnStartParamsSchema, { threadId: 't', input: [] }],
    [
      'a steer with an unknown delivery',
      TurnSteerParamsSchema,
      {
        threadId: 't',
        expectedTurnId: 'u',
        input: [{ type: 'text', text: 'x' }],
        delivery: 'later',
      },
    ],
    [
      'a review of a branch without its name',
      ReviewStartParamsSchema,
      { threadId: 't', target: { type: 'baseBranch' } },
    ],
    [
      'a commit git would read as an option',
      ReviewStartParamsSchema,
      { threadId: 't', target: { type: 'commit', sha: '--output=x' } },
    ],
    [
      'a branch git would read as an option',
      ReviewStartParamsSchema,
      { threadId: 't', target: { type: 'baseBranch', branch: '-b' } },
    ],
    [
      'a finding of a priority past the last',
      ReviewOutputSchema,
      {
        findings: [{ title: 't', body: 'b', priority: 4, confidence: 0.5 }],
        overallCorrectness: 'correct',
        overallExplanation: 'x',
      },
    ],
    ['an empty page of threads', ThreadListParamsSchema, { limit: 0 }],
    [
      'initialize without a protocol version',
      InitializeParamsSchema,
      { clientInfo: { name: 'x' } },
    ],
  ])('refuses %s', (_, schema, value) => {
    expect(schema.safeParse(value).success).toBe(false);
  });

  it('names every schema the methods and notifications use', () => {
    const named = new Set(APP_SERVER_SCHEMAS.map(([, schema]) => schema));
    for (const entry of [
      ...Object.values(APP_SERVER_METHODS),
      ...Object.values(APP_SERVER_SERVER_REQUESTS),
    ]) {
      expect(named.has(entry.params)).toBe(true);
      expect(named.has(entry.result)).toBe(true);
    }
    for (const schema of Object.values(APP_SERVER_NOTIFICATIONS)) {
      expect(named.has(schema)).toBe(true);
    }
    const names = APP_SERVER_SCHEMAS.map(([name]) => name);
    expect(new Set(names).size).toBe(names.length);
  });

  it('keeps the error codes of the plan', () => {
    expect(APP_SERVER_ERROR_CODES).toMatchObject({
      invalidParams: -32602,
      notFound: -32002,
      notInitialized: -32010,
      alreadyInitialized: -32011,
      threadBusy: -32020,
      turnNotActive: -32021,
      threadPaused: -32022,
      threadArchived: -32023,
      runtimeError: -32030,
    });
  });
});
