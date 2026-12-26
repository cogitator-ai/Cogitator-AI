import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, defineConfig, type LoadConfigOptions } from '../config';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cfg-load-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function loadYaml(yaml: string, options: LoadConfigOptions = { skipEnv: true }) {
  const configPath = join(dir, 'config.yaml');
  writeFileSync(configPath, yaml);
  return loadConfig({ configPath, ...options });
}

describe('loadConfig', () => {
  it('puts overrides over the environment and the environment over the file', () => {
    const yaml = 'llm:\n  defaultModel: yaml-model\n';
    const env = { COGITATOR_LLM_DEFAULT_MODEL: 'env-model' };

    expect(loadYaml(yaml, { env: {} }).llm?.defaultModel).toBe('yaml-model');
    expect(loadYaml(yaml, { env }).llm?.defaultModel).toBe('env-model');
    expect(
      loadYaml(yaml, { env, overrides: { llm: { defaultModel: 'override-model' } } }).llm
        ?.defaultModel
    ).toBe('override-model');
  });

  it('skips the environment and the file on request', () => {
    const yaml = 'llm:\n  defaultModel: yaml-model\n';
    const env = { COGITATOR_LLM_DEFAULT_MODEL: 'env-model', OLLAMA_HOST: 'gpu-box' };

    expect(loadYaml(yaml, { env, skipEnv: true })).toEqual({ llm: { defaultModel: 'yaml-model' } });
    expect(loadYaml(yaml, { env: {}, skipYaml: true })).toEqual({});
  });

  it('merges nested objects and replaces arrays', () => {
    const config = loadYaml(
      `
llm:
  providers:
    openai:
      apiKey: yaml-key
    ollama:
      baseUrl: http://localhost:11434
permissions:
  allow: [Read, Write]
`,
      {
        skipEnv: true,
        overrides: {
          llm: {
            providers: { openai: { apiKey: 'override-key', baseUrl: 'https://custom.com' } },
          },
          permissions: { allow: ['Grep'] },
        },
      }
    );

    expect(config).toEqual({
      llm: {
        providers: {
          openai: { apiKey: 'override-key', baseUrl: 'https://custom.com' },
          ollama: { baseUrl: 'http://localhost:11434' },
        },
      },
      permissions: { allow: ['Grep'] },
    });
  });

  it('keeps a YAML Ollama baseUrl when only OLLAMA_API_KEY is in the environment', () => {
    expect(
      loadYaml('llm:\n  providers:\n    ollama:\n      baseUrl: http://gpu-box:11434\n', {
        env: { OLLAMA_API_KEY: 'key' },
      }).llm?.providers?.ollama
    ).toEqual({ baseUrl: 'http://gpu-box:11434', apiKey: 'key' });
  });

  it('names the field of a validation error', () => {
    expect(() => defineConfig({ deploy: { port: 70000 } })).toThrow(
      /Invalid configuration[^]*deploy\.port/
    );
    expect(() => loadYaml('llm:\n  defaultProvider: invalid\n')).toThrow(
      /Invalid configuration[^]*llm\.defaultProvider/
    );
  });

  it('ignores prototype-polluting keys during merge', () => {
    const config = loadYaml('__proto__:\n  polluted: true\nllm:\n  defaultModel: x\n');
    expect(config.llm?.defaultModel).toBe('x');
    expect(Object.prototype).not.toHaveProperty('polluted');
  });

  it('reads the file references, COGITATOR_* and shared variables from env, not process.env', () => {
    const config = loadYaml(
      'llm:\n  defaultModel: ${CHAT_MODEL:-ollama/qwen3:8b}\nmemory:\n  embedding:\n    provider: ollama\n    baseUrl: ${EMBED_URL:-http://localhost:11434}\n',
      {
        env: {
          CHAT_MODEL: 'ollama/llama3.2',
          EMBED_URL: 'http://ollama:11434',
          COGITATOR_LLM_DEFAULT_PROVIDER: 'ollama',
          OLLAMA_HOST: 'gpu-box',
        },
      }
    );

    expect(config.llm?.defaultModel).toBe('ollama/llama3.2');
    expect(config.llm?.defaultProvider).toBe('ollama');
    expect(config.llm?.providers?.ollama?.baseUrl).toBe('http://gpu-box:11434');
    expect(config.memory?.embedding).toMatchObject({ baseUrl: 'http://ollama:11434' });
  });
});

describe('sections of the config file', () => {
  it('keeps the multitask strategy and durable runs, from a file and from defineConfig', () => {
    expect(
      loadYaml(
        'multitaskStrategy: rollback\ndurable:\n  leaseMs: 30000\n  owner: worker-1\n  onStoreError: continue\n  storeRetries: 5\n'
      )
    ).toEqual({
      multitaskStrategy: 'rollback',
      durable: { leaseMs: 30000, owner: 'worker-1', onStoreError: 'continue', storeRetries: 5 },
    });
    expect(defineConfig({ multitaskStrategy: 'enqueue', durable: true })).toEqual({
      multitaskStrategy: 'enqueue',
      durable: true,
    });
  });

  const permissionsYaml = `
limits:
  maxTokensPerRun: 20000
  onExceeded: interrupt
permissions:
  mode: acceptEdits
  allow:
    - Bash(npm test *)
    - Read(src/**)
  ask:
    - Bash(git push *)
  deny:
    - Read(./.env)
  settings:
    root: \${PROJECT_ROOT:-/srv/app}
    userDirs: [/home/ci/.claude]
    layers: [project, local]
    trusted: false
  classifier:
    model: anthropic/claude-haiku-4-5
    timeout: 10000
    transcriptMessages: 8
  rememberIn: session
  rememberLayers: [session, local]
budget:
  session:
    maxCostUsd: 2.5
    maxTokens: 400000
  agent:
    maxToolCalls: 50
  warnAt: 0.75
  allowRaise: false
`;

  it('keeps permissions, budgets and limits.onExceeded through a YAML file and the environment', () => {
    const config = loadYaml(permissionsYaml, {
      env: { PROJECT_ROOT: '/work/repo', COGITATOR_LLM_DEFAULT_MODEL: 'ollama/qwen3:8b' },
    });

    expect(config.limits).toEqual({ maxTokensPerRun: 20000, onExceeded: 'interrupt' });
    expect(config.permissions).toEqual({
      mode: 'acceptEdits',
      allow: ['Bash(npm test *)', 'Read(src/**)'],
      ask: ['Bash(git push *)'],
      deny: ['Read(./.env)'],
      settings: {
        root: '/work/repo',
        userDirs: ['/home/ci/.claude'],
        layers: ['project', 'local'],
        trusted: false,
      },
      classifier: { model: 'anthropic/claude-haiku-4-5', timeout: 10000, transcriptMessages: 8 },
      rememberIn: 'session',
      rememberLayers: ['session', 'local'],
    });
    expect(config.budget).toEqual({
      session: { maxCostUsd: 2.5, maxTokens: 400000 },
      agent: { maxToolCalls: 50 },
      warnAt: 0.75,
      allowRaise: false,
    });
    expect(config.llm?.defaultModel).toBe('ollama/qwen3:8b');
  });

  it('keeps permissions through defineConfig and overrides, settings as true or a mode of its own', () => {
    expect(
      defineConfig({
        permissions: { mode: 'dontAsk', settings: true, deny: ['Bash(rm *)'] },
        budget: { session: { maxCostUsd: 1 } },
        limits: { onExceeded: 'throw' },
      })
    ).toMatchObject({
      permissions: { mode: 'dontAsk', settings: true, deny: ['Bash(rm *)'] },
      budget: { session: { maxCostUsd: 1 } },
      limits: { onExceeded: 'throw' },
    });

    const config = loadYaml('permissions:\n  mode: plan\n  allow: [Read]\n', {
      skipEnv: true,
      overrides: { permissions: { mode: 'bypassPermissions' } },
    });
    expect(config.permissions).toEqual({ mode: 'bypassPermissions', allow: ['Read'] });
  });

  it('keeps hooks and project instructions through a YAML file', () => {
    const config = loadYaml(`
hooks:
  settings:
    root: /srv/app
    trustedRoots: [/srv/app]
  promptModel: ollama/qwen3:8b
  allowedHttpHookUrls: ['https://hooks.example.com/*']
  env:
    allow: [PATH, HOME]
  hooks:
    PreToolUse:
      - matcher: Bash
        hooks:
          - type: command
            command: node
            args: ['$\${CLAUDE_PROJECT_DIR}/.claude/hooks/guard.js']
            timeout: 30
          - type: http
            url: https://hooks.example.com/pre
    Stop:
      - hooks:
          - type: prompt
            prompt: Are all tasks done? $ARGUMENTS
instructions:
  projectFiles:
    maxChars: 16000
    allowImportsFrom: [/srv/shared]
`);
    expect(config.hooks).toEqual({
      settings: { root: '/srv/app', trustedRoots: ['/srv/app'] },
      promptModel: 'ollama/qwen3:8b',
      allowedHttpHookUrls: ['https://hooks.example.com/*'],
      env: { allow: ['PATH', 'HOME'] },
      hooks: {
        PreToolUse: [
          {
            matcher: 'Bash',
            hooks: [
              {
                type: 'command',
                command: 'node',
                args: ['$' + '{CLAUDE_PROJECT_DIR}/.claude/hooks/guard.js'],
                timeout: 30,
              },
              { type: 'http', url: 'https://hooks.example.com/pre' },
            ],
          },
        ],
        Stop: [{ hooks: [{ type: 'prompt', prompt: 'Are all tasks done? $ARGUMENTS' }] }],
      },
    });
    expect(config.instructions).toEqual({
      projectFiles: { maxChars: 16000, allowImportsFrom: ['/srv/shared'] },
    });
  });

  it('keeps subagents and commands through a YAML file', () => {
    const config = loadYaml(`
llm:
  modelAliases:
    sonnet: anthropic/claude-sonnet-5
subagents:
  files:
    root: /srv/app
    trusted: true
  approvalMode: bubble
  maxDepth: 2
  messages: conversation
  agents:
    reviewer:
      description: Reviews code
      prompt: You review.
      tools: [Read, Grep]
      permissionMode: plan
      maxTurns: 6
commands:
  files: true
  commands:
    standup: Summarize $ARGUMENTS
    fix:
      template: Fix issue $0
      allowedTools: ['Bash(gh *)']
      disallowedTools: [Write]
      effort: high
`);
    expect(config.llm?.modelAliases).toEqual({ sonnet: 'anthropic/claude-sonnet-5' });
    expect(config.subagents).toEqual({
      files: { root: '/srv/app', trusted: true },
      approvalMode: 'bubble',
      maxDepth: 2,
      messages: 'conversation',
      agents: {
        reviewer: {
          description: 'Reviews code',
          prompt: 'You review.',
          tools: ['Read', 'Grep'],
          permissionMode: 'plan',
          maxTurns: 6,
        },
      },
    });
    expect(config.commands).toEqual({
      files: true,
      commands: {
        standup: 'Summarize $ARGUMENTS',
        fix: {
          template: 'Fix issue $0',
          allowedTools: ['Bash(gh *)'],
          disallowedTools: ['Write'],
          effort: 'high',
        },
      },
    });
  });

  it('keeps plugins through a YAML file', () => {
    const config = loadYaml(`
experimental_plugins:
  dirs: [./plugins/review]
  installed: false
  settings:
    root: /srv/app
    trusted: true
  enabled:
    review@inline: true
    noisy@team: false
  options:
    review@inline:
      level: 2
      strict: true
  permissions:
    deny: ['WebFetch(domain:internal.example.com)']
  isolation:
    maxHeapMb: 128
  watch:
    debounceMs: 500
`);
    expect(config.experimental_plugins).toEqual({
      dirs: ['./plugins/review'],
      installed: false,
      settings: { root: '/srv/app', trusted: true },
      enabled: { 'review@inline': true, 'noisy@team': false },
      options: { 'review@inline': { level: 2, strict: true } },
      permissions: { deny: ['WebFetch(domain:internal.example.com)'] },
      isolation: { maxHeapMb: 128 },
      watch: { debounceMs: 500 },
    });
  });

  it('keeps triggers through a YAML file', () => {
    const config = loadYaml(`
experimental_triggers:
  pollInterval: 500
  maxQueued: 3
  routines:
    - id: digest
      prompt: Summarize the news
      target: { agent: assistant }
      overlap: queue
      catchUp: none
      triggers:
        - { kind: cron, cron: '0 9 * * 1-5', timezone: Europe/Moscow }
        - { kind: github, secret: { env: GITHUB_WEBHOOK_SECRET }, events: [pull_request.opened] }
`);
    expect(config.experimental_triggers).toEqual({
      pollInterval: 500,
      maxQueued: 3,
      routines: [
        {
          id: 'digest',
          prompt: 'Summarize the news',
          target: { agent: 'assistant' },
          overlap: 'queue',
          catchUp: 'none',
          triggers: [
            { kind: 'cron', cron: '0 9 * * 1-5', timezone: 'Europe/Moscow' },
            {
              kind: 'github',
              secret: { env: 'GITHUB_WEBHOOK_SECRET' },
              events: ['pull_request.opened'],
            },
          ],
        },
      ],
    });
  });

  it.each([
    ['an unknown multitask strategy', 'multitaskStrategy: later\n', /multitaskStrategy/],
    ['a negative lease', 'durable:\n  leaseMs: -1\n', /durable/],
    ['an unknown store policy', 'durable:\n  onStoreError: ignore\n', /durable/],
    ['negative store retries', 'durable:\n  storeRetries: -1\n', /durable/],
    ['a fraction of a store retry', 'durable:\n  storeRetries: 1.5\n', /durable/],
    ['too many store retries', 'durable:\n  storeRetries: 99\n', /durable/],
    ['an unknown mode', 'permissions:\n  mode: yolo\n', /permissions\.mode/],
    ['a rule that is not text', 'permissions:\n  allow: [42]\n', /permissions\.allow/],
    ['a layer it cannot save to', 'permissions:\n  rememberIn: managed\n', /rememberIn/],
    ['a classifier without a model', 'permissions:\n  classifier:\n    timeout: 5\n', /model/],
    ['a negative budget', 'budget:\n  session:\n    maxCostUsd: -1\n', /maxCostUsd/],
    ['a warning share over 1', 'budget:\n  warnAt: 2\n', /warnAt/],
    ['an unknown onExceeded', 'limits:\n  onExceeded: ignore\n', /onExceeded/],
    [
      'an unknown hook handler type',
      'hooks:\n  hooks:\n    Stop:\n      - hooks:\n          - type: agent\n',
      /hooks/,
    ],
    ['an unknown hook event', 'hooks:\n  hooks:\n    Nope: []\n', /hooks/],
    ['a negative file limit', 'instructions:\n  projectFiles:\n    maxChars: -1\n', /maxChars/],
    [
      'an unknown trigger kind',
      'experimental_triggers:\n  routines:\n    - { id: x, prompt: p, target: { agent: a }, triggers: [{ kind: telepathy }] }\n',
      /triggers/,
    ],
  ])('refuses %s', (_name, yaml, problem) => {
    expect(() => loadYaml(yaml)).toThrow(problem);
  });
});
