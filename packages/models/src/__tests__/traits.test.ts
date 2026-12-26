import { describe, expect, it } from 'vitest';
import { modelTraits } from '../traits';

const ADVANCED = { advanced: true, fast: false, code: false };
const ADVANCED_CODE = { advanced: true, fast: false, code: true };
const FAST = { advanced: false, fast: true, code: false };
const CODE = { advanced: false, fast: false, code: true };
const NONE = { advanced: false, fast: false, code: false };

describe('modelTraits', () => {
  it.each([
    ['gpt-4.1', ADVANCED_CODE],
    ['gpt-4o', ADVANCED_CODE],
    ['gpt-4', NONE],
    ['gpt-5.5', ADVANCED_CODE],
    ['gpt-4.1-mini', FAST],
    ['gpt-5.4-nano', FAST],
    ['gpt-6.1-terra', NONE],
    ['gpt-oss:20b', NONE],
    ['gpt-oss:120b', ADVANCED],
    ['o3-2025-04-16', ADVANCED],
    ['o4-mini-2025-04-16', FAST],
    ['claude-fable-5', ADVANCED_CODE],
    ['claude-sonnet-4-5', ADVANCED_CODE],
    ['claude-3-5-haiku-20241022', FAST],
    ['gemini-3-pro', ADVANCED],
    ['gemini-flash-lite-latest', FAST],
    ['gemini-4-hydrogen', FAST],
    ['gemini-helium', FAST],
    ['mixtral', ADVANCED],
    ['deepseek-r1', ADVANCED],
    ['deepseek-flash', FAST],
    ['llama3.3:70b', ADVANCED],
    ['llama3.2', FAST],
    ['llama3.2:latest', FAST],
    ['qwen3:0.6b', FAST],
    ['qwen3.8:27b', NONE],
    ['phi4', FAST],
    ['codellama', CODE],
    ['starcoder2:15b', CODE],
    ['qwen2.5-coder:32b', CODE],
    ['mystery', NONE],
  ])('places %s by its family and size', (id, traits) => {
    expect(modelTraits(id)).toEqual(traits);
  });

  it.each([
    ['gpt-7.4-astra', ADVANCED_CODE],
    ['gpt-12-luna', FAST],
    ['claude-opus-9-1', ADVANCED_CODE],
    ['claude-haiku-7', FAST],
    ['gemini-6-carbon', ADVANCED],
    ['gemini-11.2-pro', ADVANCED],
    ['gemini-5.1-flash', FAST],
  ])('places %s, a version it has never seen, with its family', (id, traits) => {
    expect(modelTraits(id)).toEqual(traits);
  });

  it.each([
    ['anthropic/claude-opus-5.6', ADVANCED_CODE],
    ['openrouter/google/gemini-4-carbon', ADVANCED],
    ['bedrock/global.anthropic.claude-haiku-4-5-20251001-v1:0', FAST],
    ['~openai/gpt-sol-latest', NONE],
    ['OpenAI/GPT-6.2-Sol', ADVANCED_CODE],
  ])('reads the qualified name %s', (qualified, traits) => {
    expect(modelTraits(qualified)).toEqual(traits);
  });

  it('does not take a small distilled model for its large namesake', () => {
    expect(modelTraits('deepseek-r1:1.5b')).toEqual(FAST);
  });
});
