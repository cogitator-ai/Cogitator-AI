import fp from 'fastify-plugin';
import {
  DEFAULT_THREAD_MESSAGE_ROLES,
  ResumableStreams,
  admitCaller,
  checkRunLimits,
  documentStreamEvents,
  refuseNonJsonBody,
  resolveSseHeartbeatMs,
} from '@cogitator-ai/server-shared';
import type { FastifyPluginAsync, FastifyError } from 'fastify';
import type { AuthContext, CogitatorPluginOptions, CogitatorContext } from './types.js';
import { createAnonymousHook, createAuthHook, errorHandler } from './hooks/index.js';
import {
  healthRoutes,
  agentRoutes,
  threadRoutes,
  toolRoutes,
  workflowRoutes,
  swarmRoutes,
  triggerRoutes,
  inboxRoutes,
  documentTriggers,
} from './routes/index.js';
import { isModuleNotFound, sendError, sendFailure } from './routes/utils.js';

const DEFAULT_MAX_PAYLOAD = 1024 * 1024;

const cogitatorPluginImpl: FastifyPluginAsync<CogitatorPluginOptions> = async (fastify, opts) => {
  const context: CogitatorContext = {
    runtime: opts.cogitator,
    agents: opts.agents ?? {},
    workflows: opts.workflows ?? {},
    swarms: opts.swarms ?? {},
    sseHeartbeatMs: resolveSseHeartbeatMs(opts.sseHeartbeatMs),
    acceptContext: opts.acceptContext ?? false,
    threadMessageRoles: opts.threadMessageRoles ?? DEFAULT_THREAD_MESSAGE_ROLES,
    limits: checkRunLimits(opts.limits),
    authorizeThread: opts.authorizeThread,
    deps: opts.deps,
    workflowCheckpoints: opts.workflowCheckpoints,
    resumableStreams: ResumableStreams.from<AuthContext>(opts.resumableStreams),
  };

  fastify.decorate('cogitator', context);

  fastify.decorateRequest('cogitatorAuth', undefined);
  fastify.decorateRequest('cogitatorRequestId', '');
  fastify.decorateRequest('cogitatorStartTime', 0);

  const prefix = opts.prefix ?? '/cogitator';
  const triggers = opts.triggers;

  if (triggers) await fastify.register(triggerRoutes, { prefix, host: triggers });

  await fastify.register(
    async (instance) => {
      let websocketEnabled = false;
      if (opts.enableWebSocket) {
        try {
          const websocketModule = await import('@fastify/websocket');
          await instance.register(websocketModule.default, {
            options: { maxPayload: opts.websocket?.maxPayloadSize ?? DEFAULT_MAX_PAYLOAD },
            /** `ws` closes a socket with the code of the error itself, cutting it off here would lose it */
            errorHandler: (err, socket, request) => {
              request.log.error({ err }, 'websocket error');
              if (socket.readyState === socket.OPEN) socket.terminate();
            },
          });
          websocketEnabled = true;
        } catch (err) {
          if (isModuleNotFound(err)) {
            fastify.log.warn('@fastify/websocket not installed, skipping WebSocket support');
          } else {
            throw err;
          }
        }
      }

      instance.addHook('onRequest', async (request, reply) => {
        const refusal = refuseNonJsonBody(request.method, request.headers);
        if (!refusal) return;
        return sendFailure(reply, refusal);
      });
      instance.addHook('onRequest', createAuthHook(opts.auth));

      if (opts.rateLimit) {
        try {
          const rateLimitModule = await import('@fastify/rate-limit');
          await instance.register(rateLimitModule.default, {
            max: opts.rateLimit.max,
            timeWindow: opts.rateLimit.timeWindow,
            keyGenerator: opts.rateLimit.keyGenerator,
            errorResponseBuilder: opts.rateLimit.errorResponseBuilder,
          });
        } catch (err) {
          if (isModuleNotFound(err)) {
            instance.log.warn('@fastify/rate-limit not installed, skipping rate limiting');
          } else {
            throw err;
          }
        }
      }

      instance.setErrorHandler((error: FastifyError, request, reply) => {
        errorHandler(error, request, reply);
      });
      instance.setNotFoundHandler((request, reply) => {
        const refusal = admitCaller(request.cogitatorAuth?.userId, opts.anonymous);
        return refusal
          ? sendFailure(reply, refusal)
          : sendError(reply, 404, 'Not found', 'NOT_FOUND');
      });
      if (opts.enableSwagger) {
        try {
          const swaggerModule = await import('@fastify/swagger');
          const swaggerUiModule = await import('@fastify/swagger-ui');

          await instance.register(swaggerModule.default, {
            openapi: {
              info: {
                title: opts.swagger?.title ?? 'Cogitator API',
                description: opts.swagger?.description ?? 'AI Agent Runtime API',
                version: opts.swagger?.version ?? '1.0.0',
                contact: opts.swagger?.contact,
                license: opts.swagger?.license,
              },
              servers: opts.swagger?.servers ?? [{ url: '/', description: 'Current server' }],
              ...((opts.swagger?.auth ?? Boolean(opts.auth)) && {
                components: {
                  securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } },
                },
                security: [{ bearerAuth: [] }, {}],
              }),
              tags: [
                { name: 'agents', description: 'Agent operations' },
                { name: 'threads', description: 'Thread/memory operations' },
                { name: 'tools', description: 'Tool operations' },
                { name: 'workflows', description: 'Workflow operations' },
                { name: 'swarms', description: 'Swarm operations' },
                { name: 'health', description: 'Health check endpoints' },
              ],
            },
            transformObject: (documentObject) => {
              if (!('openapiObject' in documentObject)) return documentObject.swaggerObject;
              const document = documentStreamEvents(documentObject.openapiObject);
              return triggers ? documentTriggers(document, prefix) : document;
            },
          });

          await instance.register(swaggerUiModule.default, {
            routePrefix: '/docs',
          });
        } catch (err) {
          if (isModuleNotFound(err)) {
            fastify.log.warn('@fastify/swagger not installed, skipping Swagger UI');
          } else {
            throw err;
          }
        }
      }

      await instance.register(healthRoutes);

      await instance.register(async (api) => {
        api.addHook('onRequest', createAnonymousHook(opts.anonymous));

        await api.register(agentRoutes);
        await api.register(threadRoutes);
        await api.register(toolRoutes);
        await api.register(workflowRoutes);
        await api.register(swarmRoutes);
        if (triggers) {
          await api.register(inboxRoutes, {
            host: triggers,
            ...(opts.anonymous !== undefined && { anonymous: opts.anonymous }),
          });
        }

        if (websocketEnabled) {
          const { websocketRoutes } = await import('./websocket/handler.js');
          await api.register(websocketRoutes, { path: opts.websocket?.path });
        }
      });
    },
    { prefix }
  );
};

export const cogitatorPlugin = fp(cogitatorPluginImpl, {
  fastify: '5.x',
  name: '@cogitator-ai/fastify',
});
