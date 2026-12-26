import { describe, it, expect } from 'vitest';
import * as serverShared from '@cogitator-ai/server-shared';
import {
  isValidRequest,
  parseJsonRpcRequest,
  createSuccessResponse,
  createErrorResponse,
  JsonRpcParseError,
} from '../index';

describe('JSON-RPC re-export', () => {
  it('keeps the helpers that moved to server-shared importable from here', () => {
    expect(isValidRequest).toBe(serverShared.isValidRequest);
    expect(parseJsonRpcRequest).toBe(serverShared.parseJsonRpcRequest);
    expect(createSuccessResponse).toBe(serverShared.createSuccessResponse);
    expect(createErrorResponse).toBe(serverShared.createErrorResponse);
    expect(JsonRpcParseError).toBe(serverShared.JsonRpcParseError);
  });
});
