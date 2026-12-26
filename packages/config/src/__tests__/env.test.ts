import { describe, it, expect } from 'vitest';
import { loadConfig } from '../config';
import { loadEnvConfig, loadEnvDefaults } from '../loaders/env';

const STANDARD_ENV = {
  OLLAMA_API_KEY: 'ollama-key',
  OPENAI_API_KEY: 'openai-key',
  OPENAI_BASE_URL: 'https://openai.example.com',
  ANTHROPIC_API_KEY: 'anthropic-key',
  ANTHROPIC_BASE_URL: 'https://anthropic.example.com',
  GOOGLE_API_KEY: 'google-key',
  GEMINI_API_KEY: 'gemini-key',
  AZURE_OPENAI_API_KEY: 'azure-key',
  AZURE_OPENAI_ENDPOINT: 'https://azure.example.com',
  AZURE_OPENAI_DEPLOYMENT: 'gpt-4o-mini',
  AWS_REGION: 'eu-west-1',
  MISTRAL_API_KEY: 'mistral-key',
  GROQ_API_KEY: 'groq-key',
  TOGETHER_API_KEY: 'together-key',
  DEEPSEEK_API_KEY: 'deepseek-key',
  OPENROUTER_API_KEY: 'openrouter-key',
  OPENROUTER_BASE_URL: 'https://openrouter.example.com',
};

describe('loadEnvConfig', () => {
  it('returns an empty config for an empty environment', () => {
    expect(loadEnvConfig({})).toEqual({});
  });

  it('reads every provider from the variables its own tools use', () => {
    expect(loadEnvConfig(STANDARD_ENV).llm?.providers).toEqual({
      ollama: { apiKey: 'ollama-key' },
      openai: { apiKey: 'openai-key', baseUrl: 'https://openai.example.com' },
      anthropic: { apiKey: 'anthropic-key', baseUrl: 'https://anthropic.example.com' },
      google: { apiKey: 'google-key' },
      azure: {
        apiKey: 'azure-key',
        endpoint: 'https://azure.example.com',
        deployment: 'gpt-4o-mini',
      },
      bedrock: { region: 'eu-west-1' },
      mistral: { apiKey: 'mistral-key' },
      groq: { apiKey: 'groq-key' },
      together: { apiKey: 'together-key' },
      deepseek: { apiKey: 'deepseek-key' },
      openrouter: { apiKey: 'openrouter-key', baseUrl: 'https://openrouter.example.com' },
    });
  });

  it('lets the COGITATOR_ variables win over the standard ones', () => {
    const env = {
      ...STANDARD_ENV,
      COGITATOR_OLLAMA_BASE_URL: 'http://gpu-box:11434',
      COGITATOR_OLLAMA_API_KEY: 'c-ollama',
      COGITATOR_OPENAI_API_KEY: 'c-openai',
      COGITATOR_OPENAI_BASE_URL: 'https://c-openai',
      COGITATOR_ANTHROPIC_API_KEY: 'c-anthropic',
      COGITATOR_ANTHROPIC_BASE_URL: 'https://c-anthropic',
      COGITATOR_GOOGLE_API_KEY: 'c-google',
      COGITATOR_GOOGLE_BASE_URL: 'https://c-google',
      COGITATOR_VLLM_BASE_URL: 'http://c-vllm',
      COGITATOR_AZURE_API_KEY: 'c-azure',
      COGITATOR_AZURE_ENDPOINT: 'https://c-azure',
      COGITATOR_AZURE_API_VERSION: '2024-02-15-preview',
      COGITATOR_AZURE_DEPLOYMENT: 'c-deployment',
      COGITATOR_AZURE_MODEL: 'c-model',
      COGITATOR_BEDROCK_REGION: 'us-east-1',
      COGITATOR_MISTRAL_API_KEY: 'c-mistral',
      COGITATOR_GROQ_API_KEY: 'c-groq',
      COGITATOR_TOGETHER_API_KEY: 'c-together',
      COGITATOR_DEEPSEEK_API_KEY: 'c-deepseek',
      COGITATOR_OPENROUTER_API_KEY: 'c-openrouter',
      COGITATOR_OPENROUTER_BASE_URL: 'https://c-openrouter',
    };

    expect(loadConfig({ env, skipYaml: true }).llm?.providers).toEqual({
      ollama: { baseUrl: 'http://gpu-box:11434', apiKey: 'c-ollama' },
      openai: { apiKey: 'c-openai', baseUrl: 'https://c-openai' },
      anthropic: { apiKey: 'c-anthropic', baseUrl: 'https://c-anthropic' },
      google: { apiKey: 'c-google', baseUrl: 'https://c-google' },
      vllm: { baseUrl: 'http://c-vllm' },
      azure: {
        apiKey: 'c-azure',
        endpoint: 'https://c-azure',
        apiVersion: '2024-02-15-preview',
        deployment: 'c-deployment',
        model: 'c-model',
      },
      bedrock: { region: 'us-east-1' },
      mistral: { apiKey: 'c-mistral' },
      groq: { apiKey: 'c-groq' },
      together: { apiKey: 'c-together' },
      deepseek: { apiKey: 'c-deepseek' },
      openrouter: { apiKey: 'c-openrouter', baseUrl: 'https://c-openrouter' },
    });
  });

  it('accepts GEMINI_API_KEY as an alias for Google', () => {
    expect(loadEnvConfig({ GEMINI_API_KEY: 'gemini-key' }).llm?.providers?.google).toEqual({
      apiKey: 'gemini-key',
    });
  });

  it('configures no provider from an incomplete or blank set of variables', () => {
    for (const env of [
      { COGITATOR_AZURE_API_KEY: 'k' },
      { COGITATOR_AZURE_ENDPOINT: 'https://azure.example.com' },
      { COGITATOR_AZURE_MODEL: 'gpt-5' },
      { OPENAI_BASE_URL: 'https://openai.example.com' },
      { OPENAI_API_KEY: ' ', OLLAMA_API_KEY: '' },
    ]) {
      expect(loadEnvConfig(env), JSON.stringify(env)).toEqual({});
    }
  });

  it('reads the default provider and model, without a provider it does not know', () => {
    const model = { COGITATOR_LLM_DEFAULT_MODEL: 'gpt-4' };

    expect(loadEnvConfig({ ...model, COGITATOR_LLM_DEFAULT_PROVIDER: 'openai' }).llm).toEqual({
      defaultProvider: 'openai',
      defaultModel: 'gpt-4',
    });
    expect(loadEnvConfig({ ...model, COGITATOR_LLM_DEFAULT_PROVIDER: 'opnai' }).llm).toEqual({
      defaultModel: 'gpt-4',
    });
  });

  it('loads limits and ignores the ones that are not whole numbers', () => {
    const env = {
      COGITATOR_LIMITS_MAX_CONCURRENT_RUNS: '5',
      COGITATOR_LIMITS_DEFAULT_TIMEOUT: '30000',
      COGITATOR_LIMITS_MAX_TOKENS_PER_RUN: '100000',
      COGITATOR_LIMITS_MAX_TOOL_RESULT_LENGTH: '20000',
    };
    expect(loadConfig({ env, skipYaml: true }).limits).toEqual({
      maxConcurrentRuns: 5,
      defaultTimeout: 30000,
      maxTokensPerRun: 100000,
      maxToolResultLength: 20000,
    });
    for (const value of ['many', '30s', '-5']) {
      expect(loadEnvConfig({ COGITATOR_LIMITS_DEFAULT_TIMEOUT: value }), value).toEqual({});
    }
  });

  it('loads deploy settings, each on its own, without a target it does not know', () => {
    expect(
      loadEnvConfig({ COGITATOR_DEPLOY_TARGET: 'docker', COGITATOR_DEPLOY_PORT: '3000' }).deploy
    ).toEqual({ target: 'docker', port: 3000 });
    expect(loadEnvConfig({ COGITATOR_DEPLOY_REGISTRY: 'ghcr.io/test' }).deploy).toEqual({
      registry: 'ghcr.io/test',
    });
    expect(
      loadEnvConfig({ COGITATOR_DEPLOY_TARGET: 'heroku', COGITATOR_DEPLOY_PORT: '8080' }).deploy
    ).toEqual({ port: 8080 });
  });
});

describe('loadEnvDefaults', () => {
  it('reads the Ollama URL variables other tools share, only as defaults', () => {
    const ollama = (env: Record<string, string>) => {
      expect(loadEnvConfig(env)).toEqual({});
      return loadEnvDefaults(env).llm?.providers?.ollama;
    };
    const host = { OLLAMA_HOST: '127.0.0.1:11434' };
    const url = { ...host, OLLAMA_URL: 'https://ollama.example.com/' };

    expect(ollama(host)).toEqual({ baseUrl: 'http://127.0.0.1:11434' });
    expect(ollama(url)).toEqual({ baseUrl: 'https://ollama.example.com' });
    expect(ollama({ ...url, OLLAMA_BASE_URL: 'http://lan-box:11434' })).toEqual({
      baseUrl: 'http://lan-box:11434',
    });
  });

  it('is empty without them', () => {
    expect(loadEnvDefaults({ OLLAMA_URL: '' })).toEqual({});
  });
});
