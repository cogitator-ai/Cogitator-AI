import { McpServer, acceptedContent, inputRequired } from '@modelcontextprotocol/server';
import { z } from 'zod';

/** A server of protocol 2026-07-28 whose tools ask the person things during a call */
export function askingServer(): McpServer {
  const server = new McpServer({ name: 'modern', version: '2.0.0' });
  server.registerTool(
    'echo',
    { description: 'Echoes', inputSchema: z.object({ text: z.string() }) },
    async ({ text }) => ({ content: [{ type: 'text', text }] })
  );
  server.registerTool(
    'greet',
    { description: 'Asks a name, then greets', inputSchema: z.object({}) },
    async (_args, ctx) => {
      const answer = acceptedContent<{ name: string }>(ctx.mcpReq.inputResponses, 'name');
      const state = ctx.mcpReq.requestState();
      if (!answer) {
        return inputRequired({
          inputRequests: {
            name: inputRequired.elicit({
              message: 'Your name?',
              requestedSchema: {
                type: 'object',
                properties: { name: { type: 'string' } },
                required: ['name'],
              },
            }),
          },
          requestState: 'opaque-state-1',
        });
      }
      return { content: [{ type: 'text', text: `hello ${answer.name} (state ${state})` }] };
    }
  );
  const nag = async () =>
    inputRequired({
      inputRequests: {
        again: inputRequired.elicit({
          message: 'Again?',
          requestedSchema: { type: 'object', properties: {} },
        }),
      },
    });
  server.registerTool('nag', { description: 'Never satisfied', inputSchema: z.object({}) }, nag);
  server.registerTool(
    'sign_in',
    { description: 'Asks to open a page', inputSchema: z.object({}) },
    async (_args, ctx) => {
      const page = ctx.mcpReq.inputResponses?.page;
      if (!page) {
        return inputRequired({
          inputRequests: {
            page: inputRequired.elicitUrl({
              message: 'Sign in to the service',
              url: 'https://example.com/sign-in',
            }),
          },
        });
      }
      const { action } = page as { action: string };
      return { content: [{ type: 'text', text: `signed in: ${action}` }] };
    }
  );
  server.registerPrompt('brief', { description: 'Asks who it is for' }, async (ctx) => {
    const answer = acceptedContent<{ name: string }>(ctx.mcpReq.inputResponses, 'who');
    if (!answer) {
      return inputRequired({
        inputRequests: {
          who: inputRequired.elicit({
            message: 'Who is it for?',
            requestedSchema: { type: 'object', properties: { name: { type: 'string' } } },
          }),
        },
        requestState: 'prompt-state',
      });
    }
    const text = `Brief ${answer.name} (${ctx.mcpReq.requestState()})`;
    return { messages: [{ role: 'user', content: { type: 'text', text } }] };
  });
  server.registerPrompt('endless', { description: 'Never satisfied' }, nag);
  return server;
}
