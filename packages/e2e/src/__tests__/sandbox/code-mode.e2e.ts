import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { Agent, Cogitator, createCodeModeTool, tool, type CodeModeCall } from '@cogitator-ai/core';
import { MCPClient, MCPServer } from '@cogitator-ai/mcp';
import { runCodeMode } from '@cogitator-ai/sandbox';
import { MockLLMBackend } from '@cogitator-ai/test-utils';

describe.skipIf(process.env.TEST_DOCKER !== 'true')(
  'TypeScript in disposable Docker containers',
  () => {
    let cog: Cogitator;
    afterEach(async () => {
      await cog?.close();
    });

    const lookup = (execute: (n: number) => number) =>
      tool({
        name: 'lookup',
        description: 'Double a number',
        parameters: z.strictObject({ n: z.number() }),
        execute: async ({ n }) => execute(n),
      });

    it('keeps intermediate values in the guest and uses per-call middleware and identity', async () => {
      const events: CodeModeCall[] = [];
      const called: string[] = [];
      cog = new Cogitator({
        middleware: [
          {
            name: 'record',
            beforeToolCall({ tool }, ctx) {
              called.push(tool.name + ':' + ctx.userId);
            },
          },
        ],
      });
      const mode = createCodeModeTool({
        tools: [lookup((n) => 2 * n)],
        authorize: () => true,
        onCall: (event) => events.push(event),
      });
      const result = await cog.invokeTool(
        mode,
        {
          code: 'const ids: number[]=[1,2]; const rows=await Promise.all(ids.map(n=>tools.lookup({n}))); return rows.reduce((a,b)=>a+b,0)',
        },
        { userId: 'ana', toolCallId: 'outer', runId: 'run' }
      );
      expect(result.error).toBeUndefined();
      expect(result.result).toBe(6);
      expect(called).toEqual(['code_mode:ana', 'lookup:ana', 'lookup:ana']);
      expect(events).toHaveLength(2);
      expect(events[0]).toMatchObject({ parentCallId: 'outer', runId: 'run', status: 'succeeded' });
      expect(events[1].callId).not.toBe(events[0].callId);
    }, 30000);

    it('lets the guest recover from a failed operation without rerunning earlier calls', async () => {
      cog = new Cogitator({});
      const effect = vi.fn((n: number) => {
        if (n === 2) throw new Error('private detail');
        return n;
      });
      const mode = createCodeModeTool({
        tools: [lookup(effect)],
        authorize: (_name, _args, context) => Object.getOwnPropertySymbols(context).length === 0,
      });
      const response = await cog.invokeTool(mode, {
        code: 'const first = await tools.lookup({n:1}); try {await tools.lookup({n:2});} catch(e) {return [first,e.message];}',
      });
      expect(response.result).toEqual([1, 'Tool execution failed']);
      expect(effect.mock.calls).toEqual([[1], [2]]);
    }, 30000);

    it('preserves the outer decision when an inner tool is denied', async () => {
      cog = new Cogitator({});
      const mode = createCodeModeTool({ tools: [lookup((n) => n)], authorize: () => true });
      const response = await cog.invokeTool(
        mode,
        { code: 'return tools.lookup({n:1})' },
        { permissions: { allow: ['code_mode'], deny: ['lookup'] } }
      );
      expect(response.permission?.decision).toBe('allow');
      expect(response.error).toContain('not approved');
    }, 30000);

    it('calls an adapted HTTP MCP tool through the host while the guest stays offline', async () => {
      cog = new Cogitator({});
      const server = new MCPServer({
        name: 'shop',
        version: '1.0',
        transport: 'http',
        host: '127.0.0.1',
        port: 0,
      });
      const effect = vi.fn((n: number) => 2 * n);
      server.registerTool(lookup(effect));
      let client: MCPClient | undefined;
      try {
        await server.start();
        client = await MCPClient.connect({
          transport: 'http',
          url: 'http://127.0.0.1:' + server.getPort() + '/mcp',
        });
        const [remote] = await client.getTools();
        const mode = createCodeModeTool({
          tools: [remote],
          authorize: (name) => name === remote.name,
        });
        const result = await cog.invokeTool(mode, {
          code: 'return await tools[' + JSON.stringify(remote.name) + ']({n:4})',
        });
        expect(result.error).toBeUndefined();
        expect(result.result).toBe(8);
        expect(effect.mock.calls).toEqual([[4]]);
      } finally {
        await client?.close();
        await server.stop();
      }
    }, 30000);

    it('refuses unknown, unapproved, invalid and host-blocked requests before effects', async () => {
      cog = new Cogitator({});
      const effect = vi.fn((n: number) => n);
      const sensitive = { ...lookup(effect), name: 'sensitive', requiresApproval: true };
      const mode = createCodeModeTool({
        tools: [lookup(effect), sensitive],
        authorize: (_, args) => args.n !== 3,
      });
      for (const code of [
        'return tools.other()',
        'return tools.sensitive({n:1})',
        'return tools.lookup({n:"bad"})',
        'return tools.lookup({n:3})',
      ]) {
        const result = await cog.invokeTool(mode, { code });
        expect(result.error).toBeTruthy();
      }
      expect(effect).not.toHaveBeenCalled();
    }, 30000);

    it.each(['deny', 'budget'] as const)(
      'enforces run-level %s during a model call',
      async (guard) => {
        const backend = new MockLLMBackend();
        backend.setResponses([
          {
            content: '',
            toolCalls: [
              { id: 'outer', name: 'code_mode', arguments: { code: 'return tools.lookup({n:1})' } },
            ],
            finishReason: 'tool_calls',
          },
          { content: 'done' },
        ]);
        const effect = vi.fn((n: number) => n);
        const events: CodeModeCall[] = [];
        const mode = createCodeModeTool({
          tools: [lookup(effect)],
          authorize: () => true,
          onCall: (event) => events.push(event),
        });
        cog = new Cogitator({
          llm: { backends: { mock: backend }, retry: false },
          ...(guard === 'budget' && { budget: { session: { maxToolCalls: 1 } } }),
        });
        const agent = new Agent({
          name: 'tester',
          model: 'mock/scripted',
          instructions: 'Work',
          tools: [mode],
        });
        await cog.run(agent, {
          input: 'double',
          ...(guard === 'deny' && { permissions: { allow: ['code_mode'], deny: ['lookup'] } }),
        });
        expect(events.map((e) => e.status)).toEqual([guard === 'deny' ? 'denied' : 'failed']);
        expect(effect).not.toHaveBeenCalled();
      },
      30000
    );

    it('bounds fan-out and output, rejects malformed traffic and terminates a runaway guest', async () => {
      const invoke = vi.fn(async () => 1);
      await expect(
        runCodeMode({
          code: 'return Promise.all([tools.a(),tools.b()])',
          limits: { maxCalls: 1 },
          invoke,
        })
      ).rejects.toThrow('call limit');
      expect(invoke).toHaveBeenCalledTimes(1);
      await expect(
        runCodeMode({ code: 'return "a".repeat(3000)', limits: { maxBytes: 100 }, invoke })
      ).rejects.toThrow('byte limit');
      await expect(runCodeMode({ code: 'console.log("secret");return 2', invoke })).rejects.toThrow(
        'Invalid Code Mode JSON'
      );
      await expect(
        runCodeMode({ code: 'for(;;){}', limits: { timeoutMs: 1600 }, invoke })
      ).rejects.toThrow('timed out');
    }, 30000);

    it('propagates cancellation to an outstanding tool and stops the guest', async () => {
      const stop = new AbortController();
      let observed: AbortSignal | undefined;
      await expect(
        runCodeMode({
          code: 'return tools.block()',
          signal: stop.signal,
          invoke: async (_name, _args, signal) => {
            observed = signal;
            stop.abort(new Error('stop now'));
            return new Promise<never>(() => {});
          },
        })
      ).rejects.toThrow('stop now');
      expect(observed?.aborted).toBe(true);
    }, 30000);
  }
);
