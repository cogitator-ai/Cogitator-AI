import { vi } from 'vitest';
import type {
  ChatRequest,
  ChatResponse,
  GeneratedTool,
  LLMBackend,
  ToolCall,
  ToolSelfGenerationConfig,
} from '@cogitator-ai/types';

export const toolConfig: ToolSelfGenerationConfig = {
  enabled: true,
  autoGenerate: true,
  maxToolsPerSession: 3,
  minConfidenceForGeneration: 0.5,
  maxIterationsPerTool: 2,
  requireLLMValidation: false,
  sandboxConfig: {
    enabled: true,
    maxExecutionTime: 3000,
    maxMemory: 50 * 1024 * 1024,
    allowedModules: [],
    isolationLevel: 'strict',
  },
};

export function generated(
  implementation: string,
  overrides: Partial<GeneratedTool> = {}
): GeneratedTool {
  return {
    id: 'gen_1',
    name: 'tool',
    description: 'A tool',
    implementation,
    parameters: { type: 'object', properties: {} },
    createdAt: new Date(),
    version: 1,
    status: 'validated',
    ...overrides,
  };
}

export function chatResponse(content: string, toolCalls?: ToolCall[]): ChatResponse {
  return {
    id: 'resp',
    content,
    toolCalls,
    finishReason: toolCalls?.length ? 'tool_calls' : 'stop',
    usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
  };
}

/** A backend that answers every request with what `reply` makes of it. */
export function backend(reply: (request: ChatRequest) => string | ChatResponse) {
  const chat = vi.fn(async (request: ChatRequest) => {
    const answer = reply(request);
    return typeof answer === 'string' ? chatResponse(answer) : answer;
  });
  return {
    provider: 'ollama',
    chat,
    chatStream: async function* () {
      yield { id: 'x', delta: {} };
    },
  } satisfies LLMBackend;
}

/** What the user message of a request says. */
export function promptOf(request: ChatRequest | undefined): string {
  return String(request?.messages.at(-1)?.content);
}
