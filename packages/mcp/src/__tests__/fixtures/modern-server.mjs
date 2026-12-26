import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';

serveStdio(() => {
  const server = new McpServer({ name: 'modern', version: '2.0.0' });
  server.registerTool(
    'where',
    { description: 'Where it runs, and with what', inputSchema: z.object({ env: z.string() }) },
    async ({ env }) => {
      const found = { pid: process.pid, cwd: process.cwd(), env: process.env[env] };
      return { content: [{ type: 'text', text: JSON.stringify(found) }] };
    }
  );
  return server;
});
