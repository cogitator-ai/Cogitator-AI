import { describe, it, expect } from 'vitest';
import { JsonRpcParseError } from '@cogitator-ai/server-shared';
import * as errors from '../errors';
import { A2AError, clientErrorMessage, clientJsonRpcError, v1ErrorCode } from '../errors';
import type { JsonRpcError } from '../json-rpc';
import { jsonRpcErrorFromRest, toRestError, toV1JsonRpcError } from '../v1/errors';
import type { V1ErrorDetail } from '../v1/types';

const ERROR_INFO = 'type.googleapis.com/google.rpc.ErrorInfo';

describe('A2A errors on the wire', () => {
  const cases: [() => JsonRpcError, JsonRpcError][] = [
    [() => errors.parseError(), { code: -32700, message: 'Parse error' }],
    [() => errors.parseError('bad json'), { code: -32700, message: 'Parse error: bad json' }],
    [() => errors.invalidRequest(), { code: -32600, message: 'Invalid request' }],
    [() => errors.invalidRequest('no'), { code: -32600, message: 'Invalid request: no' }],
    [
      () => errors.methodNotFound('x/y'),
      { code: -32601, message: 'Method not found: x/y', data: { method: 'x/y' } },
    ],
    [() => errors.invalidParams('no id'), { code: -32602, message: 'Invalid params: no id' }],
    [() => errors.internalError(), { code: -32603, message: 'Internal error' }],
    [() => errors.internalError('crash'), { code: -32603, message: 'Internal error: crash' }],
    [() => errors.unauthorized(), { code: -32000, message: 'Unauthorized' }],
    [
      () => errors.taskNotFound('t1'),
      { code: -32001, message: 'Task not found: t1', data: { taskId: 't1' } },
    ],
    [
      () => errors.taskNotCancelable('t1'),
      { code: -32002, message: 'Task cannot be canceled: t1', data: { taskId: 't1' } },
    ],
    [
      () => errors.pushNotificationsNotSupported(),
      { code: -32003, message: 'Push Notification is not supported' },
    ],
    [
      () => errors.unsupportedOperation('m'),
      { code: -32004, message: 'Unsupported operation: m', data: { method: 'm' } },
    ],
    [
      () => errors.contentTypeNotSupported('image/raw'),
      {
        code: -32005,
        message: 'Content type not supported: image/raw',
        data: { contentType: 'image/raw' },
      },
    ],
    [
      () => errors.invalidAgentResponse('no output'),
      { code: -32006, message: 'Invalid agent response: no output' },
    ],
    [
      () => errors.authenticatedExtendedCardNotConfigured(),
      { code: -32007, message: 'Authenticated Extended Card not configured' },
    ],
    [
      () => errors.agentNotFound('ghost'),
      { code: -32602, message: 'Agent not found: ghost', data: { agentName: 'ghost' } },
    ],
    [
      () => errors.taskNotContinuable('t1', 'completed'),
      {
        code: -32600,
        message: "Task t1 cannot take a message in state 'completed'",
        data: { taskId: 't1', state: 'completed' },
      },
    ],
  ];

  it.each(cases.map(([make, wire]) => [wire, make] as const))('%j', (wire, make) => {
    expect(make()).toEqual(wire);
  });

  it('gives the errors whose meaning got its own code in 1.0 that code there', () => {
    expect(v1ErrorCode(errors.taskNotContinuable('t1', 'completed'))).toBe(-32004);
    expect(v1ErrorCode(errors.pushNotificationConfigNotFound('t1', 'c1'))).toBe(-32001);
    expect(v1ErrorCode(errors.taskNotFound('t1'))).toBe(-32001);
  });

  it('throws as an Error with the code and message of the wire error', () => {
    const error = new A2AError(errors.taskNotFound('t1'));

    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ name: 'A2AError', code: -32001, message: 'Task not found: t1' });
    expect(
      new A2AError(errors.invalidParams('x'), { fieldViolations: [] }).fieldViolations
    ).toBeUndefined();
  });

  it('reports a body that is not JSON-RPC as a parse error or an invalid request', () => {
    expect(clientJsonRpcError(new JsonRpcParseError('no method', -32600), 'x').code).toBe(-32600);
    expect(clientJsonRpcError(new JsonRpcParseError('bad', -32700), 'x').code).toBe(-32700);
    expect(clientErrorMessage(new JsonRpcParseError('bad', -32700), 'x')).toBe('bad');
  });
});

describe('A2A 1.0 error details', () => {
  it('write metadata values as strings', () => {
    const error = new A2AError({
      code: -32004,
      message: 'm',
      data: { text: 'a', list: ['a', 'b'], mixed: ['a', 1], count: 2, gone: undefined },
    });

    expect(toV1JsonRpcError(error, 'x').data).toEqual([
      {
        '@type': ERROR_INFO,
        reason: 'UNSUPPORTED_OPERATION',
        domain: 'a2a-protocol.org',
        metadata: { text: 'a', list: 'a,b', mixed: '["a",1]', count: '2' },
      },
    ]);
    expect(toV1JsonRpcError(new A2AError(errors.invalidParams('x')), 'x').data).toEqual([
      { '@type': ERROR_INFO, reason: 'INVALID_PARAMS', domain: 'a2a-protocol.org' },
    ]);
  });

  it('answer a code of an extension as an internal error of the server', () => {
    const { status, body } = toRestError(new A2AError({ code: -31999, message: 'odd' }), 'x');

    expect(status).toBe(500);
    expect(body.error).toMatchObject({ code: 500, status: 'INTERNAL', message: 'odd' });
  });
});

describe('errors a client reads from an HTTP+JSON response', () => {
  const info = (reason: string): V1ErrorDetail => ({
    '@type': ERROR_INFO,
    reason,
    domain: 'a2a-protocol.org',
  });

  it('take the code of the reason, before the one the HTTP status stands for', () => {
    const details = [info('TASK_NOT_CANCELABLE')];

    expect(jsonRpcErrorFromRest(400, { error: { message: 'no', details } })).toEqual({
      code: -32002,
      message: 'no',
      data: details,
    });
  });

  it.each([
    [401, -32000],
    [404, -32001],
    [400, -32602],
    [499, -32602],
    [500, -32603],
    [503, -32603],
  ])('read HTTP %s without a known reason as %s', (status, code) => {
    expect(jsonRpcErrorFromRest(status, { error: {} })).toEqual({
      code,
      message: `HTTP ${status}`,
    });
    expect(jsonRpcErrorFromRest(status, { error: { details: [info('NEW_REASON')] } })?.code).toBe(
      code
    );
  });

  it.each([[undefined], ['oops'], [[]], [{}], [{ error: 'oops' }]])(
    'are none for a body like %j',
    (body) => {
      expect(jsonRpcErrorFromRest(500, body)).toBeUndefined();
    }
  );
});
