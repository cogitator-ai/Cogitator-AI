import { describe, it, expect } from 'vitest';
import { CogitatorError, ErrorCode } from '@cogitator-ai/types';
import {
  CORS_ALLOWED_HEADERS,
  admitCaller,
  authorizeThreadAccess,
  checkRunLimits,
  describeHttpError,
  errorEnvelope,
  errorHeaders,
  swarmTimeoutWithin,
  workflowOptionsWithin,
  workflowRunFailure,
} from '../contract';

describe('run limits', () => {
  it('holds what a request asks for to the cap, and gives the cap to one that asks for nothing', () => {
    const limits = { swarmTimeout: 60_000, workflowMaxIterations: 20, workflowMaxConcurrency: 2 };

    expect(swarmTimeoutWithin(120_000, limits)).toBe(60_000);
    expect(swarmTimeoutWithin(5_000, limits)).toBe(5_000);
    expect(swarmTimeoutWithin(undefined, limits)).toBe(60_000);
    expect(swarmTimeoutWithin(5_000, undefined)).toBe(5_000);
    expect(workflowOptionsWithin({ maxIterations: 50, signal: 'kept' }, limits)).toEqual({
      maxIterations: 20,
      maxConcurrency: 2,
      signal: 'kept',
    });
    expect(workflowOptionsWithin({ maxConcurrency: 1 }, {})).toEqual({ maxConcurrency: 1 });
  });

  it.each([
    [{ swarmTimeout: 0 }, 'limits.swarmTimeout must be a positive integer'],
    [{ workflowMaxIterations: 2.5 }, 'limits.workflowMaxIterations must be a positive integer'],
    [{ swarmTimeout: 2 ** 31 }, 'limits.swarmTimeout must be at most'],
  ])('refuses %j, which would hold nothing', (limits, message) => {
    expect(() => checkRunLimits(limits)).toThrow(message);
  });

  it('takes limits a server can hold, none included', () => {
    const limits = { swarmTimeout: 2 ** 31 - 1, workflowMaxIterations: undefined };
    expect(checkRunLimits(limits)).toBe(limits);
    expect(checkRunLimits(undefined)).toBeUndefined();
    expect(workflowOptionsWithin({ signal: 'kept' } as object, undefined)).toEqual({
      signal: 'kept',
    });
  });
});

describe('callers and threads', () => {
  it('turns away a caller without a user id only under the deny policy', () => {
    expect(admitCaller(undefined, 'deny')).toMatchObject({ status: 401, code: 'UNAUTHORIZED' });
    expect(admitCaller('ann', 'deny')).toBeUndefined();
    expect(admitCaller(undefined, 'allow')).toBeUndefined();
    expect(admitCaller(undefined, undefined)).toBeUndefined();
  });

  it('refuses a thread the authorizer turns down, and lets requests without one go on', async () => {
    const authorize = (auth: { userId?: string } | undefined, threadId: string) =>
      threadId.startsWith(`${auth?.userId}:`);

    expect(await authorizeThreadAccess(authorize, { userId: 'ann' }, 'bob:1')).toMatchObject({
      status: 403,
      code: 'THREAD_FORBIDDEN',
    });
    expect(await authorizeThreadAccess(authorize, { userId: 'ann' }, 'ann:1')).toBeUndefined();
    expect(await authorizeThreadAccess(authorize, undefined, undefined)).toBeUndefined();
    expect(await authorizeThreadAccess(undefined, undefined, 'bob:1')).toBeUndefined();
  });
});

describe('errors', () => {
  it('answers a Cogitator error with its status, code and whole seconds of Retry-After', () => {
    const error = new CogitatorError({
      message: 'slow down',
      code: ErrorCode.LLM_RATE_LIMITED,
      retryAfter: 1500,
    });

    const described = describeHttpError(error)!;

    expect(described).toEqual({
      status: 429,
      code: 'LLM_RATE_LIMITED',
      message: 'slow down',
      retryAfter: 2,
    });
    expect(errorEnvelope(described)).toEqual({
      error: { message: 'slow down', code: 'LLM_RATE_LIMITED' },
    });
    expect(errorHeaders(described)).toEqual({ 'Retry-After': '2' });
  });

  it.each([
    [409, 409],
    [400, 400],
    [599, 599],
    [200, 500],
    [600, 500],
  ])('answers an error that names the status %d with %d', (statusCode, status) => {
    const error = new CogitatorError({ message: 'x', code: ErrorCode.INTERNAL_ERROR, statusCode });
    expect(describeHttpError(error)?.status).toBe(status);
  });

  it.each([0, -5, Number.POSITIVE_INFINITY, undefined])(
    'asks for no wait when the error names %s ms',
    (retryAfter) => {
      const error = new CogitatorError({
        message: 'x',
        code: ErrorCode.LLM_RATE_LIMITED,
        retryAfter,
      });
      const described = describeHttpError(error)!;
      expect(errorHeaders(described)).toEqual({});
      expect(described).not.toHaveProperty('retryAfter');
    }
  );

  it('answers a swarm that ran out of time with 504 RUN_TIMEOUT, and keeps other errors to itself', () => {
    const timeout = Object.assign(new Error("Swarm 'team' timed out after 10ms"), {
      name: 'SwarmTimeoutError',
    });

    expect(describeHttpError(timeout)).toMatchObject({ status: 504, code: 'RUN_TIMEOUT' });
    expect(describeHttpError(new Error('database password is hunter2'))).toBeUndefined();
  });
});

describe('workflowRunFailure', () => {
  const described = { status: 500, code: 'INTERNAL_ERROR', message: 'Internal server error' };

  it('answers a failed run with the checkpoint it saved', () => {
    expect(errorEnvelope(workflowRunFailure(described, 'cp_1'))).toEqual({
      error: { message: 'Internal server error', code: 'INTERNAL_ERROR', checkpointId: 'cp_1' },
    });
  });

  it('answers a failed run without a checkpoint as any other error', () => {
    expect(workflowRunFailure(described, undefined)).toBe(described);
    expect(errorEnvelope(workflowRunFailure(described, undefined))).toEqual({
      error: { message: 'Internal server error', code: 'INTERNAL_ERROR' },
    });
  });
});

describe('CORS_ALLOWED_HEADERS', () => {
  it('lets a browser send every header a client of the API sends, Last-Event-ID included', () => {
    expect(CORS_ALLOWED_HEADERS).toEqual([
      'Content-Type',
      'Authorization',
      'X-Request-ID',
      'Last-Event-ID',
    ]);
  });
});
