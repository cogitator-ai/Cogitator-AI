import { describe, expect, it } from 'vitest';
import { modelTraits } from '../traits';

describe('modelTraits', () => {
  it.each([
    'gpt-6-astra',
    'gpt-6.1-sol',
    'gpt-5.6-sol',
    'gpt-5.5',
    'gpt-4.1',
    'gpt-4o',
    'o3',
    'o3-2025-04-16',
    'claude-fable-5',
    'claude-opus-5',
    'claude-opus-4-8',
    'claude-sonnet-4-5',
    'gemini-3.1-pro-preview',
    'gemini-3-pro',
    'llama3.3:70b',
    'qwen2.5:72b',
    'mixtral',
    'deepseek-r1',
    'gpt-oss:120b',
  ])('places %s among the advanced models', (id) => {
    expect(modelTraits(id)).toMatchObject({ advanced: true, fast: false });
  });

  it.each([
    'gpt-6-luna',
    'gpt-5.4-nano',
    'gpt-4.1-mini',
    'gpt-4o-mini',
    'o4-mini-2025-04-16',
    'claude-haiku-4-5',
    'claude-3-5-haiku-20241022',
    'gemini-3.8-flash',
    'gemini-3.5-flash-lite',
    'gemini-flash-lite-latest',
    'gemini-4-hydrogen',
    'gemini-helium',
    'qwen3:0.6b',
    'qwen3.5:4b',
    'llama3.1:8b',
    'llama3.2',
    'llama3.2:latest',
    'phi4',
    'deepseek-flash',
  ])('places %s among the fast models', (id) => {
    expect(modelTraits(id)).toMatchObject({ advanced: false, fast: true });
  });

  it.each([
    ['gpt-7.4-astra', { advanced: true, fast: false, code: true }],
    ['gpt-12-luna', { advanced: false, fast: true, code: false }],
    ['claude-opus-9-1', { advanced: true, fast: false, code: true }],
    ['claude-haiku-7', { advanced: false, fast: true, code: false }],
    ['gemini-6-carbon', { advanced: true, fast: false, code: false }],
    ['gemini-11.2-pro', { advanced: true, fast: false, code: false }],
    ['gemini-5.1-flash', { advanced: false, fast: true, code: false }],
  ])('places %s, a version it has never seen, with its family', (id, traits) => {
    expect(modelTraits(id)).toEqual(traits);
  });

  it.each([
    ['anthropic/claude-opus-5.6', 'claude-opus-5-6'],
    ['openrouter/google/gemini-4-carbon', 'gemini-4-carbon'],
    ['bedrock/global.anthropic.claude-haiku-4-5-20251001-v1:0', 'claude-haiku-4-5'],
    ['~openai/gpt-sol-latest', 'unknown'],
    ['OpenAI/GPT-6.2-Sol', 'gpt-6.2-sol'],
  ])('reads %s as %s', (qualified, bare) => {
    expect(modelTraits(qualified)).toEqual(modelTraits(bare));
  });

  it.each([
    'codellama',
    'starcoder2:15b',
    'deepseek-coder',
    'qwen2.5-coder:32b',
    'qwen3-coder:30b',
  ])('knows %s for its code', (id) => {
    expect(modelTraits(id).code).toBe(true);
  });

  it.each(['gpt-6.1-terra', 'gpt-oss:20b', 'mistral-large-latest', 'qwen3.8:27b', 'mystery'])(
    'claims nothing about %s',
    (id) => {
      expect(modelTraits(id)).toEqual({ advanced: false, fast: false, code: false });
    }
  );

  it('does not take a small distilled model for its large namesake', () => {
    expect(modelTraits('deepseek-r1:1.5b')).toMatchObject({ advanced: false, fast: true });
  });
});
