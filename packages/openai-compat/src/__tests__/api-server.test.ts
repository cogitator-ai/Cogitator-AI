import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { Cogitator } from '@cogitator-ai/core';
import { OpenAIServer, type OpenAIServerConfig } from '../server/api-server';
import { InMemoryThreadStorage } from '../client/storage';
import type { Assistant, Message, OpenAIError, Thread } from '../types/openai-types';

interface List<T> {
  object: string;
  data: T[];
  has_more: boolean;
  first_id?: string;
  last_id?: string;
}

let fastify: FastifyInstance;

async function serve(config: OpenAIServerConfig = {}): Promise<void> {
  const server = new OpenAIServer({} as Cogitator, config);
  await server.waitUntilReady();
  fastify = server.getFastify();
}

async function call<T>(
  method: 'GET' | 'POST' | 'DELETE',
  url: string,
  payload?: object,
  headers: Record<string, string> = {}
): Promise<{ status: number; body: T }> {
  const response = await fastify.inject({ method, url, headers, ...(payload && { payload }) });
  return { status: response.statusCode, body: response.json<T>() };
}

const invalid = (message: string, param?: string): OpenAIError => ({
  error: {
    message,
    type: 'invalid_request_error',
    code: 'invalid_request',
    ...(param !== undefined && { param }),
  },
});

const notFound = (what: string, id: string): OpenAIError => ({
  error: {
    message: `No ${what} found with id '${id}'`,
    type: 'invalid_request_error',
    code: 'not_found',
  },
});

const unixTime = expect.closeTo(Date.now() / 1000, -2) as number;

afterEach(async () => {
  await fastify.close();
});

describe('assistants', () => {
  beforeEach(() => serve());

  it('are created with what they were given, and OpenAI defaults for the rest', async () => {
    const full = {
      model: 'openai/gpt-x',
      name: 'Helper',
      description: 'Helps',
      instructions: 'Be helpful',
      tools: [{ type: 'code_interpreter' }],
      metadata: { env: 'test' },
      temperature: 0.5,
      top_p: 0.9,
      response_format: { type: 'json_object' },
    };

    expect(await call('POST', '/v1/assistants', full)).toEqual({
      status: 201,
      body: {
        id: expect.stringMatching(/^asst_/),
        object: 'assistant',
        created_at: unixTime,
        ...full,
      },
    });
    expect((await call('POST', '/v1/assistants', { model: 'm' })).body).toEqual({
      id: expect.stringMatching(/^asst_/),
      object: 'assistant',
      created_at: unixTime,
      model: 'm',
      name: null,
      description: null,
      instructions: null,
      tools: [],
      metadata: {},
    });
  });

  it('are read, changed field by field and deleted', async () => {
    const { body: created } = await call<Assistant>('POST', '/v1/assistants', {
      model: 'm',
      name: 'Old',
      instructions: 'Keep me',
    });
    const url = `/v1/assistants/${created.id}`;

    const changed = { ...created, name: 'New', metadata: { a: 'b' } };
    expect(
      await call('POST', url, { name: 'New', metadata: { a: 'b' }, id: 'asst_other' })
    ).toEqual({ status: 200, body: changed });
    expect(await call('GET', url)).toEqual({ status: 200, body: changed });
    expect(await call('DELETE', url)).toEqual({
      status: 200,
      body: { id: created.id, object: 'assistant.deleted', deleted: true },
    });
    expect(await call('GET', url)).toEqual({
      status: 404,
      body: notFound('assistant', created.id),
    });
  });

  it('are listed newest first, page by page', async () => {
    expect((await call('GET', '/v1/assistants')).body).toEqual({
      object: 'list',
      data: [],
      has_more: false,
    });
    const ids: string[] = [];
    for (const name of ['one', 'two', 'three']) {
      ids.push((await call<Assistant>('POST', '/v1/assistants', { model: 'm', name })).body.id);
    }
    const [one, two, three] = ids;

    const page = async (query: string) => {
      const { body } = await call<List<Assistant>>('GET', `/v1/assistants?${query}`);
      return { ...body, data: body.data.map((assistant) => assistant.id) };
    };
    expect(await page('limit=2')).toEqual({
      object: 'list',
      data: [three, two],
      has_more: true,
      first_id: three,
      last_id: two,
    });
    expect(await page(`limit=2&after=${two}`)).toMatchObject({ data: [one], has_more: false });
    expect(await page('order=asc')).toMatchObject({ data: [one, two, three], has_more: false });
  });
});

describe('threads', () => {
  beforeEach(() => serve());

  it('are created, given more metadata and deleted', async () => {
    const { status, body: thread } = await call<Thread>('POST', '/v1/threads', {
      metadata: { team: 'core', stage: 'draft' },
    });
    expect({ status, thread }).toEqual({
      status: 201,
      thread: {
        id: expect.stringMatching(/^thread_/),
        object: 'thread',
        created_at: unixTime,
        metadata: { team: 'core', stage: 'draft' },
      },
    });

    const url = `/v1/threads/${thread.id}`;
    const changed = { ...thread, metadata: { team: 'core', stage: 'done' } };
    expect(await call('POST', url, { metadata: { stage: 'done' } })).toEqual({
      status: 200,
      body: changed,
    });
    expect((await call('POST', url, {})).body).toEqual(changed);
    expect((await call('GET', url)).body).toEqual(changed);
    expect(await call('DELETE', url)).toEqual({
      status: 200,
      body: { id: thread.id, object: 'thread.deleted', deleted: true },
    });
    expect(await call('GET', url)).toEqual({ status: 404, body: notFound('thread', thread.id) });
  });

  it('keep every kind of message content', async () => {
    const { body: thread } = await call<Thread>('POST', '/v1/threads', {
      messages: [{ role: 'user', content: 'First' }],
    });
    const url = `/v1/threads/${thread.id}/messages`;

    const added = await call<Message>('POST', url, {
      role: 'user',
      content: [
        { type: 'text', text: 'Look' },
        { type: 'image_url', image_url: { url: 'https://example.com/a.png' } },
        { type: 'image_file', image_file: { file_id: 'file_1', detail: 'high' } },
      ],
      metadata: { from: 'mail' },
    });

    expect(added).toEqual({
      status: 201,
      body: {
        id: expect.stringMatching(/^msg_/),
        object: 'thread.message',
        created_at: unixTime,
        thread_id: thread.id,
        status: 'completed',
        completed_at: unixTime,
        incomplete_at: null,
        role: 'user',
        content: [
          { type: 'text', text: { value: 'Look', annotations: [] } },
          { type: 'image_url', image_url: { url: 'https://example.com/a.png' } },
          { type: 'image_file', image_file: { file_id: 'file_1', detail: 'high' } },
        ],
        assistant_id: null,
        run_id: null,
        attachments: null,
        metadata: { from: 'mail' },
      },
    });
    expect((await call('GET', `${url}/${added.body.id}`)).body).toEqual(added.body);

    const { body: listed } = await call<List<Message>>('GET', `${url}?order=asc`);
    expect(listed.data.map((message) => message.content[0])).toEqual([
      { type: 'text', text: { value: 'First', annotations: [] } },
      added.body.content[0],
    ]);
  });

  it.each([
    [{ content: 'Hi' }, "role must be 'user' or 'assistant'"],
    [{ role: 'system', content: 'Hi' }, "role must be 'user' or 'assistant'"],
    [{ role: 'user' }, 'content must be a string or an array of content parts'],
  ])('refuse the message %j', async (message, problem) => {
    expect(await call('POST', '/v1/threads', { messages: [message] })).toEqual({
      status: 400,
      body: invalid(problem, 'messages'),
    });
    const { body: thread } = await call<Thread>('POST', '/v1/threads', {});
    expect(await call('POST', `/v1/threads/${thread.id}/messages`, message)).toEqual({
      status: 400,
      body: invalid(problem),
    });
  });
});

describe('what is not there', () => {
  beforeEach(() => serve());

  it.each([
    ['POST', '/v1/assistants/nope', 'assistant'],
    ['DELETE', '/v1/assistants/nope', 'assistant'],
    ['POST', '/v1/threads/nope', 'thread'],
    ['DELETE', '/v1/threads/nope', 'thread'],
    ['GET', '/v1/threads/nope/messages', 'thread'],
    ['POST', '/v1/threads/nope/messages', 'thread'],
    ['GET', '/v1/threads/nope/messages/nope', 'thread'],
    ['GET', '/v1/files/nope', 'file'],
    ['GET', '/v1/files/nope/content', 'file'],
    ['DELETE', '/v1/files/nope', 'file'],
  ] as const)('is a 404 for %s %s', async (method, url, what) => {
    expect(await call(method, url, method === 'POST' ? {} : undefined)).toEqual({
      status: 404,
      body: notFound(what, 'nope'),
    });
  });

  it('is a 404 for a message and a route', async () => {
    const { body: thread } = await call<Thread>('POST', '/v1/threads', {});
    expect(await call('GET', `/v1/threads/${thread.id}/messages/nope`)).toEqual({
      status: 404,
      body: notFound('message', 'nope'),
    });
    expect(await call('GET', '/v1/embeddings')).toEqual({
      status: 404,
      body: {
        error: {
          message: 'The requested resource /v1/embeddings was not found',
          type: 'invalid_request_error',
          code: 'not_found',
        },
      },
    });
  });
});

describe('a refused request', () => {
  it.each(['/v1/assistants', '/v1/files', '/v1/threads/:id/messages', '/v1/threads/:id/runs'])(
    'to list %s names the parameter',
    async (path) => {
      await serve();
      const { body: thread } = await call<Thread>('POST', '/v1/threads', {});
      const url = path.replace(':id', thread.id);
      const order = invalid("order must be 'asc' or 'desc'", 'order');
      expect(await call('GET', `${url}?order=up`)).toEqual({ status: 400, body: order });
      for (const limit of ['0', '1.5', 'many', '10001']) {
        expect(await call('GET', `${url}?limit=${limit}`)).toMatchObject({
          status: 400,
          body: { error: { param: 'limit', code: 'invalid_request' } },
        });
      }
    }
  );

  it('for a run leaves no thread behind', async () => {
    const storage = new InMemoryThreadStorage();
    await serve({ storage });
    const { body: assistant } = await call<Assistant>('POST', '/v1/assistants', { model: 'm' });
    const { body: thread } = await call<Thread>('POST', '/v1/threads', {});
    const missing = { status: 400, body: invalid('assistant_id is required', 'assistant_id') };

    for (const url of ['/v1/threads/runs', `/v1/threads/${thread.id}/runs`]) {
      expect(await call('POST', url)).toEqual(missing);
      expect(await call('POST', url, {})).toEqual(missing);
      expect((await call('POST', url, { assistant_id: 'nope' })).status).toBe(400);
      expect(
        await call('POST', url, { assistant_id: assistant.id, max_prompt_tokens: 0 })
      ).toMatchObject({ status: 400, body: { error: { param: 'max_prompt_tokens' } } });
      for (const additional_messages of [[{ role: 'user' }], [{ content: 'Hi' }], 'Hi']) {
        expect(
          await call('POST', url, { assistant_id: assistant.id, additional_messages })
        ).toMatchObject({ status: 400, body: { error: { param: 'additional_messages' } } });
      }
    }
    for (const messages of [[{ role: 'user' }], [null], {}]) {
      expect(
        await call('POST', '/v1/threads/runs', { assistant_id: assistant.id, thread: { messages } })
      ).toMatchObject({ status: 400, body: { error: { param: 'thread.messages' } } });
    }
    const { threads } = await storage.listThreads();
    expect(threads.map((stored) => stored.thread.id)).toEqual([thread.id]);
  });
});

describe('files', () => {
  function upload(fields: [name: string, value: string | Blob][]) {
    const form = new FormData();
    for (const [name, value] of fields) {
      if (typeof value === 'string') form.append(name, value);
      else form.append(name, value, 'notes.txt');
    }
    const request = new Request('http://local/v1/files', { method: 'POST', body: form });
    return request.arrayBuffer().then((body) =>
      fastify.inject({
        method: 'POST',
        url: '/v1/files',
        headers: { 'content-type': request.headers.get('content-type')! },
        payload: Buffer.from(body),
      })
    );
  }

  it('are refused over maxFileSize, storing nothing', async () => {
    await serve({ maxFileSize: 100 });

    const fits = await upload([['file', new Blob(['x'.repeat(100)])]]);
    expect(fits.statusCode).toBe(201);
    expect(fits.json()).toMatchObject({
      object: 'file',
      bytes: 100,
      filename: 'notes.txt',
      purpose: 'assistants',
    });
    const over = await upload([['file', new Blob(['x'.repeat(101)])]]);
    expect(over.statusCode).toBe(413);
    expect(over.json<OpenAIError>().error.type).toBe('invalid_request_error');

    const { body } = await call<List<{ id: string }>>('GET', '/v1/files');
    expect(body.data.map((file) => file.id)).toEqual([fits.json<{ id: string }>().id]);
  });

  it('are refused without a file, with an unknown purpose or not as a form', async () => {
    await serve();

    const missing = await upload([['purpose', 'assistants']]);
    expect(missing.statusCode).toBe(400);
    expect(missing.json<OpenAIError>().error.code).toBe('missing_file');
    const purpose = await upload([
      ['purpose', 'mining'],
      ['file', new Blob(['x'])],
    ]);
    expect(purpose.statusCode).toBe(400);
    expect(purpose.json()).toEqual(invalid('Invalid purpose: mining', 'purpose'));
    expect(await call('POST', '/v1/files', { file: 'x' })).toEqual({
      status: 400,
      body: invalid('Expected a multipart/form-data request'),
    });
  });

  it('come back byte for byte, listed newest first or by purpose', async () => {
    const storage = new InMemoryThreadStorage();
    const bytes = Buffer.from([0, 255, 10, 13, 128]);
    for (const [id, created_at] of [
      ['file-b', 2],
      ['file-a', 2],
      ['file-c', 1],
    ] as const) {
      await storage.saveFile(id, { id, created_at, content: bytes, filename: 'a.bin' });
    }
    await serve({ storage });
    const { id } = (
      await upload([
        ['purpose', 'vision'],
        ['file', new Blob([bytes.subarray(0, 2), bytes.subarray(2)])],
      ])
    ).json<{ id: string }>();

    const content = await fastify.inject({ method: 'GET', url: `/v1/files/${id}/content` });
    expect(content.headers['content-type']).toBe('application/octet-stream');
    expect(content.rawPayload).toEqual(bytes);
    expect((await call('GET', `/v1/files/${id}`)).body).toMatchObject({ id, purpose: 'vision' });

    const list = async (query: string) =>
      (await call<List<{ id: string }>>('GET', `/v1/files${query}`)).body.data.map((f) => f.id);
    expect(await list('')).toEqual([id, 'file-b', 'file-a', 'file-c']);
    expect(await list('?order=asc')).toEqual(['file-c', 'file-a', 'file-b', id]);
    expect(await list('?purpose=vision')).toEqual([id]);
    expect(await list('?limit=1&after=file-b')).toEqual(['file-a']);
  });

  it('are gone once deleted', async () => {
    await serve();
    const { id } = (await upload([['file', new Blob(['x'])]])).json<{ id: string }>();
    expect(await call('DELETE', `/v1/files/${id}`)).toEqual({
      status: 200,
      body: { id, object: 'file', deleted: true },
    });
    expect((await call('GET', `/v1/files/${id}/content`)).status).toBe(404);
  });
});

describe('API keys', () => {
  beforeEach(() => serve({ apiKeys: ['sk-one', 'sk-two'] }));

  it.each(['Bearer sk-one', 'Bearer sk-two', 'bearer  sk-one  ', 'Bearer\tsk-one'])(
    'let in %j',
    async (authorization) => {
      const { status } = await call('GET', '/v1/assistants', undefined, { authorization });
      expect(status).toBe(200);
    }
  );

  it.each([
    [undefined, 'missing_api_key'],
    ['Bearer sk-three', 'invalid_api_key'],
    ['Bearer sk-on', 'invalid_api_key'],
    ['Basic sk-one', 'invalid_api_key'],
    ['sk-one', 'invalid_api_key'],
  ])('keep out %j', async (authorization, code) => {
    const { status, body } = await call<OpenAIError>(
      'GET',
      '/v1/assistants?x=/health',
      undefined,
      authorization === undefined ? {} : { authorization }
    );
    expect(status).toBe(401);
    expect(body.error).toMatchObject({ type: 'invalid_request_error', code });
  });
});

describe('errors', () => {
  it.each([
    [400, 'invalid_request_error', 'invalid_request'],
    [401, 'invalid_request_error', 'invalid_api_key'],
    [403, 'invalid_request_error', 'permission_denied'],
    [404, 'invalid_request_error', 'not_found'],
    [429, 'rate_limit_error', 'rate_limit_exceeded'],
  ])('of status %i keep their message and tell clients their kind', async (status, type, code) => {
    class Refusing extends InMemoryThreadStorage {
      override listAssistants(): Promise<never> {
        return Promise.reject(Object.assign(new Error('try later'), { statusCode: status }));
      }
    }
    await serve({ storage: new Refusing() });
    expect(await call('GET', '/v1/assistants')).toEqual({
      status,
      body: { error: { message: 'try later', type, code } },
    });
  });

  it('of the server hide their message', async () => {
    class Broken extends InMemoryThreadStorage {
      override listAssistants(): Promise<never> {
        return Promise.reject(new Error('connect ECONNREFUSED 10.0.0.5:6379'));
      }
    }
    await serve({ storage: new Broken() });
    expect(await call('GET', '/v1/assistants')).toEqual({
      status: 500,
      body: {
        error: { message: 'Internal server error', type: 'server_error', code: 'internal_error' },
      },
    });
  });
});
