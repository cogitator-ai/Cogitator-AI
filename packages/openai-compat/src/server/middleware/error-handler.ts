/**
 * Error Handler Middleware
 *
 * Formats errors in OpenAI-compatible format.
 */

import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import type { OpenAIError } from '../../types/openai-types';

/**
 * OpenAI-compatible error response
 */
export function formatOpenAIError(
  code: string,
  message: string,
  type = 'invalid_request_error',
  param?: string
): OpenAIError {
  return {
    error: {
      message,
      type,
      param,
      code,
    },
  };
}

const CLIENT_ERROR_CODES: Record<number, string> = {
  401: 'invalid_api_key',
  403: 'permission_denied',
  404: 'not_found',
  429: 'rate_limit_exceeded',
};

/**
 * Error handler for Fastify
 */
export function errorHandler(error: FastifyError, request: FastifyRequest, reply: FastifyReply) {
  request.log.error(error);

  const statusCode = error.statusCode ?? 500;
  if (statusCode >= 500) {
    return reply
      .status(statusCode)
      .send(formatOpenAIError('internal_error', 'Internal server error', 'server_error'));
  }

  const errorType = statusCode === 429 ? 'rate_limit_error' : 'invalid_request_error';
  const errorCode = CLIENT_ERROR_CODES[statusCode] ?? 'invalid_request';

  return reply.status(statusCode).send(formatOpenAIError(errorCode, error.message, errorType));
}

/**
 * Not found handler for Fastify
 */
export function notFoundHandler(request: FastifyRequest, reply: FastifyReply) {
  return reply
    .status(404)
    .send(
      formatOpenAIError(
        'not_found',
        `The requested resource ${request.url} was not found`,
        'invalid_request_error'
      )
    );
}
