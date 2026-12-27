import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { MockLLMBackend, type MockChatResponse } from '@cogitator-ai/test-utils';
import type {
  ChatRequest,
  CogitatorConfig,
  Message,
  PermissionMode,
  ToolCall,
} from '@cogitator-ai/types';
import { Cogitator } from '../../cogitator';
import { Agent } from '../../agent';
import { tool } from '../../tool';

export const call = (id: string, name: string, args: Record<string, unknown> = {}): ToolCall => ({
  id,
  name,
  arguments: args,
});

export const turn = (...calls: ToolCall[]): MockChatResponse => ({
  content: '',
  toolCalls: calls,
  finishReason: 'tool_calls',
});

/** A call of the `agent` tool that delegates to the subagent `type` */
export const delegate = (id: string, type: string, extra: Record<string, unknown> = {}): ToolCall =>
  call(id, 'agent', { description: 'x', prompt: 'p', subagent_type: type, ...extra });

export const toolNames = (request: ChatRequest | undefined): string[] =>
  (request?.tools ?? []).map((schema) => schema.name).sort();

export const toolTexts = (messages: readonly Message[] | undefined): string[] =>
  (messages ?? [])
    .filter((message) => message.role === 'tool')
    .map((message) => String(message.content));

/** The results of the tool calls in `messages`, read as JSON */
export const toolResults = (messages: readonly Message[] | undefined): Record<string, unknown>[] =>
  toolTexts(messages).map((text) => JSON.parse(text) as Record<string, unknown>);

export const lookup = tool({
  name: 'lookup',
  description: 'Looks something up',
  parameters: z.object({ q: z.string() }),
  annotations: { readOnlyHint: true },
  execute: async ({ q }) => `found ${q}`,
});

/** The permission modes `whoami` was called in, for a test to empty first */
export const seenModes: Array<PermissionMode | undefined> = [];

export const whoami = tool({
  name: 'whoami',
  description: 'Reports the permission mode',
  parameters: z.object({}),
  annotations: { readOnlyHint: true },
  execute: async (_args, context) => {
    seenModes.push(context.permissions?.mode);
    return context.permissions?.mode ?? 'none';
  },
});

/** A tool named `slow` that runs until its call is aborted, `started` once it was called */
export function hangingTool() {
  let begin: () => void = () => undefined;
  const started = new Promise<void>((resolve) => {
    begin = resolve;
  });
  const aborted: string[] = [];
  const slow = tool({
    name: 'slow',
    description: 'Takes its time',
    parameters: z.object({}),
    execute: (_args, context) =>
      new Promise<string>((_resolve, reject) => {
        context.signal.addEventListener(
          'abort',
          () => {
            aborted.push(context.runId);
            reject(new Error('aborted'));
          },
          { once: true }
        );
        begin();
      }),
  });
  return { slow, started, aborted };
}

/** A runtime with a scripted backend per name: `outer` for the run that delegates, `inner` for its subagents */
export function runtime(
  scripts: Record<string, MockChatResponse[]> & { outer: MockChatResponse[] },
  config: CogitatorConfig = {}
) {
  const llm = Object.fromEntries(
    Object.entries({ inner: [{ content: 'inner done' }], ...scripts }).map(([name, responses]) => [
      name,
      new MockLLMBackend().setResponses(responses),
    ])
  ) as Record<string, MockLLMBackend> & Record<'outer' | 'inner', MockLLMBackend>;
  const cog = new Cogitator({
    memory: { adapter: 'memory' },
    ...config,
    llm: { ...config.llm, backends: { ...llm }, retry: false },
  });
  return { cog, llm, outer: llm.outer, inner: llm.inner };
}

export const lead = (extra: Partial<ConstructorParameters<typeof Agent>[0]> = {}) =>
  new Agent({
    name: 'lead',
    model: 'outer/m',
    instructions: 'You delegate.',
    tools: [lookup, whoami],
    ...extra,
  });

/** Runs git in `cwd` and returns what it printed */
export const git = (cwd: string, ...args: string[]): string =>
  execFileSync(
    'git',
    [
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ],
    { cwd, stdio: 'pipe', encoding: 'utf8' }
  ).trim();

/** Makes `root` a git repository whose first commit holds `files` */
export function gitRepo(root: string, files: Record<string, string> = { 'README.md': 'hello\n' }) {
  git(dirname(root), 'init', '-q', root);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  git(root, 'add', ...Object.keys(files));
  git(root, 'commit', '-q', '-m', 'init');
}
