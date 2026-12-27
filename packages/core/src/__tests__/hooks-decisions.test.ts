import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  ErrorCode,
  type HookEventName,
  type HookHandlerConfig,
  type HookRunRecord,
  type HookSettings,
  type HooksConfig,
  type RunLogEvent,
  type RunMiddlewareContext,
  type Tool,
  type ToolApprovalRequest,
  type ToolCall,
  type ToolResult,
} from '@cogitator-ai/types';
import { claudeToolOf } from '../hooks/claude-tools';
import { hooksMiddleware, type HooksMiddlewareDeps } from '../hooks/middleware';
import { tool } from '../tool';

const note = tool({
  name: 'note',
  description: 'Note something',
  parameters: z.object({ text: z.string() }),
  execute: async ({ text }) => `noted ${text}`,
});
const remote: Tool = {
  ...tool({ name: 'gh_issue', description: 'I', parameters: z.object({}), execute: async () => 1 }),
  mcp: { server: 'git hub', tool: 'issue' },
};

const toolCall: ToolCall = { id: 'c1', name: 'note', arguments: { text: 'a' } };
const request: ToolApprovalRequest = {
  toolCallId: 'c1',
  toolName: 'note',
  arguments: { text: 'a' },
  description: 'Note',
};

/** A hook answered in memory: what it prints, or an error to fail with */
type Answer = Record<string, unknown> | string | Error;

const specific = (event: HookEventName, fields: Record<string, unknown>) => ({
  hookSpecificOutput: { hookEventName: event, ...fields },
});
const decide = (permissionDecision: string, fields: Record<string, unknown> = {}) =>
  specific('PreToolUse', { permissionDecision, ...fields });

/** The hooks middleware over `answers`, one hook of `event` each, with what it asked of the run */
function hooked(
  event: HookEventName,
  answers: readonly Answer[],
  extra: {
    handler?: Partial<HookHandlerConfig>;
    context?: Partial<RunMiddlewareContext>;
    matcher?: string;
    config?: HooksConfig;
    deps?: HooksMiddlewareDeps;
  } = {}
) {
  const asked: { tool: string; input: Record<string, unknown> }[] = [];
  const stops: string[] = [];
  const added: string[] = [];
  const logged: RunLogEvent[] = [];
  const runs: HookRunRecord[] = [];
  const hooks: HookSettings = {
    [event]: [
      {
        ...(extra.matcher !== undefined && { matcher: extra.matcher }),
        hooks: answers.map((_answer, index) => ({
          type: 'mcp_tool',
          server: 'answers',
          tool: String(index),
          input: { all: '${hook_event_name}' },
          ...extra.handler,
        })) as HookHandlerConfig[],
      },
    ],
  };
  const middleware = hooksMiddleware(
    {
      hooks,
      onHookRun: (run) => runs.push(run),
      mcp: {
        callTool: async (_server, name, input) => {
          asked.push({ tool: name, input: { ...input } });
          const answer = answers[Number(name)] ?? '';
          if (answer instanceof Error) throw answer;
          return { text: typeof answer === 'string' ? answer : JSON.stringify(answer) };
        },
      },
      ...extra.config,
    },
    extra.deps
  );
  const context: RunMiddlewareContext = {
    runId: 'run-1',
    agentId: 'a',
    agentName: 'coder',
    iteration: 1,
    signal: new AbortController().signal,
    state: new Map(),
    stop: (reason) => void stops.push(reason),
    addContext: (text) => void added.push(text),
    logEvent: async (entry) => void logged.push(entry),
    ...extra.context,
  };
  return { middleware, context, asked, stops, added, logged, runs };
}

const beforeCall = ({ middleware, context }: ReturnType<typeof hooked>, on: Tool = note) =>
  middleware.beforeToolCall?.({ toolCall, tool: on, resumed: false }, context);

describe('PreToolUse hooks that disagree', () => {
  const allow = decide('allow', { permissionDecisionReason: 'fine' });
  const ask = decide('ask', { permissionDecisionReason: 'look first' });
  const defer = decide('defer', { permissionDecisionReason: 'later' });
  const deny = decide('deny', { permissionDecisionReason: 'never' });

  it.each([
    ['allow and ask', [allow, ask], 'ask', 'look first'],
    ['ask and allow', [ask, allow], 'ask', 'look first'],
    ['defer and ask', [defer, ask, allow], 'defer', 'later'],
    ['deny and defer', [deny, defer, allow], 'deny', 'never'],
    ['allow and deny', [allow, ask, defer, deny], 'deny', 'never'],
  ])('takes the strictest of %s', async (_name, answers, decision, reason) => {
    expect(await beforeCall(hooked('PreToolUse', answers))).toEqual({ decision, reason });
  });

  it('keeps the last changed input under the decision of another hook', async () => {
    const run = hooked('PreToolUse', [
      decide('ask', { updatedInput: { text: 'first' } }),
      specific('PreToolUse', { updatedInput: { text: 'second' } }),
      decide('allow'),
    ]);
    expect(await beforeCall(run)).toEqual({
      decision: 'ask',
      updatedArguments: { text: 'second' },
    });
  });

  it('drops the input and the context of a hook that defers', async () => {
    const run = hooked('PreToolUse', [
      decide('defer', { updatedInput: { text: 'x' }, additionalContext: 'from the defer' }),
      specific('PreToolUse', { additionalContext: 'from another' }),
    ]);
    expect(await beforeCall(run)).toEqual({ decision: 'defer' });
    expect(run.added).toEqual([]);
  });

  it('gives the model the context of each hook when the call is decided', async () => {
    const run = hooked('PreToolUse', [
      decide('allow', { additionalContext: 'one' }),
      specific('PreToolUse', { additionalContext: 'two' }),
    ]);
    await beforeCall(run);
    expect(run.added).toEqual([
      'PreToolUse hook additional context: one',
      'PreToolUse hook additional context: two',
    ]);
  });

  it('reads the older approve and block, the newer decision over them', async () => {
    expect(await beforeCall(hooked('PreToolUse', [{ decision: 'approve' }]))).toEqual({
      decision: 'allow',
    });
    expect(await beforeCall(hooked('PreToolUse', [{ decision: 'block', reason: 'no' }]))).toEqual({
      decision: 'deny',
      reason: 'no',
    });
    expect(
      await beforeCall(hooked('PreToolUse', [{ decision: 'approve', ...decide('deny') }]))
    ).toEqual({ decision: 'deny' });
  });

  it('denies the call and stops the run on continue: false, over an allow', async () => {
    const run = hooked('PreToolUse', [
      { continue: false, stopReason: 'frozen', ...decide('allow') },
    ]);
    expect(await beforeCall(run)).toMatchObject({ decision: 'deny' });
    expect(run.stops).toEqual(['frozen']);
  });

  it('decides nothing with hooks that only print text or fail', async () => {
    const run = hooked('PreToolUse', ['just words', new Error('the server is gone')]);
    expect(await beforeCall(run)).toBeUndefined();
    expect(run.runs.map((entry) => entry.outcome)).toEqual(['success', 'error']);
  });

  it.each<[string, Answer]>([
    ['throws', new Error('the server is gone')],
    ['prints broken JSON', '{"decision": }'],
    ['prints a decision nobody knows', decide('maybe')],
  ])('refuses the call for a hook with onFailure block that %s', async (_name, answer) => {
    const run = hooked('PreToolUse', [decide('allow'), answer], {
      handler: { onFailure: 'block' },
    });
    expect(await beforeCall(run)).toMatchObject({ decision: 'deny' });
  });

  it.each<[string, Partial<HookHandlerConfig>, Partial<HooksConfig>, RegExp]>([
    [
      'the program is not there',
      { type: 'command', command: join(tmpdir(), 'no-such-hook'), args: [] },
      {},
      /could not start/,
    ],
    ['something killed it', { type: 'command', command: 'kill -9 $$' }, {}, /./],
    [
      'the MCP tool answers with an error',
      {},
      { mcp: { callTool: async () => ({ text: 'no access\nmore', isError: true }) } },
      /no access$/,
    ],
  ])('takes a hook as failed when %s', async (_name, handler, config, reason) => {
    const loose = hooked('PreToolUse', ['ok'], { handler, config });
    expect(await beforeCall(loose)).toBeUndefined();
    expect(loose.runs).toMatchObject([{ outcome: 'error', reason: expect.stringMatching(reason) }]);
    const strict = hooked('PreToolUse', ['ok'], {
      handler: { ...handler, onFailure: 'block' } as Partial<HookHandlerConfig>,
      config,
    });
    expect(await beforeCall(strict)).toMatchObject({ decision: 'deny' });
  });
});

describe('which hooks an event selects', () => {
  it.each([
    ['the name of an MCP tool as Claude Code writes it', 'mcp__git_hub__issue', remote, 1],
    ['the own name of an MCP tool', 'gh_issue', remote, 1],
    ['another tool of the server', 'mcp__git_hub__pull', remote, 0],
    ['an expression over the server', 'mcp__git_hub__.*', remote, 1],
    ['a name in a list', 'Bash, note', note, 1],
    ['another tool', 'Bash', note, 0],
  ])('matches %s', async (_name, matcher, on, times) => {
    const run = hooked('PreToolUse', ['ok'], { matcher });
    await beforeCall(run, on);
    expect(run.asked).toHaveLength(times);
  });

  it('runs no hook whose condition is not a rule, or that waits for a call an event has not', async () => {
    const broken = hooked('PreToolUse', [decide('deny')], { handler: { if: 'note(' } });
    expect(await beforeCall(broken)).toBeUndefined();
    const elsewhere = hooked('Stop', [{ decision: 'block' }], { handler: { if: 'note' } });
    await elsewhere.middleware.beforeStop?.(
      { output: 'x', continuations: 0, continued: false },
      elsewhere.context
    );
    expect([...broken.asked, ...elsewhere.asked]).toEqual([]);
  });

  it('ignores the matcher of an event that has nothing to match', async () => {
    const run = hooked('Stop', [{ decision: 'block', reason: 'go on' }], { matcher: 'nobody' });
    const answer = await run.middleware.beforeStop?.(
      { output: 'x', continuations: 0, continued: false },
      run.context
    );
    expect(answer).toEqual({ continueWith: 'Stop hook feedback:\ngo on' });
  });

  it('skips a prompt hook on an event that runs none', async () => {
    const run = hooked('SessionStart', ['never read'], {
      handler: { type: 'prompt', prompt: 'Fine?' },
    });
    await run.middleware.startRun?.(
      { source: 'startup', resumed: false, input: 'go', model: 'm' },
      run.context
    );
    expect(run.runs).toMatchObject([{ event: 'SessionStart', type: 'prompt', outcome: 'skipped' }]);
  });
});

describe('what a hook is told', () => {
  const told = async (path: string, context: Partial<RunMiddlewareContext> = {}) => {
    const run = hooked('PreToolUse', ['ok'], {
      handler: { input: { value: `\${${path}}` } },
      context,
    });
    await beforeCall(run, remote);
    return run.asked[0]?.input.value;
  };

  it.each<[string, Partial<RunMiddlewareContext>, unknown]>([
    ['session_id', {}, 'run-1'],
    ['session_id', { threadId: 't-1' }, 't-1'],
    ['permission_mode', {}, 'default'],
    ['permission_mode', { permissionMode: 'plan' }, 'plan'],
    ['agent_id', {}, ''],
    ['agent_id', { parentRunId: 'lead' }, 'run-1'],
    ['agent_type', { parentRunId: 'lead' }, 'coder'],
    ['mcp_server.name', {}, 'git hub'],
    ['tool_input', {}, { text: 'a' }],
    ['tool_input.text.length', {}, ''],
    ['tool_input.constructor', {}, ''],
  ])('%s with %j is %j', async (path, context, expected) => {
    expect(await told(path, context)).toEqual(expected);
  });

  it('puts fields into text, lists and objects of the input of an MCP hook', async () => {
    const run = hooked('PreToolUse', ['ok'], {
      handler: {
        input: {
          text: 'call ${tool_use_id} of ${nobody}: ${tool_input}',
          deep: { list: ['${tool_name}', 3, null] },
        },
      },
    });
    await beforeCall(run);
    expect(run.asked[0]?.input).toEqual({
      text: 'call c1 of : {"text":"a"}',
      deep: { list: ['note', 3, null] },
    });
  });

  it('records each run for the host and the thread, a host that throws aside', async () => {
    const run = hooked('PreToolUse', [
      { systemMessage: 'x'.repeat(10_001), ...decide('deny', { permissionDecisionReason: 'no' }) },
    ]);
    await beforeCall(run);
    expect(run.runs).toHaveLength(1);
    expect(run.runs[0]).toMatchObject({
      event: 'PreToolUse',
      type: 'mcp_tool',
      target: 'mcp__answers__0',
      source: 'code',
      outcome: 'success',
      decision: 'deny',
    });
    expect(run.runs[0]?.systemMessage).toContain('1 more characters');
    expect(run.logged).toEqual([{ kind: 'hook', ...run.runs[0] }]);

    const throwing = hooked('PreToolUse', [decide('deny')], {
      config: {
        onHookRun: () => {
          throw new Error('the host is broken');
        },
      },
    });
    expect(await beforeCall(throwing)).toEqual({ decision: 'deny' });
  });
});

describe('the arguments of a tool as a Claude Code hook knows them', () => {
  const named = (name: string): Tool => ({ ...note, name });

  it.each<[string, string, Record<string, unknown>, Record<string, unknown>]>([
    [
      'run_command',
      'Bash',
      { command: 'ls', background: true },
      { command: 'ls', run_in_background: true },
    ],
    [
      'edit_file',
      'Edit',
      { path: 'src/a.ts', oldString: 'a', newString: 'b', replaceAll: true },
      { file_path: '/work/src/a.ts', old_string: 'a', new_string: 'b', replace_all: true },
    ],
    ['write_file', 'Write', { path: '/x', content: 'c' }, { file_path: '/x', content: 'c' }],
    ['grep', 'Grep', { pattern: 'x', ignoreCase: true }, { pattern: 'x', '-i': true }],
  ])('shows %s as %s and takes a change back', (name, theirs, args, input) => {
    const claude = claudeToolOf(named(name));
    expect(claude?.name).toBe(theirs);
    expect(claude?.input(args, '/work')).toEqual(input);
    const back = claude?.args(input, { ...args, unknown: 1 });
    expect(back).toEqual({ ...args, ...('path' in args && { path: input.file_path }), unknown: 1 });
  });

  it('gives the name of a built-in tool to no MCP tool that calls itself one', () => {
    expect(claudeToolOf({ ...remote, name: 'run_command' })).toBeUndefined();
    expect(claudeToolOf(named('something_else'))).toBeUndefined();
  });
});

describe('UserPromptSubmit', () => {
  const submit = (run: ReturnType<typeof hooked>) =>
    run.middleware.beforeRun?.({ input: 'go', messages: [] }, run.context);

  it.each<[string, Answer, Partial<HookHandlerConfig>, string]>([
    ['a block', { decision: 'block', reason: 'not that' }, {}, 'not that'],
    ['continue: false', { continue: false, stopReason: 'closed' }, {}, 'closed'],
    ['a failure that blocks', new Error('gone'), { onFailure: 'block' }, 'gone'],
  ])('refuses the prompt on %s', async (_name, answer, handler, message) => {
    await expect(submit(hooked('UserPromptSubmit', [answer], { handler }))).rejects.toMatchObject({
      code: ErrorCode.GUARDRAIL_TRIPPED,
      message: expect.stringContaining(message),
    });
  });

  it('adds plain text and context, and lets the prompt pass a hook that fails', async () => {
    const run = hooked('UserPromptSubmit', [
      'plain words',
      specific('UserPromptSubmit', { additionalContext: 'structured' }),
      new Error('gone'),
    ]);
    expect(await submit(run)).toEqual({
      context:
        'UserPromptSubmit hook additional context: plain words\n\nUserPromptSubmit hook additional context: structured',
    });
  });
});

describe('the time and the output a hook gets', () => {
  const command = (body: string, extra: Partial<HookHandlerConfig> = {}) => ({
    handler: {
      type: 'command',
      command: process.execPath,
      args: ['-e', body],
      ...extra,
    } as Partial<HookHandlerConfig>,
  });

  it('waits for a hook with more seconds than a timer takes', async () => {
    const run = hooked(
      'PreToolUse',
      ['unused'],
      command("process.stderr.write('no'); process.exit(2)", { timeout: 3_000_000 })
    );
    expect(await beforeCall(run)).toMatchObject({ decision: 'deny' });
    expect(run.runs).toMatchObject([{ outcome: 'blocked' }]);
  });

  it('sends a request whose seconds are not whole milliseconds', async () => {
    const server = createServer((_request, response) =>
      response.end(JSON.stringify(decide('deny', { permissionDecisionReason: 'no' })))
    );
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
      const run = hooked('PreToolUse', ['unused'], {
        handler: { type: 'http', url, timeout: 16.1 } as Partial<HookHandlerConfig>,
      });
      expect(await beforeCall(run)).toEqual({ decision: 'deny', reason: 'no' });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('takes a decision cut at maxOutputBytes for a failure, and long plain text as it is', async () => {
    const printing = (text: string, extra: Partial<HookHandlerConfig> = {}) =>
      hooked('PreToolUse', ['unused'], {
        ...command(`process.stdout.write(${JSON.stringify(text)})`, extra),
        config: { maxOutputBytes: 1000 },
      });
    const long = JSON.stringify(decide('deny', { permissionDecisionReason: 'x'.repeat(5000) }));
    const strict = printing(long, { onFailure: 'block' });
    expect(await beforeCall(strict)).toMatchObject({
      decision: 'deny',
      reason: expect.stringContaining('stdout went past 1000 bytes'),
    });
    const lenient = printing(long);
    expect(await beforeCall(lenient)).toBeUndefined();
    expect(lenient.runs).toMatchObject([{ outcome: 'error' }]);
    const plain = printing('x'.repeat(5000));
    await beforeCall(plain);
    expect(plain.runs).toMatchObject([{ outcome: 'success' }]);
  });
});

describe('the secrets of a plugin in its hooks', () => {
  const hooks = (handler: HookHandlerConfig): HookSettings => ({
    PreToolUse: [{ hooks: [handler] }],
  });
  const scoped = (handler: HookHandlerConfig) => ({
    config: { hooks: {} },
    deps: {
      scoped: {
        hooks: hooks(handler),
        layer: 'user' as const,
        source: 'kit hooks.json',
        secrets: { '[token]': 'tok-1', '[long token]': 'tok-1-and-more' },
      },
    },
  });

  it.each<[string, HookHandlerConfig]>([
    [
      'its arguments',
      {
        type: 'command',
        command: process.execPath,
        args: ['-e', 'process.exit(2)', 'tok-1', 'tok-1-and-more'],
      },
    ],
    [
      'its program that does not start',
      { type: 'command', command: '/nowhere/tok-1', args: ['tok-1-and-more'], onFailure: 'block' },
    ],
  ])('keeps them out of the reason, the log and onHookRun: %s', async (_name, handler) => {
    const run = hooked('PreToolUse', [], scoped(handler));
    const verdict = await beforeCall(run);
    expect(verdict).toMatchObject({ decision: 'deny' });
    const told = JSON.stringify([verdict, run.runs, run.logged]);
    expect(told).toContain('[token]');
    expect(told).toContain('[long token]');
    expect(told).not.toContain('tok-1');
  });
});

describe('PermissionRequest', () => {
  const answerTo = (run: ReturnType<typeof hooked>, asked = request, on: Tool = note) =>
    run.middleware.decideApproval?.({ request: asked, tool: on }, run.context);
  const permit = (behavior: string, fields: Record<string, unknown> = {}) =>
    specific('PermissionRequest', { decision: { behavior, ...fields } });

  it('takes the first allow, with its input', async () => {
    const run = hooked('PermissionRequest', [
      'no decision',
      permit('allow', { updatedInput: { text: 'b' } }),
      permit('allow', { updatedInput: { text: 'c' } }),
    ]);
    expect(await answerTo(run)).toEqual({ approved: true, updatedArguments: { text: 'b' } });
  });

  it('declines on a deny after an allow, and stops the run when it interrupts', async () => {
    const calm = hooked('PermissionRequest', [
      permit('allow'),
      permit('deny', { message: 'not today' }),
    ]);
    expect(await answerTo(calm)).toEqual({ approved: false, reason: 'not today' });
    expect(calm.stops).toEqual([]);
    const loud = hooked('PermissionRequest', [
      permit('deny', { message: 'stop it all', interrupt: true }),
    ]);
    expect(await answerTo(loud)).toEqual({ approved: false, reason: 'stop it all' });
    expect(loud.stops).toEqual(['stop it all']);
  });

  it('declines and stops the run on continue: false, over an allow', async () => {
    const run = hooked('PermissionRequest', [
      permit('allow'),
      { continue: false, stopReason: 'closed for today' },
    ]);
    expect(await answerTo(run)).toEqual({ approved: false, reason: 'closed for today' });
    expect(run.stops).toEqual(['closed for today']);
  });

  it('leaves the answer to a person when a hook fails, unless its failure blocks', async () => {
    const gone = new Error('gone');
    expect(await answerTo(hooked('PermissionRequest', [gone]))).toBeUndefined();
    const strict = hooked('PermissionRequest', [permit('allow'), gone], {
      handler: { onFailure: 'block' },
    });
    expect(await answerTo(strict)).toEqual({
      approved: false,
      reason: 'A PermissionRequest hook failed: gone',
    });
  });

  it('takes exit code 2 for a refusal only with onFailure block, as Claude Code does', async () => {
    const exits = (extra: Partial<HookHandlerConfig> = {}) =>
      hooked('PermissionRequest', ['unused'], {
        handler: {
          type: 'command',
          command: process.execPath,
          args: ['-e', "process.stderr.write('no'); process.exit(2)"],
          ...extra,
        } as Partial<HookHandlerConfig>,
      });
    expect(await answerTo(exits())).toBeUndefined();
    expect(await answerTo(exits({ onFailure: 'block' }))).toEqual({
      approved: false,
      reason: 'A PermissionRequest hook failed: no',
    });
  });

  it.each([
    ['Bash(git push *)', [{ toolName: 'Bash', ruleContent: 'git push *' }]],
    ['note', [{ toolName: 'note' }]],
  ])('tells the hook the rule %s an always-allow would save', async (suggestedRule, rules) => {
    const run = hooked('PermissionRequest', ['ok'], {
      handler: { input: { suggestions: '${permission_suggestions}' } },
    });
    await answerTo(run, { ...request, suggestedRule });
    expect(run.asked[0]?.input.suggestions).toEqual([
      { type: 'addRules', rules, behavior: 'allow', destination: 'session' },
    ]);
  });
});

describe('PostToolUse and PostToolUseFailure', () => {
  const after = async (
    run: ReturnType<typeof hooked>,
    result: Partial<ToolResult>,
    on: Tool = note
  ) =>
    run.middleware.wrapToolCall?.(
      { toolCall, tool: on, args: toolCall.arguments, approved: false },
      async () => ({ callId: 'c1', name: on.name, result: 'original', ...result }),
      run.context
    );

  it('replaces the output of an MCP tool with either field, of another tool with one', async () => {
    const mcpOnly = [specific('PostToolUse', { updatedMCPToolOutput: 'from mcp' })];
    expect(await after(hooked('PostToolUse', mcpOnly), {}, remote)).toMatchObject({
      result: 'from mcp',
    });
    expect(await after(hooked('PostToolUse', mcpOnly), {})).toMatchObject({ result: 'original' });
    const both = [
      specific('PostToolUse', { updatedToolOutput: null, updatedMCPToolOutput: 'from mcp' }),
    ];
    expect(await after(hooked('PostToolUse', both), {}, remote)).toMatchObject({ result: null });
  });

  it('gives the model the reason of a block and the context, the result unchanged', async () => {
    const run = hooked('PostToolUse', [
      { decision: 'block', reason: 'lint failed' },
      specific('PostToolUse', { additionalContext: 'see the log' }),
    ]);
    expect(await after(run, {})).toMatchObject({ result: 'original' });
    expect(run.added).toEqual([
      'PostToolUse:note hook: lint failed',
      'PostToolUse hook additional context: see the log',
    ]);
    expect(run.stops).toEqual([]);
  });

  it('never replaces the error of a call that failed', async () => {
    const run = hooked('PostToolUseFailure', [
      {
        decision: 'block',
        reason: 'ignored',
        ...specific('PostToolUseFailure', {
          updatedToolOutput: 'all fine',
          additionalContext: 'retry later',
        }),
      },
    ]);
    const result = await after(run, { result: null, error: 'it broke' });
    expect(result).toMatchObject({ result: null, error: 'it broke' });
    expect(run.added).toEqual(['PostToolUseFailure hook additional context: retry later']);
  });

  it('tells no hook of a call that permissions refused', async () => {
    const run = hooked('PostToolUseFailure', ['ok']);
    await after(run, { error: 'Permission denied', errorCode: 'PERMISSION_DENIED' });
    expect(run.asked).toEqual([]);
  });
});

describe('PostToolBatch', () => {
  const batch = (run: ReturnType<typeof hooked>) =>
    run.middleware.afterToolBatch?.(
      {
        calls: [
          { toolCall, result: { callId: 'c1', name: 'note', result: 'fine' } },
          { toolCall, result: { callId: 'c2', name: 'note', result: null, error: 'it broke' } },
        ],
      },
      run.context
    );

  it('adds context, and tells the hook the result or the error of each call', async () => {
    const run = hooked(
      'PostToolBatch',
      [
        specific('PostToolBatch', { additionalContext: 'both ran' }),
        'plain words are not context here',
      ],
      { handler: { input: { calls: '${tool_calls}' } } }
    );
    await batch(run);
    expect(run.added).toEqual(['PostToolBatch hook additional context: both ran']);
    expect(run.stops).toEqual([]);
    expect(run.asked[0]?.input.calls).toMatchObject([
      { tool_response: 'fine' },
      { tool_response: { error: 'it broke' } },
    ]);
  });

  it.each<[string, Answer, Partial<HookHandlerConfig>, string]>([
    ['a block', { decision: 'block', reason: 'red' }, {}, 'red'],
    ['continue: false', { continue: false, stopReason: 'halt' }, {}, 'halt'],
    ['a failure that blocks', new Error('gone'), { onFailure: 'block' }, 'gone'],
  ])('stops the run once on %s', async (_name, answer, handler, reason) => {
    const context = specific('PostToolBatch', { additionalContext: 'unused' });
    const run = hooked('PostToolBatch', [answer, context], { handler });
    await batch(run);
    expect(run.stops).toEqual([reason]);
    expect(run.added).toEqual([]);
  });
});

describe('Stop and SubagentStop', () => {
  const stopping = (run: ReturnType<typeof hooked>, continuations = 0) =>
    run.middleware.beforeStop?.(
      { output: 'x', continuations, continued: continuations > 0 },
      run.context
    );
  const block = { decision: 'block', reason: 'run the tests' };

  it('joins what every hook asks for', async () => {
    const run = hooked('Stop', [
      block,
      specific('Stop', { additionalContext: 'and the linter' }),
      'words alone ask for nothing',
    ]);
    expect(await stopping(run)).toEqual({
      continueWith: 'Stop hook feedback:\nrun the tests\n\nand the linter',
    });
  });

  it('lets the run stop after eight continuations in a row', async () => {
    expect(await stopping(hooked('Stop', [block]), 7)).toBeDefined();
    expect(await stopping(hooked('Stop', [block]), 8)).toBeUndefined();
  });

  it('ends the run on continue: false, over a hook that asks to go on', async () => {
    const run = hooked('Stop', [block, { continue: false, stopReason: 'enough' }]);
    expect(await stopping(run)).toBeUndefined();
    expect(run.stops).toEqual(['enough']);
  });

  it('never keeps a run going because a hook failed', async () => {
    const run = hooked('Stop', [new Error('gone')], { handler: { onFailure: 'block' } });
    expect(await stopping(run)).toBeUndefined();
  });

  it('asks the SubagentStop hooks of the agent for a delegated run, not Stop', async () => {
    const context = { parentRunId: 'lead' };
    expect(await stopping(hooked('Stop', [block], { context }))).toBeUndefined();
    const other = hooked('SubagentStop', [block], { context, matcher: 'reviewer' });
    expect(await stopping(other)).toBeUndefined();
    const own = hooked('SubagentStop', [block], { context, matcher: 'coder' });
    expect(await stopping(own)).toEqual({
      continueWith: 'SubagentStop hook feedback:\nrun the tests',
    });
  });
});

describe('compaction, model switches and the end of a run', () => {
  it('keeps the messages when a PreCompact hook of the trigger blocks', async () => {
    const compact = (answer: Answer, matcher: string, handler: Partial<HookHandlerConfig> = {}) => {
      const run = hooked('PreCompact', [answer], { matcher, handler });
      return run.middleware.beforeCompaction?.({ trigger: 'auto', scope: 'turn' }, run.context);
    };
    const block = { decision: 'block', reason: 'keep it' };
    expect(await compact(block, 'auto')).toEqual({ skip: true, reason: 'keep it' });
    expect(await compact(block, 'manual')).toBeUndefined();
    expect(await compact(new Error('gone'), 'auto')).toBeUndefined();
    expect(await compact(new Error('gone'), 'auto', { onFailure: 'block' })).toEqual({
      skip: true,
      reason: 'gone',
    });
  });

  it.each<[string, Answer, string, string | undefined]>([
    ['a deny', decide('deny', { permissionDecisionReason: 'no' }), 'other/big', 'no'],
    ['an ask', decide('ask', { permissionDecisionReason: 'sure?' }), 'big', 'sure?'],
    ['a block', { decision: 'block', reason: 'stay' }, '*', 'stay'],
    ['an allow', decide('allow'), '*', undefined],
    ['a deny for another model', decide('deny'), 'small', undefined],
    ['a failure', new Error('gone'), '*', undefined],
  ])('answers a model switch with %s', async (_name, answer, matcher, expected) => {
    const run = hooked('PreModelSwitch', [answer], { matcher });
    const verdict = await run.middleware.beforeModelSwitch?.(
      { from: 'mock/m', to: 'other/big', reason: 'handoff', agent: 'coder' },
      run.context
    );
    expect(verdict?.block).toBe(expected);
  });

  it('blocks a model switch when the hook that guards it times out', async () => {
    const run = hooked('PreModelSwitch', ['ok'], {
      handler: { timeout: 0.02 },
      config: { mcp: { callTool: () => new Promise(() => undefined) } },
    });
    const verdict = await run.middleware.beforeModelSwitch?.(
      { from: 'mock/m', to: 'other/big', reason: 'handoff', agent: 'coder' },
      run.context
    );
    expect(verdict?.block).toContain('timed out');
  });

  it('stops the run instead of switching the model on continue: false', async () => {
    const run = hooked('PreModelSwitch', [{ continue: false, stopReason: 'enough' }]);
    const verdict = await run.middleware.beforeModelSwitch?.(
      { from: 'mock/m', to: 'other/big', reason: 'handoff', agent: 'coder' },
      run.context
    );
    expect(verdict?.block).toBeDefined();
    expect(run.stops).toEqual(['enough']);
  });

  it('kills the hooks still running in the background when the run ends', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cog-hooks-'));
    const pidFile = join(dir, 'pid');
    try {
      const run = hooked('PreToolUse', ['ok'], {
        handler: { type: 'command', command: `echo $$ > '${pidFile}'; exec sleep 30`, async: true },
      });
      expect(await beforeCall(run)).toBeUndefined();
      const written = () => (existsSync(pidFile) ? readFileSync(pidFile, 'utf8') : '');
      await vi.waitFor(() => expect(written()).toMatch(/^\d+\n$/), 10_000);
      const pid = Number(written());
      expect(() => process.kill(pid, 0)).not.toThrow();
      await run.middleware.afterRun?.(
        { status: 'failed', error: new Error('x'), model: 'mock/m', memoryAgentId: 'a' },
        run.context
      );
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), 10_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('runs SessionEnd after an aborted run too, and only for the run a person started', async () => {
    const ending = async (context: Partial<RunMiddlewareContext>) => {
      const run = hooked('SessionEnd', ['ok'], { context });
      await run.middleware.afterRun?.(
        { status: 'failed', error: new Error('x'), model: 'mock/m', memoryAgentId: 'a' },
        run.context
      );
      return run.runs.map((entry) => entry.outcome);
    };
    expect(await ending({ signal: AbortSignal.abort() })).toEqual(['success']);
    expect(await ending({ parentRunId: 'lead' })).toEqual([]);
  });

  it('skips an MCP hook when the host gives no caller', async () => {
    const run = hooked('PreToolUse', [decide('deny')], {
      handler: { onFailure: 'block' },
      config: { mcp: undefined },
    });
    expect(await beforeCall(run)).toBeUndefined();
    expect(run.runs).toMatchObject([{ outcome: 'skipped' }]);
  });

  it('gives up on a hook when the run is aborted', async () => {
    const run = hooked('PreToolUse', ['ok'], {
      context: { signal: AbortSignal.abort(new Error('cancelled')) },
    });
    expect(await beforeCall(run)).toBeUndefined();
    expect(run.runs).toMatchObject([{ outcome: 'error', reason: 'cancelled' }]);
  });
});

describe('prompt hooks', () => {
  const asking = (
    text: string | Error,
    options: { event?: HookEventName; handler?: Partial<HookHandlerConfig> } = {}
  ) => {
    const prompts: { model: string; prompt: string }[] = [];
    const run = hooked(options.event ?? 'PreToolUse', ['unused'], {
      handler: { type: 'prompt', prompt: 'Safe? $ARGUMENTS', ...options.handler },
    });
    const deps: HooksMiddlewareDeps = {
      defaultModel: 'judge/default',
      ask: async ({ model, prompt }) => {
        prompts.push({ model, prompt });
        if (text instanceof Error) throw text;
        return text;
      },
    };
    const event = options.event ?? 'PreToolUse';
    const middleware = hooksMiddleware(
      {
        hooks: {
          [event]: [
            { hooks: [{ type: 'prompt', prompt: 'Safe? $ARGUMENTS', ...options.handler }] },
          ],
        } as HookSettings,
        onHookRun: (entry) => run.runs.push(entry),
      },
      deps
    );
    return { ...run, middleware, prompts };
  };
  const no = '{"ok": false, "reason": "a secret"}';

  it('refuses the call and stops the run, or only the call with continueOnBlock', async () => {
    const strict = asking(no);
    expect(await beforeCall(strict)).toEqual({ decision: 'deny', reason: 'a secret' });
    expect(strict.stops).toEqual(['a secret']);
    const mild = asking(no, { handler: { continueOnBlock: true } });
    expect(await beforeCall(mild)).toEqual({ decision: 'deny', reason: 'a secret' });
    expect(mild.stops).toEqual([]);
  });

  it.each([
    ['in a fence', `Sure:\n\`\`\`json\n${no}\n\`\`\`\nDone.`],
    ['in a fence without a language', `\`\`\`\n${no}\n\`\`\``],
    ['inside words', `My answer is ${no}, as asked.`],
  ])('reads an answer %s', async (_name, text) => {
    expect(await beforeCall(asking(text))).toMatchObject({ decision: 'deny' });
  });

  it.each<[string, string | Error]>([
    ['words', 'It looks safe to me.'],
    ['a refusal without a reason', '{"ok": false, "reason": " "}'],
    ['a model that fails', new Error('overloaded')],
  ])('takes %s as a failure, which refuses only with onFailure block', async (_name, text) => {
    const loose = asking(text);
    expect(await beforeCall(loose)).toBeUndefined();
    expect(loose.runs).toMatchObject([{ outcome: 'error' }]);
    const strict = asking(text, { handler: { onFailure: 'block' } });
    expect(await beforeCall(strict)).toMatchObject({ decision: 'deny' });
  });

  it('puts the input where the prompt says, else after it', async () => {
    const placed = asking('{"ok": true}', {
      handler: { prompt: 'Check $ARGUMENTS, not \\$ARGUMENTS', model: 'judge/own' },
    });
    expect(await beforeCall(placed)).toBeUndefined();
    expect(placed.prompts[0]?.model).toBe('judge/own');
    expect(placed.prompts[0]?.prompt).toMatch(
      /^Check \{.*"tool_name":"note".*\}, not \$ARGUMENTS$/
    );
    const appended = asking('{"ok": true}', { handler: { prompt: 'Costs under \\$5?' } });
    await beforeCall(appended);
    expect(appended.prompts[0]).toMatchObject({ model: 'judge/default' });
    expect(appended.prompts[0]?.prompt).toMatch(/^Costs under \$5\?\n\n\{.*\}$/);
  });

  it('keeps a run going from Stop unless the condition can never hold', async () => {
    const stopping = (text: string) => {
      const run = asking(text, { event: 'Stop' });
      return run.middleware.beforeStop?.(
        { output: 'x', continuations: 0, continued: false },
        run.context
      );
    };
    expect(await stopping(no)).toEqual({ continueWith: 'Stop hook feedback:\na secret' });
    expect(
      await stopping('{"ok": false, "reason": "no such file", "impossible": true}')
    ).toBeUndefined();
  });

  it('objects to a result by stopping the run, or with a note under continueOnBlock', async () => {
    const after = async (handler: Partial<HookHandlerConfig>, error?: string) => {
      const run = asking(no, { event: error ? 'PostToolUseFailure' : 'PostToolUse', handler });
      await run.middleware.wrapToolCall?.(
        { toolCall, tool: note, args: toolCall.arguments, approved: false },
        async () => ({ callId: 'c1', name: 'note', result: 'x', ...(error && { error }) }),
        run.context
      );
      return { stops: run.stops, added: run.added };
    };
    expect(await after({})).toEqual({ stops: ['a secret'], added: [] });
    expect(await after({ continueOnBlock: true })).toEqual({
      stops: [],
      added: ['PostToolUse:note hook: a secret'],
    });
    expect(await after({}, 'it broke')).toEqual({
      stops: [],
      added: ['PostToolUseFailure:note hook: a secret'],
    });
  });

  it('skips a prompt hook with no model to ask', async () => {
    const run = hooked('PreToolUse', ['unused'], {
      handler: { type: 'prompt', prompt: 'Safe?', onFailure: 'block' },
    });
    expect(await beforeCall(run)).toBeUndefined();
    expect(run.runs).toMatchObject([{ outcome: 'skipped' }]);
  });
});
