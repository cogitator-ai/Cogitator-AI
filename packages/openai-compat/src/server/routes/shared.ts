import type { FastifyReply } from 'fastify';
import type { CreateMessageRequest } from '../../types/openai-types';
import { formatOpenAIError } from '../middleware/error-handler';

export { paginate } from '../../client/pagination';

export const MAX_LIST_LIMIT = 100;
export const DEFAULT_LIST_LIMIT = 20;

export interface ListLimitBounds {
  max: number;
  fallback: number;
}

/** `GET /v1/files` returns up to 10 000 files per page and all of them by default, as OpenAI does */
export const FILE_LIST_LIMIT: ListLimitBounds = { max: 10_000, fallback: 10_000 };

export function sendNotFound(reply: FastifyReply, resource: string, id: string) {
  return reply
    .status(404)
    .send(formatOpenAIError('not_found', `No ${resource} found with id '${id}'`));
}

export function sendInvalidRequest(reply: FastifyReply, message: string, param?: string) {
  return reply
    .status(400)
    .send(formatOpenAIError('invalid_request', message, 'invalid_request_error', param));
}

/**
 * Parse a `limit` query value (query strings arrive as strings). Returns
 * null when the value is not an integer between 1 and `bounds.max`.
 */
export function parseLimit(
  value: unknown,
  bounds: ListLimitBounds = { max: MAX_LIST_LIMIT, fallback: DEFAULT_LIST_LIMIT }
): number | null {
  if (value === undefined || value === '') return bounds.fallback;
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > bounds.max) return null;
  return parsed;
}

export function parseOrder(value: unknown): 'asc' | 'desc' | null {
  if (value === undefined || value === '') return 'desc';
  return value === 'asc' || value === 'desc' ? value : null;
}

/** What is wrong with a message to add to a thread, null when nothing is. */
export function messageProblem(message: Partial<CreateMessageRequest> | undefined): string | null {
  if (!message || (message.role !== 'user' && message.role !== 'assistant')) {
    return "role must be 'user' or 'assistant'";
  }
  if (typeof message.content !== 'string' && !Array.isArray(message.content)) {
    return 'content must be a string or an array of content parts';
  }
  return null;
}

/** What is wrong with the first bad one of the messages to add to a thread. */
export function messagesProblem(messages: unknown): string | null {
  if (!Array.isArray(messages)) return 'messages must be an array';
  for (const message of messages as (Partial<CreateMessageRequest> | undefined)[]) {
    const problem = messageProblem(message);
    if (problem) return problem;
  }
  return null;
}
