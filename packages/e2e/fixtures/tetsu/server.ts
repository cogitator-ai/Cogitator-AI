import { createApp, group } from '@tetsujs/core';
import { Agent, Cogitator, tool } from '@cogitator-ai/core';
import { cogitatorController } from '@cogitator-ai/tetsu';
import { z } from 'zod';

const TOKEN = 'e2e-token';

const cogitator = new Cogitator({
  llm: { providers: { ollama: { baseUrl: process.env.OLLAMA_URL! } } },
  memory: { adapter: 'memory' },
});
const model = `ollama/${process.env.TEST_MODEL}`;
const chat = new Agent({ name: 'chat', model, instructions: 'Answer in one short sentence.' });
const calculator = new Agent({
  name: 'calculator',
  model,
  instructions: 'Call the multiply tool, then state the result.',
  tools: [
    tool({
      name: 'multiply',
      description: 'Multiply two numbers',
      parameters: z.object({ a: z.number(), b: z.number() }),
      execute: async ({ a, b }) => ({ result: a * b }),
    }),
  ],
});

const app = createApp({
  routes: group('/api', {
    children: [
      cogitatorController({
        cogitator,
        agents: { chat, calculator },
        auth: (ctx) => {
          const header = ctx.req.headers.get('authorization');
          const query = new URL(ctx.req.url).searchParams.get('token');
          return header === `Bearer ${TOKEN}` || query === TOKEN ? { userId: 'e2e' } : undefined;
        },
        authorizeThread: (auth, threadId) => threadId.startsWith(`${auth?.userId}-`),
        websocket: true,
      }),
    ],
  }),
  reportError: () => undefined,
});

const server = Bun.serve({ ...app, port: 0, hostname: '127.0.0.1' });

const stop = async () => {
  await server.stop(true);
  await cogitator.close();
  process.exit(0);
};
process.on('SIGTERM', () => void stop());
process.on('SIGINT', () => void stop());

console.log(JSON.stringify({ port: server.port }));
