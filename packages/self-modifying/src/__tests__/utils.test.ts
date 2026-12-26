import { describe, it, expect, vi } from 'vitest';
import type { LLMBackend } from '@cogitator-ai/types';
import { extractJson, llmChat } from '../utils';
import { backend, chatResponse } from './fixtures';

describe('extractJson', () => {
  it.each([
    ['prose around it', 'Result: {"a": {"b": 1}} and {"c": 2}.', '{"a": {"b": 1}}'],
    ['braces in strings', '{"text": "a } b { \\" }"} }', '{"text": "a } b { \\" }"}'],
    ['a bracket in the prose', 'Result [draft], see [1]: {"a": 1} [end', '{"a": 1}'],
    ['a list', 'List: [1, [2], {"a": 3}] end', '[1, [2], {"a": 3}]'],
    ['a list inside an object', '{"items": [1]}', '{"items": [1]}'],
    ['a fence', 'Tool {x}:\n```json\n{"a": 1}\n``` bye', '{"a": 1}'],
    ['a fence without a language', '```\n[1]\n```', '[1]'],
    ['an open fence', '```json\n{"a": 1}', '{"a": 1}'],
    ['an answer cut short', '{"a": {"b": 42,\n', '{"a": {"b": 42}}'],
    ['an answer cut after a comma in a list', '[1, {"a": 2},  ', '[1, {"a": 2}]'],
    ['an answer cut after a comma in a string', '{"a": "b,  c", "d": 1', '{"a": "b,  c", "d": 1}'],
    ['an answer cut before a value', '{"a": ', null],
    ['an answer cut inside a string', '{"a": "b', null],
    ['no JSON', 'nothing here', null],
    ['nothing', '', null],
  ])('%s', (_what, text, json) => {
    expect(extractJson(text)).toBe(json);
  });
});

describe('llmChat', () => {
  it('prefers complete and passes the options on', async () => {
    const messages = [{ role: 'user' as const, content: 'hi' }];
    const options = { model: 'm', temperature: 0, maxTokens: 5 };
    const chatting = backend(() => 'from chat');
    expect(await llmChat(chatting, messages, options)).toBe('from chat');
    expect(chatting.chat).toHaveBeenCalledWith({ messages, ...options });

    const complete = vi.fn<NonNullable<LLMBackend['complete']>>(async () =>
      chatResponse('from complete')
    );
    const llm = { ...backend(() => 'from chat'), complete };
    expect(await llmChat(llm, messages, options)).toBe('from complete');
    expect(complete).toHaveBeenCalledWith({ messages, ...options });
    expect(llm.chat).not.toHaveBeenCalled();
  });
});
