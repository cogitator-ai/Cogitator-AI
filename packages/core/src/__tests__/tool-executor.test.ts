import { describe, it, expect, vi } from 'vitest';
import type { ToolCall, ToolContext, ToolResult } from '@cogitator-ai/types';
import { ErrorCode } from '@cogitator-ai/types';
import { z } from 'zod';
import { ToolRegistry } from '../registry';
import { tool } from '../tool';
import { createToolMessage, executeTool } from '../cogitator/tool-executor';
import type { SandboxManager } from '../cogitator/initializers';

const toolCall: ToolCall = {
  id: 'tc_1',
  name: 'search',
  arguments: { query: 'hello' },
};

describe('createToolMessage', () => {
  it.each<[string, Partial<ToolResult>, string]>([
    ['an object as JSON', { result: { items: [1, 2], total: 2 } }, '{"items":[1,2],"total":2}'],
    ['a text as a JSON string', { result: 'success' }, '"success"'],
    ['nothing as null', { result: undefined }, 'null'],
    [
      'an error before a result',
      { result: { data: 1 }, error: 'Timed out' },
      '{"error":"Timed out"}',
    ],
  ])('sends %s', (_name, result, content) => {
    expect(
      createToolMessage(toolCall, { callId: 'tc_1', name: 'search', result: null, ...result })
    ).toEqual({ role: 'tool', toolCallId: 'tc_1', name: 'search', content });
  });

  it('delivers a base64 screenshot as an image after the rest of the result', () => {
    const msg = createToolMessage(toolCall, {
      callId: 'tc_1',
      name: 'search',
      result: { image: 'iVBORw0KGgoAAAANSUhEUg==', mimeType: 'image/png', width: 800, height: 600 },
    });

    expect(msg.content).toEqual([
      {
        type: 'text',
        text: JSON.stringify({
          mimeType: 'image/png',
          width: 800,
          height: 600,
          image: '(image attached)',
        }),
      },
      {
        type: 'image_base64',
        image_base64: { data: 'iVBORw0KGgoAAAANSUhEUg==', media_type: 'image/png' },
      },
    ]);
  });

  it('reads imageBase64 and data URLs, and keeps fields that are not images as JSON', () => {
    const generated = createToolMessage(toolCall, {
      callId: 'tc_1',
      name: 'search',
      result: { imageBase64: 'data:image/jpeg;base64,/9j/4AAQ', model: 'gpt-image' },
    });
    const caption = createToolMessage(toolCall, {
      callId: 'tc_1',
      name: 'search',
      result: { image: 'a cat on a mat' },
    });

    expect(generated.content).toEqual([
      { type: 'text', text: '{"model":"gpt-image","imageBase64":"(image attached)"}' },
      { type: 'image_base64', image_base64: { data: '/9j/4AAQ', media_type: 'image/jpeg' } },
    ]);
    expect(caption.content).toBe('{"image":"a cat on a mat"}');
  });
});

describe('what the model reads of an unusual outcome', () => {
  const outcome = async (execute: () => Promise<unknown>) => {
    const lookup = tool({ name: 'lookup', description: 'L', parameters: z.object({}), execute });
    const call = { id: 'c1', name: 'lookup', arguments: {} };
    const registry = new ToolRegistry();
    registry.register(lookup);
    return createToolMessage(
      call,
      await executeTool(
        registry,
        call,
        'run',
        'agent',
        undefined,
        undefined,
        false,
        async () => undefined
      )
    ).content;
  };

  it('writes big integers as digits and names a cycle', async () => {
    const order: Record<string, unknown> = { id: 9007199254740993n };
    order.self = order;

    expect(await outcome(async () => order)).toBe('{"id":"9007199254740993","self":"[Circular]"}');
  });

  it.each([
    ['an error without a message', new TypeError(), 'TypeError'],
    ['an empty text', '', 'The tool failed without saying why'],
  ])('tells a tool that threw %s from one that returned nothing', async (_name, thrown, said) => {
    const content = await outcome(async () => {
      throw thrown;
    });

    expect(JSON.parse(String(content))).toEqual({ error: said });
  });
});

describe('executeTool', () => {
  it('preserves run context when sandbox fallback executes natively', async () => {
    let capturedContext: ToolContext | undefined;
    const registry = new ToolRegistry();
    const signal = new AbortController().signal;
    const initializeSandbox = vi.fn(async () => undefined);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      registry.register(
        tool({
          name: 'sandboxed_tool',
          description: 'Sandboxed tool',
          parameters: z.object({ value: z.string() }),
          sandbox: { type: 'docker', image: 'alpine:latest' },
          execute: async ({ value }, context) => {
            capturedContext = context;
            return { value };
          },
        })
      );

      const result = await executeTool(
        registry,
        { id: 'tc_1', name: 'sandboxed_tool', arguments: { value: 'ok' } },
        'run_1',
        'agent_1',
        undefined,
        undefined,
        false,
        initializeSandbox,
        signal,
        {
          threadId: 'thread_1',
          userId: 'user_1',
          channelType: 'web',
          channelId: 'channel_1',
          topicId: 'topic_1',
          conversationId: 'conversation_1',
        }
      );

      expect(result).toEqual({ callId: 'tc_1', name: 'sandboxed_tool', result: { value: 'ok' } });
      expect(initializeSandbox).toHaveBeenCalledTimes(1);
      expect(capturedContext).toMatchObject({
        agentId: 'agent_1',
        runId: 'run_1',
        signal,
        threadId: 'thread_1',
        userId: 'user_1',
        channelType: 'web',
        channelId: 'channel_1',
        topicId: 'topic_1',
        conversationId: 'conversation_1',
      });
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('refuses to run a Docker tool on the host when native fallback is off', async () => {
    const registry = new ToolRegistry();
    const nativeExecute = vi.fn(async () => ({ ran: true }));
    registry.register(
      tool({
        name: 'shell',
        description: 'Run shell',
        parameters: z.object({ command: z.string() }),
        sandbox: { type: 'docker', image: 'alpine:latest' },
        execute: nativeExecute,
      })
    );

    const result = await executeTool(
      registry,
      { id: 'tc_1', name: 'shell', arguments: { command: 'rm -rf ./data' } },
      'run_1',
      'agent_1',
      undefined,
      undefined,
      false,
      async () => undefined,
      undefined,
      undefined,
      false,
      false
    );

    expect(nativeExecute).not.toHaveBeenCalled();
    expect(result.error).toContain('sandbox.allowNativeFallback is false');
  });

  it('runs an os-sandboxed tool through the sandbox manager, never natively', async () => {
    const registry = new ToolRegistry();
    const nativeExecute = vi.fn(async () => ({ ran: true }));
    registry.register(
      tool({
        name: 'shell',
        description: 'Run shell',
        parameters: z.object({ command: z.string() }),
        sandbox: { type: 'os', os: { network: { allowedDomains: ['github.com'] } } },
        execute: nativeExecute,
      })
    );
    const run = (initializeSandbox: () => Promise<SandboxManager | undefined>) =>
      executeTool(
        registry,
        { id: 'tc_1', name: 'shell', arguments: { command: 'echo hi' } },
        'run_1',
        'agent_1',
        undefined,
        undefined,
        false,
        initializeSandbox
      );

    const missing = await run(async () => undefined);
    expect(nativeExecute).not.toHaveBeenCalled();
    expect(missing.error).toContain('needs the OS sandbox');
    expect(missing.errorCode).toBe('SANDBOX_UNAVAILABLE');

    const execute = vi.fn(async () => ({
      success: false as const,
      error: 'The OS sandbox cannot run here: bwrap is not installed',
    }));
    const manager: SandboxManager = {
      initialize: async () => undefined,
      execute,
      isDockerAvailable: async () => false,
      shutdown: async () => undefined,
    };
    const refused = await run(async () => manager);
    expect(nativeExecute).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({ command: ['sh', '-c', 'echo hi'] }),
      expect.objectContaining({ type: 'os', os: { network: { allowedDomains: ['github.com'] } } })
    );
    expect(refused.error).toContain('cannot run here');
  });

  it('uses the sandbox manager created on first sandboxed call', async () => {
    const registry = new ToolRegistry();
    const nativeExecute = vi.fn(async () => ({ native: true }));
    registry.register(
      tool({
        name: 'shell',
        description: 'Run shell',
        parameters: z.object({ command: z.string() }),
        sandbox: { type: 'docker', image: 'alpine:latest' },
        execute: nativeExecute,
      })
    );

    const execute = vi.fn(async () => ({
      success: true,
      data: { stdout: 'hi\n', stderr: '', exitCode: 0, timedOut: false, duration: 5 },
    }));
    const manager: SandboxManager = {
      initialize: async () => undefined,
      execute,
      isDockerAvailable: async () => true,
      shutdown: async () => undefined,
    };
    const initializeSandbox = vi.fn(async () => manager);

    const result = await executeTool(
      registry,
      { id: 'tc_1', name: 'shell', arguments: { command: 'echo hi' } },
      'run_1',
      'agent_1',
      undefined,
      undefined,
      false,
      initializeSandbox
    );

    expect(initializeSandbox).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(nativeExecute).not.toHaveBeenCalled();
    expect(result.result).toMatchObject({ stdout: 'hi\n', exitCode: 0, command: 'echo hi' });
  });

  it('hands the run signal to the sandbox and reports an abort with its reason', async () => {
    const registry = new ToolRegistry();
    registry.register(
      tool({
        name: 'shell',
        description: 'Run shell',
        parameters: z.object({ command: z.string() }),
        sandbox: { type: 'docker', image: 'alpine:latest' },
        execute: async () => ({ native: true }),
      })
    );

    const controller = new AbortController();
    const execute = vi.fn(async (request: { signal?: AbortSignal }) => {
      controller.abort(new Error('Run cancelled by the user'));
      expect(request.signal?.aborted).toBe(true);
      return { success: false as const, error: 'Execution aborted: Run cancelled by the user' };
    });
    const manager: SandboxManager = {
      initialize: async () => undefined,
      execute,
      isDockerAvailable: async () => true,
      shutdown: async () => undefined,
    };

    const result = await executeTool(
      registry,
      { id: 'tc_1', name: 'shell', arguments: { command: 'sleep 100' } },
      'run_1',
      'agent_1',
      manager,
      undefined,
      false,
      async () => manager,
      controller.signal
    );

    expect(execute.mock.calls[0]![0].signal).toBe(controller.signal);
    expect(result).toEqual({
      callId: 'tc_1',
      name: 'shell',
      result: null,
      error: 'Run cancelled by the user',
    });
  });

  it('enforces the per-tool timeout and aborts the tool signal', async () => {
    const registry = new ToolRegistry();
    let observedSignal: AbortSignal | undefined;
    registry.register(
      tool({
        name: 'slow',
        description: 'Never resolves on its own',
        parameters: z.object({}),
        timeout: 20,
        execute: (_args, context) => {
          observedSignal = context.signal;
          return new Promise(() => undefined);
        },
      })
    );

    const result = await executeTool(
      registry,
      { id: 'tc_1', name: 'slow', arguments: {} },
      'run_1',
      'agent_1',
      undefined,
      undefined,
      false,
      async () => undefined
    );

    expect(result.error).toBe('Tool "slow" timed out after 20ms');
    expect(observedSignal?.aborted).toBe(true);
  });

  it('propagates parent cancellation through a tool with a timeout', async () => {
    const registry = new ToolRegistry();
    registry.register(
      tool({
        name: 'slow',
        description: 'Never resolves on its own',
        parameters: z.object({}),
        timeout: 10_000,
        execute: () => new Promise(() => undefined),
      })
    );
    const parent = new AbortController();
    setTimeout(() => parent.abort(new Error('Run aborted by user')), 10);

    const result = await executeTool(
      registry,
      { id: 'tc_1', name: 'slow', arguments: {} },
      'run_1',
      'agent_1',
      undefined,
      undefined,
      false,
      async () => undefined,
      parent.signal
    );

    expect(result.error).toBe('Run aborted by user');
  });
});

describe('executeTool in the Docker sandbox', () => {
  it('reports a command that ran out of time as a TOOL_TIMEOUT error', async () => {
    const registry = new ToolRegistry();
    registry.register(
      tool({
        name: 'shell',
        description: 'Shell',
        parameters: z.object({ command: z.string() }),
        sandbox: { type: 'docker', image: 'alpine:latest' },
        execute: async () => ({ native: true }),
      })
    );
    const manager: SandboxManager = {
      initialize: async () => undefined,
      execute: async () => ({
        success: true,
        data: { stdout: 'part', stderr: '', exitCode: 137, timedOut: true, duration: 2000 },
      }),
      isDockerAvailable: async () => true,
      shutdown: async () => undefined,
    };
    const result = await executeTool(
      registry,
      { id: 'tc_1', name: 'shell', arguments: { command: 'sleep 9' } },
      'run_1',
      'agent_1',
      manager,
      undefined,
      false,
      async () => manager
    );
    expect(result).toEqual({
      callId: 'tc_1',
      name: 'shell',
      result: null,
      error: 'Tool "shell" timed out in the Docker sandbox after 2000ms',
      errorCode: ErrorCode.TOOL_TIMEOUT,
    });
  });
});

describe('executeTool in the WASM sandbox', () => {
  const wasmTool = () =>
    tool({
      name: 'calculate',
      description: 'Calculate',
      parameters: z.object({ expression: z.string() }),
      sandbox: { type: 'wasm', wasmModule: 'calc.wasm' },
      execute: async () => ({ native: true }),
    });

  const runWith = async (data: {
    stdout: string;
    stderr: string;
    exitCode: number;
    timedOut: boolean;
    duration: number;
    truncated?: boolean;
  }) => {
    const registry = new ToolRegistry();
    registry.register(wasmTool());
    const manager: SandboxManager = {
      initialize: async () => undefined,
      execute: async () => ({ success: true, data }),
      isDockerAvailable: async () => false,
      shutdown: async () => undefined,
    };
    return executeTool(
      registry,
      { id: 'tc_1', name: 'calculate', arguments: { expression: '1/0' } },
      'run_1',
      'agent_1',
      manager,
      undefined,
      false,
      async () => manager
    );
  };

  it('reports a trap or panic as an error with its stderr', async () => {
    const result = await runWith({
      stdout: '',
      stderr: 'wasm trap: unreachable',
      exitCode: 1,
      timedOut: false,
      duration: 3,
    });

    expect(result.result).toBeNull();
    expect(result.error).toBe(
      'Tool "calculate" failed in the WASM sandbox (exit code 1): wasm trap: unreachable'
    );
  });

  it('reports a timeout as an error', async () => {
    const result = await runWith({
      stdout: '',
      stderr: 'Execution timed out',
      exitCode: 124,
      timedOut: true,
      duration: 5000,
    });

    expect(result.error).toBe('Tool "calculate" timed out in the WASM sandbox after 5000ms');
    expect(result.errorCode).toBe(ErrorCode.TOOL_TIMEOUT);
  });

  it('reports output cut at the sandbox limit as an error', async () => {
    const result = await runWith({
      stdout: '{"result": "' + 'x'.repeat(100),
      stderr: '',
      exitCode: 0,
      timedOut: false,
      duration: 3,
      truncated: true,
    });

    expect(result.error).toMatch(/wrote more output than the WASM sandbox keeps/);
  });

  it('parses the JSON a successful run writes', async () => {
    const result = await runWith({
      stdout: '{"result":4}',
      stderr: '',
      exitCode: 0,
      timedOut: false,
      duration: 3,
    });

    expect(result).toEqual({ callId: 'tc_1', name: 'calculate', result: { result: 4 } });
  });
});
