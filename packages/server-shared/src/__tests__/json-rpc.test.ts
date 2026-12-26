import { describe, it, expect } from 'vitest';
import {
  JSON_RPC_ERROR_CODES,
  JsonRpcParseError,
  createErrorResponse,
  createSuccessResponse,
  isValidRequest,
  parseJsonRpcRequest,
} from '../json-rpc';

describe('isValidRequest', () => {
  it.each([
    ['a numeric id', { jsonrpc: '2.0', method: 'test', id: 1 }],
    ['a string id and params', { jsonrpc: '2.0', method: 'test', params: { a: 1 }, id: 'abc' }],
    ['a null id', { jsonrpc: '2.0', method: 'test', id: null }],
    ['no id, a notification', { jsonrpc: '2.0', method: 'test' }],
  ])('accepts %s', (_name, request) => {
    expect(isValidRequest(request)).toBe(true);
  });

  it.each([
    ['no version', { method: 'test', id: 1 }],
    ['a wrong version', { jsonrpc: '1.0', method: 'test', id: 1 }],
    ['no method', { jsonrpc: '2.0', id: 1 }],
    ['a method that is not a string', { jsonrpc: '2.0', method: 123, id: 1 }],
    ['an object for an id', { jsonrpc: '2.0', method: 'test', id: { $ne: null } }],
    ['a boolean id', { jsonrpc: '2.0', method: 'test', id: true }],
    ['null', null],
    ['a string', 'string'],
    [
      'an array that carries the fields of a request',
      Object.assign([], { jsonrpc: '2.0', method: 'test', id: 1 }),
    ],
  ])('refuses %s', (_name, request) => {
    expect(isValidRequest(request)).toBe(false);
  });
});

describe('parseJsonRpcRequest', () => {
  it('reads a request and a batch as sent', () => {
    const first = { jsonrpc: '2.0', method: 'message/send', params: { message: 'hi' }, id: 1 };
    const second = { jsonrpc: '2.0', method: 'tasks/get', id: 2 };
    expect(parseJsonRpcRequest(first)).toEqual(first);
    expect(parseJsonRpcRequest([first, second])).toEqual([first, second]);
  });

  it.each([
    ['null', null],
    ['text', 'not json'],
    ['an object that is no request', { foo: 'bar' }],
    ['an empty batch', []],
    [
      'a batch with one invalid request',
      [{ jsonrpc: '2.0', method: 'ok', id: 1 }, { invalid: true }],
    ],
  ])('refuses %s with invalidRequest', (_name, body) => {
    let thrown: unknown;
    try {
      parseJsonRpcRequest(body);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(JsonRpcParseError);
    expect(thrown).toMatchObject({ code: JSON_RPC_ERROR_CODES.invalidRequest });
  });
});

describe('responses', () => {
  it('use the error codes JSON-RPC 2.0 reserves', () => {
    expect(JSON_RPC_ERROR_CODES).toEqual({
      parseError: -32700,
      invalidRequest: -32600,
      methodNotFound: -32601,
      invalidParams: -32602,
      internalError: -32603,
    });
  });

  it('carry the version, the id and either a result or an error', () => {
    expect(createSuccessResponse('abc', { data: 'test' })).toEqual({
      jsonrpc: '2.0',
      result: { data: 'test' },
      id: 'abc',
    });
    const error = { code: -32001, message: 'Task not found', data: { taskId: 'task_123' } };
    expect(createErrorResponse(null, error)).toEqual({ jsonrpc: '2.0', error, id: null });
  });
});
