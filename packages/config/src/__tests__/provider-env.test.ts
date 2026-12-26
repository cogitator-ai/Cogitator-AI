import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadConfig } from '../config';
import { loadEnvConfig, loadEnvDefaults } from '../loaders/env';
import { findConfigFile, CONFIG_FILE_NAMES } from '../loaders/yaml';
import { resolveOllamaHost } from '../ollama';
import { PROVIDER_ENV, preferredEnvName, providerEnvNames } from '../provider-env';

const savedEnv = { ...process.env };

function clearProviderEnv(): void {
  for (const key of Object.keys(process.env)) {
    if (/^(COGITATOR_|OLLAMA_|AWS_|OPENAI_|ANTHROPIC_|GOOGLE_|GEMINI_|AZURE_)/.test(key)) {
      delete process.env[key];
    }
  }
}

describe('Bedrock credentials from the environment', () => {
  beforeEach(clearProviderEnv);
  afterEach(() => {
    process.env = { ...savedEnv };
  });

  it('leaves AWS_* credentials to the SDK chain, so a session token is never dropped', () => {
    process.env.AWS_REGION = 'eu-west-1';
    process.env.AWS_ACCESS_KEY_ID = 'ASIA-temporary';
    process.env.AWS_SECRET_ACCESS_KEY = 'temporary-secret';
    process.env.AWS_SESSION_TOKEN = 'session-token';

    const bedrock = loadConfig({ skipYaml: true }).llm?.providers?.bedrock;
    expect(bedrock).toEqual({ region: 'eu-west-1' });
  });

  it('keeps Bedrock available when only AWS credentials are in the environment', () => {
    process.env.AWS_ACCESS_KEY_ID = 'AKIA-aws';
    process.env.AWS_SECRET_ACCESS_KEY = 'aws-secret';
    expect(loadEnvConfig().llm?.providers?.bedrock).toEqual({});
  });

  it('reads every COGITATOR_BEDROCK_* variable', () => {
    process.env.COGITATOR_BEDROCK_REGION = 'us-east-1';
    process.env.COGITATOR_BEDROCK_ACCESS_KEY_ID = 'ASIA-explicit';
    process.env.COGITATOR_BEDROCK_SECRET_ACCESS_KEY = 'explicit-secret';
    process.env.COGITATOR_BEDROCK_SESSION_TOKEN = 'explicit-token';
    process.env.COGITATOR_BEDROCK_PROFILE = 'ci';
    process.env.COGITATOR_BEDROCK_ENDPOINT =
      'https://vpce-123.bedrock-runtime.us-east-1.vpce.amazonaws.com';

    expect(loadConfig({ skipYaml: true }).llm?.providers?.bedrock).toEqual({
      region: 'us-east-1',
      accessKeyId: 'ASIA-explicit',
      secretAccessKey: 'explicit-secret',
      sessionToken: 'explicit-token',
      profile: 'ci',
      endpoint: 'https://vpce-123.bedrock-runtime.us-east-1.vpce.amazonaws.com',
    });
  });
});

describe('resolveOllamaHost', () => {
  it.each([
    ['0.0.0.0', 'http://localhost:11434'],
    ['0.0.0.0:11500', 'http://localhost:11500'],
    ['[::]:11500', 'http://localhost:11500'],
    [':11500', 'http://localhost:11500'],
    ['gpu-box', 'http://gpu-box:11434'],
    ['gpu-box:8080', 'http://gpu-box:8080'],
    ['gpu-box:80a', 'http://gpu-box:11434'],
    ['http://gpu-box:11434/', 'http://gpu-box:11434'],
    ['http://gpu-box', 'http://gpu-box'],
    ['https://proxy.example.com/ollama/', 'https://proxy.example.com/ollama'],
    ['[2001:db8::1]', 'http://[2001:db8::1]:11434'],
    ['2001:db8::1', 'http://[2001:db8::1]:11434'],
  ])('reads %s the way Ollama does', (raw, expected) => {
    expect(resolveOllamaHost(raw)).toBe(expected);
  });

  it('ignores empty values', () => {
    expect(resolveOllamaHost('  ')).toBeUndefined();
    expect(resolveOllamaHost(undefined)).toBeUndefined();
  });

  it('reads a path with a long run of slashes in linear time', () => {
    const path = `/${'/'.repeat(50_000)}a`;
    const started = performance.now();
    expect(resolveOllamaHost(`http://gpu-box${path}`)).toBe(`http://gpu-box${path}`);
    expect(performance.now() - started).toBeLessThan(100);
  });
});

describe('Ollama base URL precedence', () => {
  let dir: string;
  let path: string;

  beforeEach(() => {
    clearProviderEnv();
    dir = mkdtempSync(join(tmpdir(), 'cfg-ollama-'));
    path = join(dir, 'cogitator.yml');
  });

  afterEach(() => {
    process.env = { ...savedEnv };
    rmSync(dir, { recursive: true, force: true });
  });

  it('keeps an explicit YAML baseUrl over OLLAMA_HOST and OLLAMA_URL', () => {
    writeFileSync(path, 'llm:\n  providers:\n    ollama:\n      baseUrl: http://gpu-box:11434\n');
    process.env.OLLAMA_HOST = '0.0.0.0';
    process.env.OLLAMA_URL = 'http://other:11434';
    expect(loadConfig({ configPath: path }).llm?.providers?.ollama?.baseUrl).toBe(
      'http://gpu-box:11434'
    );
  });

  it('lets COGITATOR_OLLAMA_BASE_URL override the YAML baseUrl', () => {
    writeFileSync(path, 'llm:\n  providers:\n    ollama:\n      baseUrl: http://gpu-box:11434\n');
    process.env.COGITATOR_OLLAMA_BASE_URL = 'http://override:11434';
    expect(loadConfig({ configPath: path }).llm?.providers?.ollama?.baseUrl).toBe(
      'http://override:11434'
    );
  });
});

describe('findConfigFile', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cfg-find-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('prefers cogitator.yml, then cogitator.yaml, then the dotfiles', () => {
    expect(findConfigFile(dir)).toBeUndefined();
    for (const name of [...CONFIG_FILE_NAMES].reverse()) {
      writeFileSync(join(dir, name), 'llm: {}\n');
      expect(findConfigFile(dir)).toBe(join(dir, name));
    }
    expect(CONFIG_FILE_NAMES[0]).toBe('cogitator.yml');
  });

  it('is what loadConfig reads without a configPath', () => {
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(dir);
    try {
      expect(loadConfig({ skipEnv: true })).toEqual({});
      writeFileSync(join(dir, 'cogitator.yaml'), 'llm:\n  defaultModel: from-yaml\n');
      writeFileSync(join(dir, 'cogitator.yml'), 'llm:\n  defaultModel: from-yml\n');
      expect(loadConfig({ skipEnv: true }).llm?.defaultModel).toBe('from-yml');
    } finally {
      cwd.mockRestore();
    }
  });
});

describe('PROVIDER_ENV', () => {
  it('names the variables of a setting in order, and the one to suggest', () => {
    const names = (provider: keyof typeof PROVIDER_ENV, field: string) => {
      const setting = PROVIDER_ENV[provider].find((s) => s.field === field);
      if (!setting) throw new Error(`no ${provider}.${field}`);
      return { all: providerEnvNames(setting), suggested: preferredEnvName(setting) };
    };

    expect(names('google', 'apiKey')).toEqual({
      all: ['COGITATOR_GOOGLE_API_KEY', 'GOOGLE_API_KEY', 'GEMINI_API_KEY'],
      suggested: 'GOOGLE_API_KEY',
    });
    expect(names('ollama', 'baseUrl')).toEqual({
      all: ['COGITATOR_OLLAMA_BASE_URL', 'OLLAMA_BASE_URL', 'OLLAMA_URL', 'OLLAMA_HOST'],
      suggested: 'OLLAMA_BASE_URL',
    });
    expect(names('bedrock', 'accessKeyId')).toEqual({
      all: ['COGITATOR_BEDROCK_ACCESS_KEY_ID', 'AWS_ACCESS_KEY_ID'],
      suggested: 'AWS_ACCESS_KEY_ID',
    });
    expect(names('vllm', 'baseUrl').suggested).toBe('COGITATOR_VLLM_BASE_URL');
  });

  it('reads every non-SDK variable it lists', () => {
    clearProviderEnv();
    try {
      for (const [provider, settings] of Object.entries(PROVIDER_ENV)) {
        for (const setting of settings) {
          for (const name of [...setting.env, ...(setting.fallbackEnv ?? [])]) {
            clearProviderEnv();
            for (const other of settings) {
              if (other.required && other !== setting) {
                process.env[other.env[0]] = 'other-value';
              }
            }
            process.env[name] = setting.field === 'baseUrl' ? 'http://host:1' : 'value';
            const providers = {
              ...loadEnvDefaults().llm?.providers,
              ...loadEnvConfig().llm?.providers,
            };
            const config: unknown = Reflect.get(providers, provider);
            expect(
              typeof config === 'object' && config !== null && setting.field in config,
              `${name} -> ${provider}.${setting.field}`
            ).toBe(true);
          }
        }
      }
    } finally {
      process.env = { ...savedEnv };
    }
  });
});
