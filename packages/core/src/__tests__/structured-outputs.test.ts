import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatRequest, LLMResponseFormat } from '@cogitator-ai/types';
import { GoogleBackend } from '../llm/google';

const person = {
  type: 'object',
  properties: { name: { type: 'string' }, age: { type: 'number' } },
  required: ['name'],
};
const personFormat: LLMResponseFormat = {
  type: 'json_schema',
  jsonSchema: {
    name: 'person',
    description: 'Person information',
    schema: { ...person, additionalProperties: false },
  },
};
const tools: ChatRequest['tools'] = [
  {
    name: 'lookup',
    description: 'Look up',
    parameters: { type: 'object', properties: { q: { type: 'string' } } },
  },
];

describe('the response format Gemini gets', () => {
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function sent(request: Partial<ChatRequest>): Promise<Record<string, unknown>> {
    fetchMock.mockResolvedValueOnce(
      Response.json({
        candidates: [{ content: { role: 'model', parts: [{ text: '{}' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
      })
    );
    await new GoogleBackend({ apiKey: 'test-key' }).chat({
      model: 'gemini-2.5-flash',
      messages: [{ role: 'user', content: 'x' }],
      ...request,
    });
    return JSON.parse(String(fetchMock.mock.calls[0][1]?.body)) as Record<string, unknown>;
  }

  it.each<[string, string, LLMResponseFormat, ChatRequest['tools'], object]>([
    [
      'json_object',
      'gemini-2.5-flash',
      { type: 'json_object' },
      undefined,
      { responseMimeType: 'application/json' },
    ],
    [
      'a schema, without the keywords Gemini refuses',
      'gemini-2.5-flash',
      personFormat,
      undefined,
      { responseMimeType: 'application/json', responseSchema: person },
    ],
    [
      'a schema next to tools for Gemini 3',
      'gemini-3.5-flash-lite',
      personFormat,
      tools,
      { responseMimeType: 'application/json', responseSchema: person },
    ],
    ['text', 'gemini-2.5-flash', { type: 'text' }, undefined, {}],
  ])('takes %s', async (_name, model, responseFormat, given, config) => {
    const body = await sent({ model, responseFormat, tools: given });

    expect(body.generationConfig ?? {}).toEqual(config);
  });

  it('puts the schema in the instructions for Gemini 2 when tools are present', async () => {
    const body = await sent({
      model: 'gemini-2.5-flash',
      messages: [
        { role: 'system', content: 'Be brief.' },
        { role: 'user', content: 'x' },
      ],
      tools,
      responseFormat: personFormat,
    });

    expect(body.generationConfig ?? {}).toEqual({});
    expect(body.systemInstruction).toEqual({
      parts: [{ text: expect.stringMatching(/^Be brief\.\n\n.*valid JSON only/s) as string }],
    });
  });
});
