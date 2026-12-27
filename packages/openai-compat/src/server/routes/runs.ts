/**
 * Runs API Routes
 *
 * Implements OpenAI Runs API endpoints.
 */

import {
  encodeHeartbeat,
  resolveSseHeartbeatMs,
  startHeartbeat,
} from '@cogitator-ai/server-shared';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { OpenAIAdapter } from '../../client/openai-adapter';
import { InvalidRequestError } from '../../client/errors';
import type {
  CreateMessageRequest,
  CreateRunRequest,
  ListResponse,
  Run,
  RunStep,
  SubmitToolOutputsRequest,
} from '../../types/openai-types';
import {
  messagesProblem,
  paginate,
  parseLimit,
  parseOrder,
  sendInvalidRequest,
  sendNotFound,
} from './shared';

export interface RunRouteOptions {
  /** How often an open run stream writes a heartbeat comment; `0` for never. Default: 5000 */
  heartbeatMs?: number;
}

export function registerRunRoutes(
  fastify: FastifyInstance,
  adapter: OpenAIAdapter,
  options: RunRouteOptions = {}
) {
  const heartbeatMs = resolveSseHeartbeatMs(options.heartbeatMs);
  fastify.post<{ Params: { thread_id: string }; Body: CreateRunRequest }>(
    '/v1/threads/:thread_id/runs',
    async (request, reply) => {
      const owner = request.apiKeyOwner;
      const thread = await adapter.getThread(request.params.thread_id, owner);
      if (!thread) {
        return sendNotFound(reply, 'thread', request.params.thread_id);
      }
      if (!request.body?.assistant_id) {
        return sendInvalidRequest(reply, 'assistant_id is required', 'assistant_id');
      }
      const problem = messagesProblem(request.body.additional_messages ?? []);
      if (problem) return sendInvalidRequest(reply, problem, 'additional_messages');

      let run: Run;
      try {
        run = await adapter.createRun(request.params.thread_id, request.body, owner);
      } catch (error) {
        return sendRequestError(reply, error);
      }

      if (request.body.stream) {
        return streamRun(reply, adapter, run.id, 0, heartbeatMs);
      }
      return reply.status(201).send(run);
    }
  );

  fastify.post<{
    Body: CreateRunRequest & {
      thread?: { messages?: CreateMessageRequest[]; metadata?: Record<string, string> };
    };
  }>('/v1/threads/runs', async (request, reply) => {
    if (!request.body?.assistant_id) {
      return sendInvalidRequest(reply, 'assistant_id is required', 'assistant_id');
    }
    if (!(await adapter.getAssistant(request.body.assistant_id))) {
      return sendInvalidRequest(reply, `Assistant ${request.body.assistant_id} not found`);
    }
    const messages = request.body.thread?.messages ?? [];
    const problem = messagesProblem(messages);
    if (problem) return sendInvalidRequest(reply, problem, 'thread.messages');
    const moreProblem = messagesProblem(request.body.additional_messages ?? []);
    if (moreProblem) return sendInvalidRequest(reply, moreProblem, 'additional_messages');

    const owner = request.apiKeyOwner;
    const thread = await adapter.createThread(request.body.thread?.metadata, owner);

    let run: Run;
    try {
      for (const msg of messages) {
        await adapter.addMessage(thread.id, msg, owner);
      }
      run = await adapter.createRun(thread.id, request.body, owner);
    } catch (error) {
      await adapter.deleteThread(thread.id, owner);
      return sendRequestError(reply, error);
    }

    if (request.body.stream) {
      return streamRun(reply, adapter, run.id, 0, heartbeatMs);
    }
    return reply.status(201).send(run);
  });

  fastify.get<{
    Params: { thread_id: string };
    Querystring: { limit?: string; order?: string; after?: string; before?: string };
  }>('/v1/threads/:thread_id/runs', async (request, reply) => {
    const owner = request.apiKeyOwner;
    const thread = await adapter.getThread(request.params.thread_id, owner);
    if (!thread) {
      return sendNotFound(reply, 'thread', request.params.thread_id);
    }

    const limit = parseLimit(request.query.limit);
    if (limit === null)
      return sendInvalidRequest(reply, 'limit must be between 1 and 100', 'limit');
    const order = parseOrder(request.query.order);
    if (order === null) return sendInvalidRequest(reply, "order must be 'asc' or 'desc'", 'order');

    const runs = adapter.listRuns(request.params.thread_id, owner);
    const ordered = order === 'asc' ? runs.reverse() : runs;
    const page = paginate(ordered, {
      limit,
      after: request.query.after,
      before: request.query.before,
    });

    const response: ListResponse<Run> = { object: 'list', ...page };
    return reply.send(response);
  });

  fastify.get<{ Params: { thread_id: string; run_id: string } }>(
    '/v1/threads/:thread_id/runs/:run_id',
    async (request, reply) => {
      const run = adapter.getRun(
        request.params.thread_id,
        request.params.run_id,
        request.apiKeyOwner
      );
      if (!run) {
        return sendNotFound(reply, 'run', request.params.run_id);
      }
      return reply.send(run);
    }
  );

  fastify.get<{
    Params: { thread_id: string; run_id: string };
    Querystring: { limit?: string; order?: string; after?: string; before?: string };
  }>('/v1/threads/:thread_id/runs/:run_id/steps', async (request, reply) => {
    const steps = adapter.listRunSteps(
      request.params.thread_id,
      request.params.run_id,
      request.apiKeyOwner
    );
    if (!steps) {
      return sendNotFound(reply, 'run', request.params.run_id);
    }

    const limit = parseLimit(request.query.limit);
    if (limit === null)
      return sendInvalidRequest(reply, 'limit must be between 1 and 100', 'limit');
    const order = parseOrder(request.query.order);
    if (order === null) return sendInvalidRequest(reply, "order must be 'asc' or 'desc'", 'order');

    const page = paginate(order === 'desc' ? steps.reverse() : steps, {
      limit,
      after: request.query.after,
      before: request.query.before,
    });

    const response: ListResponse<RunStep> = { object: 'list', ...page };
    return reply.send(response);
  });

  fastify.get<{ Params: { thread_id: string; run_id: string; step_id: string } }>(
    '/v1/threads/:thread_id/runs/:run_id/steps/:step_id',
    async (request, reply) => {
      const { thread_id, run_id, step_id } = request.params;
      const owner = request.apiKeyOwner;
      if (!adapter.getRun(thread_id, run_id, owner)) {
        return sendNotFound(reply, 'run', run_id);
      }
      const step = adapter.getRunStep(thread_id, run_id, step_id, owner);
      if (!step) {
        return sendNotFound(reply, 'run step', step_id);
      }
      return reply.send(step);
    }
  );

  fastify.post<{ Params: { thread_id: string; run_id: string } }>(
    '/v1/threads/:thread_id/runs/:run_id/cancel',
    async (request, reply) => {
      let run: Run | undefined;
      try {
        run = adapter.cancelRun(
          request.params.thread_id,
          request.params.run_id,
          request.apiKeyOwner
        );
      } catch (error) {
        return sendRequestError(reply, error);
      }
      if (!run) {
        return sendNotFound(reply, 'run', request.params.run_id);
      }
      return reply.send(run);
    }
  );

  fastify.post<{
    Params: { thread_id: string; run_id: string };
    Body: SubmitToolOutputsRequest;
  }>('/v1/threads/:thread_id/runs/:run_id/submit_tool_outputs', async (request, reply) => {
    const cursor = adapter.getRunEventCursor(request.params.run_id);

    let run: Run | undefined;
    try {
      run = await adapter.submitToolOutputs(
        request.params.thread_id,
        request.params.run_id,
        request.body ?? { tool_outputs: [] },
        request.apiKeyOwner
      );
    } catch (error) {
      return sendRequestError(reply, error);
    }

    if (!run) {
      return sendNotFound(reply, 'run', request.params.run_id);
    }

    if (request.body?.stream) {
      return streamRun(reply, adapter, run.id, cursor, heartbeatMs);
    }
    return reply.send(run);
  });
}

/**
 * Answer a refused request with 400 and its message; rethrow anything else
 * for the error handler, which hides the details of server failures.
 */
function sendRequestError(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof InvalidRequestError) {
    return sendInvalidRequest(reply, error.message, error.param);
  }
  throw error;
}

/**
 * Stream run events as OpenAI-style server-sent events until the run
 * finishes or pauses for tool outputs, with a heartbeat comment while the
 * run is silent so idle timeouts of proxies do not cut it.
 */
async function streamRun(
  reply: FastifyReply,
  adapter: OpenAIAdapter,
  runId: string,
  fromIndex: number,
  heartbeatMs: number
): Promise<FastifyReply> {
  reply.hijack();
  const raw = reply.raw;
  raw.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });

  let closed = false;
  raw.on('close', () => {
    closed = true;
  });

  const stopHeartbeat = startHeartbeat(() => {
    if (closed || raw.writableEnded) return false;
    raw.write(encodeHeartbeat());
    return true;
  }, heartbeatMs);
  const events = adapter.streamRunEvents(runId, fromIndex);
  try {
    for await (const { event, data } of events) {
      if (closed || raw.writableEnded) break;
      const payload = typeof data === 'string' ? data : JSON.stringify(data);
      raw.write(`event: ${event}\ndata: ${payload}\n\n`);
    }
  } finally {
    stopHeartbeat();
    await events.return(undefined);
    if (!raw.writableEnded) raw.end();
  }
  return reply;
}
