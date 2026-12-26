import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const clack = vi.hoisted(() => {
  const answers: unknown[] = [];
  const take = (): unknown => {
    const value = answers.shift();
    if (value === undefined) throw new Error('No scripted answer left for the prompt');
    return value;
  };
  return {
    answers,
    take,
    spinner: { start: vi.fn(), stop: vi.fn(), error: vi.fn() },
    intro: vi.fn(),
    outro: vi.fn(),
    note: vi.fn(),
    cancel: vi.fn(),
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), success: vi.fn() },
  };
});

vi.mock('@clack/prompts', () => ({
  intro: clack.intro,
  outro: clack.outro,
  note: clack.note,
  cancel: clack.cancel,
  log: clack.log,
  text: vi.fn(async () => clack.take()),
  password: vi.fn(async () => clack.take()),
  select: vi.fn(async () => clack.take()),
  multiselect: vi.fn(async () => clack.take()),
  confirm: vi.fn(async () => clack.take()),
  spinner: () => clack.spinner,
  isCancel: () => false,
}));

import { parse } from 'yaml';
import { wizardCommand } from '../commands/wizard.js';

const MODEL_LIST = { models: [{ name: 'qwen3:8b', size: 1, modified_at: '' }] };

function headersOf(fetcher: ReturnType<typeof vi.fn>): Record<string, string> {
  const init = fetcher.mock.calls[0]?.[1] as RequestInit | undefined;
  return (init?.headers ?? {}) as Record<string, string>;
}

describe('cogitator wizard', () => {
  let dir: string;
  const saved = { ...process.env };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cli-wizard-ollama-'));
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    for (const key of Object.keys(process.env)) {
      if (/^(COGITATOR_|OLLAMA_|GATEWAY_)/.test(key)) delete process.env[key];
    }
    clack.answers.length = 0;
    clack.answers.push(
      true,
      'Alex',
      'jarvis',
      'ollama',
      'cloud',
      'http://wizard.example',
      'wizard-key',
      'ollama/qwen3:8b',
      [],
      [],
      false,
      '~/.cogitator/memory.db',
      'Be nice'
    );
  });

  afterEach(() => {
    wizardCommand.setOptionValue('edit', undefined);
    rmSync(dir, { recursive: true, force: true });
    process.env = { ...saved };
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    vi.restoreAllMocks();
  });

  async function runWizard(config: string, ...args: string[]): Promise<ReturnType<typeof vi.fn>> {
    writeFileSync(join(dir, 'cogitator.yml'), config);
    const fetchMock = vi.fn(async () => Response.json(MODEL_LIST));
    vi.stubGlobal('fetch', fetchMock);
    await wizardCommand.parseAsync(args, { from: 'user' });
    return fetchMock;
  }

  it('uses the URL and key it collected, never the ones the existing config holds', async () => {
    const fetchMock = await runWizard(
      [
        'llm:',
        '  providers:',
        '    ollama:',
        '      baseUrl: http://wizard.example',
        '      apiKey: config-key',
        '      headers:',
        '        X-Gateway-Key: secret',
        '',
      ].join('\n')
    );

    expect(fetchMock.mock.calls[0]?.[0]).toBe('http://wizard.example/api/tags');
    expect(headersOf(fetchMock)).toEqual({ Authorization: 'Bearer wizard-key' });
    expect(readFileSync(join(dir, '.env'), 'utf-8')).toContain('OLLAMA_API_KEY=wizard-key');
    expect(readFileSync(join(dir, 'cogitator.yml'), 'utf-8')).not.toContain('wizard-key');
    if (process.platform !== 'win32') {
      expect(statSync(join(dir, '.env')).mode & 0o777).toBe(0o600);
    }
  });

  it('does not fail when the cogitator.yml of the directory cannot be parsed', async () => {
    const fetchMock = await runWizard(
      ['limits:', '  maxConcurrentRuns: not-a-number', ''].join('\n')
    );

    expect(fetchMock.mock.calls[0]?.[0]).toBe('http://wizard.example/api/tags');
    expect(headersOf(fetchMock)).toEqual({ Authorization: 'Bearer wizard-key' });
  });

  it.each([
    [
      'has a value that is not valid',
      'security: { dmPolicy: allowlist, allowlist: ["42"] }\nrateLimit: { maxPerMinute: "30" }\n',
      /rateLimit\.maxPerMinute/,
    ],
    ['is not YAML', 'security: { dmPolicy: allowlist\nname: jarvis\n', /Cannot edit/],
    ['belongs to a code-first project', 'llm: { defaultModel: ollama/m }\n', /runtime config/],
  ])(
    'refuses to edit a config that %s instead of writing it without its security settings',
    async (_case, config, reason) => {
      await expect(runWizard(config, '--edit')).rejects.toThrow(reason);
      expect(readFileSync(join(dir, 'cogitator.yml'), 'utf-8')).toBe(config);
      expect(existsSync(join(dir, '.env'))).toBe(false);
    }
  );

  it('asks for what is missing in a config it edits', async () => {
    clack.answers.shift();
    await runWizard(
      'name: jarvis\nsecurity: { dmPolicy: allowlist, allowlist: ["42"] }\n',
      '--edit'
    );
    const written = readFileSync(join(dir, 'cogitator.yml'), 'utf-8');
    expect(written).toContain('name: jarvis');
    expect(written).toContain('dmPolicy: allowlist');
  });

  it('leaves an existing config alone when told not to overwrite it', async () => {
    clack.answers.splice(0, clack.answers.length, false);
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`exit ${String(code)}`);
    });
    await expect(runWizard('name: jarvis\n')).rejects.toThrow('exit 0');
    expect(readFileSync(join(dir, 'cogitator.yml'), 'utf-8')).toBe('name: jarvis\n');
  });

  it('keeps on --edit what it does not ask about, and the secrets left blank', async () => {
    writeFileSync(
      join(dir, '.env'),
      '# mine\nTELEGRAM_BOT_TOKEN=old-token\nOTHER=1\nDISCORD_TOKEN=old-discord\n'
    );
    clack.answers.splice(
      0,
      clack.answers.length,
      'Alex',
      'friday',
      'ollama',
      'local',
      'ollama/qwen3:8b',
      ['telegram', 'discord'],
      '',
      '42, 43',
      'new-discord',
      '7',
      ['fileSystem', 'browser'],
      '~/Notes',
      ['visible'],
      true,
      'npx -y @modelcontextprotocol/server-github --read-only',
      'github',
      false,
      '~/memory.db',
      'Be nice'
    );
    await runWizard(
      [
        'name: jarvis',
        'personality: Be terse',
        'llm: { provider: ollama, model: llama3 }',
        'channels:',
        '  webchat: { port: 9000 }',
        '  slack: { ownerIds: ["U1"] }',
        'security: { dmPolicy: allowlist, allowlist: ["42"] }',
        'mcpServers:',
        '  files: { command: npx, args: [files] }',
        '',
      ].join('\n'),
      '--edit'
    );

    const written: unknown = parse(readFileSync(join(dir, 'cogitator.yml'), 'utf-8'));
    expect(written).toMatchObject({
      name: 'friday',
      personality: 'Be nice',
      llm: { provider: 'ollama', model: 'ollama/qwen3:8b' },
      security: { dmPolicy: 'allowlist', allowlist: ['42'] },
      memory: { adapter: 'sqlite', path: '~/memory.db' },
    });
    expect(written).toHaveProperty('channels', {
      webchat: { port: 9000 },
      telegram: { ownerIds: ['42', '43'] },
      discord: { ownerIds: ['7'] },
    });
    expect(written).toHaveProperty('capabilities', {
      fileSystem: { paths: ['~/Notes'] },
      browser: { headless: false, stealth: false },
    });
    expect(written).toHaveProperty('mcpServers', {
      files: { command: 'npx', args: ['files'] },
      github: {
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-github', '--read-only'],
      },
    });
    expect(readFileSync(join(dir, '.env'), 'utf-8')).toBe(
      '# mine\nTELEGRAM_BOT_TOKEN=old-token\nOTHER=1\nDISCORD_TOKEN=new-discord\n'
    );
  });
});
