import type { ChatRequest, LLMBackend } from '@cogitator-ai/types';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createAnalyzeImageTool } from '../tools/image-analyze';
import { createGenerateImageTool, type GenerateImageConfig } from '../tools/image-generate';
import { stalledResponse } from './helpers/stalled-response';
import { createToolContext } from './helpers/tool-context';

describe('analyzeImage', () => {
  const usage = { inputTokens: 100, outputTokens: 20, totalTokens: 120 };

  function backend() {
    const requests: ChatRequest[] = [];
    const llm: LLMBackend = {
      provider: 'openai',
      chat: async (request) => {
        requests.push(request);
        return { id: 'id', content: 'A cat', finishReason: 'stop', usage };
      },
      chatStream: () => {
        throw new Error('no stream expected');
      },
    };
    return { llm, requests };
  }

  const PNG = Buffer.from('png');
  const fetch = async () => new Response(PNG, { headers: { 'content-type': 'image/png' } });
  const picture = { data: PNG.toString('base64'), media_type: 'image/png' };

  it('downloads the image of a URL and asks the vision model about it', async () => {
    const { llm, requests } = backend();
    const context = createToolContext();
    const result = await createAnalyzeImageTool({ llm, fetch }).execute(
      { image: 'https://example.com/cat.jpg', prompt: 'What animal is this?' },
      context
    );
    expect(result).toEqual({ analysis: 'A cat', model: 'gpt-6.1-sol', usage });
    expect(requests).toEqual([
      {
        model: 'gpt-6.1-sol',
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'What animal is this?' },
              { type: 'image_base64', image_base64: picture },
            ],
          },
        ],
        signal: context.signal,
      },
    ]);
  });

  it('takes a data URL as it is', async () => {
    const { llm, requests } = backend();
    const image = `data:image/png;base64,${picture.data}`;
    await createAnalyzeImageTool({ llm }).execute({ image }, createToolContext());
    expect(requests).toMatchObject([
      { messages: [{ content: [{}, { type: 'image_base64', image_base64: picture }] }] },
    ]);
  });

  it('reaches no private host for an image, and asks no model then', async () => {
    const { llm, requests } = backend();
    for (const image of ['http://127.0.0.1:1/a.png', 'http://169.254.169.254/latest']) {
      await expect(
        createAnalyzeImageTool({ llm }).execute({ image }, createToolContext())
      ).rejects.toThrow('Refused to reach');
    }
    expect(requests).toEqual([]);
  });

  it('asks for a description of base64 data when there is no question', async () => {
    const { llm, requests } = backend();
    await createAnalyzeImageTool({ llm }).execute(
      { image: { data: 'iVBORw0KGgo=', mimeType: 'image/png' } },
      createToolContext()
    );
    expect(requests[0]?.messages[0]?.content).toEqual([
      { type: 'text', text: expect.stringContaining('Describe this image') },
      { type: 'image_base64', image_base64: { data: 'iVBORw0KGgo=', media_type: 'image/png' } },
    ]);
  });

  it('takes the model and the detail of the call before the defaults', async () => {
    const { llm, requests } = backend();
    const tool = createAnalyzeImageTool({ llm, defaultModel: 'llava', fetch });
    const image = 'https://example.com/chart.png';
    const chosen = { model: 'claude-opus-4-5', detail: 'high' as const };

    expect(await tool.execute({ image }, createToolContext())).toMatchObject({ model: 'llava' });
    expect(await tool.execute({ image, ...chosen }, createToolContext())).toMatchObject({
      model: 'claude-opus-4-5',
    });
    expect(requests).toMatchObject([
      { model: 'llava' },
      {
        model: 'claude-opus-4-5',
        messages: [{ content: [{}, { image_base64: { ...picture, detail: 'high' } }] }],
      },
    ]);
  });
});

describe('generateImage', () => {
  type Args = Parameters<ReturnType<typeof createGenerateImageTool>['execute']>[0];
  let requests: { url: string; headers: unknown; body: unknown }[];

  function answer(respond: (init: RequestInit) => Response) {
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      requests.push({ url, headers: init.headers, body: JSON.parse(String(init.body)) });
      return respond(init);
    });
  }

  const generate = (
    args: Partial<Args> = {},
    config: GenerateImageConfig = {},
    signal?: AbortSignal
  ) =>
    createGenerateImageTool(config).execute(
      { prompt: 'A cat', ...args },
      createToolContext(signal && { signal })
    );

  beforeEach(() => {
    requests = [];
    vi.stubEnv('OPENAI_API_KEY', 'env-key');
    answer(() => Response.json({ data: [{ b64_json: 'aW1hZ2U=' }] }));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('returns the image of gpt-image-2.5-flare as base64', async () => {
    expect(await generate()).toEqual({
      imageBase64: 'aW1hZ2U=',
      mimeType: 'image/png',
      revisedPrompt: undefined,
      model: 'gpt-image-2.5-flare',
      size: 'auto',
      quality: 'auto',
    });
    expect(requests).toEqual([
      {
        url: 'https://api.openai.com/v1/images/generations',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer env-key' },
        body: {
          model: 'gpt-image-2.5-flare',
          prompt: 'A cat',
          n: 1,
          size: 'auto',
          quality: 'auto',
        },
      },
    ]);
  });

  it('turns the qualities of DALL-E into its own and drops the style', async () => {
    const args = {
      size: '1792x1024',
      quality: 'hd',
      style: 'natural',
      outputFormat: 'webp',
      background: 'transparent',
    } as const;
    const result = await generate(args, { apiKey: 'config-key' });

    expect(result).toMatchObject({ mimeType: 'image/webp', size: '1792x1024', quality: 'high' });
    expect(result).not.toHaveProperty('style');
    expect(await generate({ quality: 'standard' })).toMatchObject({ quality: 'medium' });
    expect(await generate({ quality: 'low' })).toMatchObject({ quality: 'low' });
    expect(requests[0]).toMatchObject({ headers: { Authorization: 'Bearer config-key' } });
    expect(requests[0]?.body).toEqual({
      model: 'gpt-image-2.5-flare',
      prompt: 'A cat',
      n: 1,
      size: '1792x1024',
      quality: 'high',
      output_format: 'webp',
      background: 'transparent',
    });
  });

  it.each([
    [{}, 'Bearer env-key'],
    [{ baseUrl: 'https://eu.api.openai.com/v1' }, 'Bearer env-key'],
    [{ baseUrl: 'https://images.example/v1' }, undefined],
    [{ baseUrl: 'https://openai.com.example/v1' }, undefined],
    [{ baseUrl: 'https://images.example/v1', apiKey: 'theirs' }, 'Bearer theirs'],
  ])('sends the key of OpenAI to OpenAI only: %j', async (config, sent) => {
    await generate({}, config);
    expect((requests[0]?.headers as Record<string, string>).Authorization).toBe(sent);
  });

  it('stops with the run while the image is still coming', async () => {
    const controller = new AbortController();
    answer((init) => stalledResponse(init, () => controller.abort()));
    await expect(generate({}, {}, controller.signal)).rejects.toThrow(
      'Image generation request aborted'
    );
  });

  it('names the format the server says it made', async () => {
    answer(() => Response.json({ data: [{ b64_json: 'aQ==' }], output_format: 'jpeg' }));
    expect(await generate({ outputFormat: 'webp' })).toMatchObject({ mimeType: 'image/jpeg' });
  });

  it('keeps the request of DALL-E for its models on another server', async () => {
    const config = { model: 'dall-e-3', baseUrl: 'http://localhost:8080/v1', apiKey: 'k' };
    const url = 'https://example.com/image.png';
    answer(() => Response.json({ data: [{ url, revised_prompt: 'A fluffy cat' }] }));

    expect(await generate({ quality: 'low', size: 'auto' }, config)).toEqual({
      url,
      mimeType: 'image/png',
      revisedPrompt: 'A fluffy cat',
      model: 'dall-e-3',
      size: '1024x1024',
      quality: 'standard',
      style: 'vivid',
    });
    await generate({ quality: 'hd', size: '1792x1024', style: 'natural' }, config);
    const body = { model: 'dall-e-3', prompt: 'A cat', n: 1, response_format: 'url' };
    expect(requests).toMatchObject([
      {
        url: 'http://localhost:8080/v1/images/generations',
        body: { ...body, size: '1024x1024', quality: 'standard', style: 'vivid' },
      },
      { body: { ...body, size: '1792x1024', quality: 'hd', style: 'natural' } },
    ]);
  });

  it('fails when the answer holds no image', async () => {
    for (const body of [{}, { data: [] }, { data: [{ revised_prompt: 'A cat' }] }]) {
      answer(() => Response.json(body));
      await expect(generate()).rejects.toThrow('response contained no image');
    }
  });

  it('needs a key', async () => {
    vi.stubEnv('OPENAI_API_KEY', undefined);
    await expect(generate()).rejects.toThrow('OpenAI API key required');
    expect(requests).toEqual([]);
  });

  it('fails with what the server or the network said, or because the run stopped', async () => {
    answer(() => new Response('Rejected by the safety system', { status: 400 }));
    await expect(generate()).rejects.toThrow(
      'Image generation failed: 400 Rejected by the safety system'
    );
    answer(() => {
      throw new TypeError('fetch failed');
    });
    await expect(generate()).rejects.toThrow('fetch failed');

    const controller = new AbortController();
    answer((init) => {
      controller.abort();
      init.signal?.throwIfAborted();
      return Response.json({});
    });
    await expect(generate({}, {}, controller.signal)).rejects.toThrow(
      'Image generation request aborted'
    );
  });
});
