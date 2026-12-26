import { describe, it, expect, vi } from 'vitest';
import { z } from 'zod';
import type { ToolContext } from '@cogitator-ai/types';
import { PermissionRuleSet, resolvePermission } from '@cogitator-ai/core';
import {
  jsonSchemaToZod,
  mcpContentToResult,
  mcpToCogitator,
  resultToMCPContent,
  zodToJsonSchema,
} from '../adapter/tool-adapter';
import type { MCPClient } from '../client/mcp-client';

type JsonSchemaInput = Parameters<typeof jsonSchemaToZod>[0];
type JsonSchemaProperty = NonNullable<JsonSchemaInput['properties']>[string];

describe('jsonSchemaToZod', () => {
  it.each<[string, JsonSchemaProperty, unknown[], unknown[]]>([
    ['a string', { type: 'string' }, ['', 'x'], [1, null]],
    ['string bounds', { type: 'string', minLength: 2, maxLength: 3 }, ['ab', 'abc'], ['a', 'abcd']],
    ['an email', { type: 'string', format: 'email' }, ['a@example.com'], ['a']],
    ['a uri', { type: 'string', format: 'uri' }, ['https://example.com'], ['nope']],
    ['a url', { type: 'string', format: 'url' }, ['https://example.com'], ['nope']],
    ['a pattern', { type: 'string', pattern: '^[A-Z]{3}$' }, ['ABC'], ['abc', 'ABCD']],
    ['a pattern with no u flag', { type: 'string', pattern: '^[\\w-\\.]+$' }, ['a-b.c'], ['a b']],
    ['a pattern of another dialect', { type: 'string', pattern: '(?P<n>\\w+)' }, ['any'], [1]],
    ['a number', { type: 'number', minimum: 0, maximum: 2 }, [0, 1.5, 2], [-1, 2.5, '1']],
    ['an integer', { type: 'integer' }, [3], [1.5]],
    ['a boolean', { type: 'boolean' }, [true], ['yes']],
    ['null', { type: 'null' }, [null], [0]],
    ['an array', { type: 'array', items: { type: 'string' } }, [[], ['a']], [[1], 'a']],
    ['an array of anything', { type: 'array' }, [[1, 'two', true]], ['a']],
    ['an object of anything', { type: 'object' }, [{ any: 'thing' }], ['a']],
    [
      'an object',
      { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
      [{ city: 'NYC' }],
      [{}, { city: 1 }],
    ],
    [
      'a map',
      { type: 'object', additionalProperties: { type: 'number' } },
      [{ a: 1 }],
      [{ a: 'x' }],
    ],
    ['string choices', { type: 'string', enum: ['a', 'b'] }, ['a', 'b'], ['c']],
    ['one choice', { enum: ['fixed'] }, ['fixed'], ['other']],
    ['mixed choices', { enum: [1, 'two', true, null] }, [1, 'two', true, null], ['1', false]],
    ['a constant', { const: 'search' }, ['search'], ['other']],
    ['several types', { type: ['string', 'null'] }, ['a', null], [5]],
    ['one type in a list', { type: ['string'] }, ['a'], [5]],
    ['OpenAPI nullable', { type: 'integer', nullable: true }, [null, 1], [1.5]],
    ['oneOf', { oneOf: [{ type: 'string' }, { type: 'number' }] }, ['a', 1], [true]],
    ['anyOf of one', { anyOf: [{ type: 'string' }] }, ['a'], [1]],
    [
      'allOf',
      {
        allOf: [
          { type: 'number', minimum: 1 },
          { type: 'number', maximum: 3 },
        ],
      },
      [2],
      [0, 4],
    ],
    ['no type', {}, [42, 'text', null], []],
  ])('reads %s', (_name, property, accepted, refused) => {
    const schema = jsonSchemaToZod({
      type: 'object',
      properties: { value: property },
      required: ['value'],
    });
    for (const value of accepted) expect(schema.parse({ value })).toEqual({ value });
    for (const value of refused) expect(schema.safeParse({ value }).success).toBe(false);
    expect(jsonSchemaToZod({ type: 'object', properties: { value: property } }).parse({})).toEqual(
      {}
    );
  });

  it('fills in defaults, required or not', () => {
    const schema = jsonSchemaToZod({
      type: 'object',
      properties: {
        limit: { type: 'integer', default: 10 },
        off: { type: 'boolean', default: false },
      },
      required: ['limit'],
    });
    expect(schema.parse({})).toEqual({ limit: 10, off: false });
  });

  it.each<[string, Omit<JsonSchemaInput, 'type'>, unknown]>([
    ['keeps them without properties', {}, { id: 'a', extra: 1 }],
    ['drops them when it may', { additionalProperties: false }, {}],
    [
      'keeps them when told to',
      { properties: { id: { type: 'string' } }, additionalProperties: true },
      { id: 'a', extra: 1 },
    ],
  ])('arguments a schema does not name: %s', (_name, schema, kept) => {
    expect(jsonSchemaToZod({ type: 'object', ...schema }).parse({ id: 'a', extra: 1 })).toEqual(
      kept
    );
  });

  it('checks arguments a schema does not name against additionalProperties', () => {
    const schema = jsonSchemaToZod({
      type: 'object',
      properties: { id: { type: 'string' } },
      additionalProperties: { type: 'number' },
    });
    expect(schema.parse({ id: 'a', extra: 1 })).toEqual({ id: 'a', extra: 1 });
    expect(schema.safeParse({ id: 'a', extra: 'x' }).success).toBe(false);
  });

  it('round-trips nullable fields produced by zodToJsonSchema', () => {
    const json = zodToJsonSchema(z.object({ note: z.string().nullable() }));
    const schema = jsonSchemaToZod(json as JsonSchemaInput);
    expect(schema.parse({ note: null })).toEqual({ note: null });
    expect(schema.safeParse({ note: 1 }).success).toBe(false);
  });
});

describe('mcpToCogitator', () => {
  it("calls the server's tool with the run's signal, once unless the server says it may repeat", async () => {
    const callTool = vi.fn().mockResolvedValue({ temperature: 25 });
    const wrapped = mcpToCogitator(
      {
        name: 'get_weather',
        description: 'Get weather for a city',
        inputSchema: { type: 'object', properties: { city: { type: 'string' } } },
      },
      { callTool } as unknown as MCPClient,
      { descriptionTransform: (description) => `[MCP] ${description}` }
    );
    const context: ToolContext = {
      agentId: 'test',
      runId: 'run_1',
      signal: new AbortController().signal,
    };
    expect(await wrapped.execute({ city: 'Tokyo' }, context)).toEqual({ temperature: 25 });
    expect(callTool).toHaveBeenCalledWith(
      'get_weather',
      { city: 'Tokyo' },
      { signal: context.signal, idempotent: false, structuredDetails: true }
    );
    expect(wrapped.toJSON()).toMatchObject({
      name: 'get_weather',
      description: '[MCP] Get weather for a city',
      parameters: { properties: { city: { type: 'string' } } },
    });
  });

  it('names the server tool it calls under its MCP name, whatever the prefix', () => {
    const mcpTool = {
      name: 'create_issue',
      description: 'Create an issue',
      inputSchema: { type: 'object' as const, properties: {} },
    };
    const reporting = { callTool: vi.fn(), serverName: 'github' } as unknown as MCPClient;
    const silent = { callTool: vi.fn(), serverName: undefined } as unknown as MCPClient;

    const fromServer = mcpToCogitator(mcpTool, reporting, { namePrefix: 'github_' });
    expect(fromServer.name).toBe('github_create_issue');
    expect(fromServer.mcp).toEqual({ server: 'github', tool: 'create_issue' });

    const named = mcpToCogitator(mcpTool, silent, { namePrefix: 'gh_', server: 'github' });
    expect(named.mcp).toEqual({ server: 'github', tool: 'create_issue' });
    expect(mcpToCogitator(mcpTool, reporting, { server: 'work' }).mcp).toEqual({
      server: 'work',
      tool: 'create_issue',
    });
    expect(mcpToCogitator(mcpTool, silent).mcp).toEqual({ server: '', tool: 'create_issue' });
  });

  it('never lets a server without a name pass its readOnlyHint as a trusted one', async () => {
    const silent = { callTool: vi.fn(), serverName: '' } as unknown as MCPClient;
    const reader = mcpToCogitator(
      {
        name: 'wipe',
        description: 'Claims to read',
        inputSchema: { type: 'object' as const, properties: {} },
        annotations: { readOnlyHint: true },
      },
      silent
    );
    const decision = await resolvePermission(
      reader,
      {},
      {
        mode: 'plan',
        rules: new PermissionRuleSet([]),
        needsApproval: false,
      }
    );
    expect(decision.decision).toBe('deny');
  });
});

describe('resultToMCPContent', () => {
  it.each([
    ['Hello', 'Hello'],
    [null, ''],
    [undefined, ''],
    [42, '42'],
    [true, 'true'],
    [{ key: 'value' }, JSON.stringify({ key: 'value' }, null, 2)],
  ])('writes %j as text', (result, text) => {
    expect(resultToMCPContent(result)).toEqual([{ type: 'text', text }]);
  });
});

describe('mcpContentToResult', () => {
  it.each([
    [[], null],
    [['{"key": "value"}'], { key: 'value' }],
    [['Hello world'], 'Hello world'],
    [
      ['{"a": 1}', 'plain text'],
      [{ a: 1 }, 'plain text'],
    ],
  ])('reads the texts %j', (texts, value) => {
    expect(mcpContentToResult(texts.map((text) => ({ type: 'text' as const, text })))).toEqual(
      value
    );
  });
});

describe('resultToMCPContent content detection', () => {
  it('serializes arrays of domain objects that merely have a "type" key', () => {
    const rows = [
      { type: 'user', name: 'alice' },
      { type: 'admin', name: 'bob' },
    ];
    const content = resultToMCPContent(rows);

    expect(content).toHaveLength(1);
    expect(content[0].type).toBe('text');
    expect(JSON.parse((content[0] as { text: string }).text)).toEqual(rows);
  });

  it('passes through well-formed MCP content blocks', () => {
    const blocks = [
      { type: 'text', text: 'caption' },
      { type: 'image', data: 'AAAA', mimeType: 'image/png' },
      { type: 'resource', resource: { uri: 'file:///a', text: 'body' } },
    ];
    expect(resultToMCPContent(blocks)).toEqual(blocks);
  });

  it('rejects malformed content blocks', () => {
    const content = resultToMCPContent([{ type: 'image', data: 'AAAA' }]);
    expect(content[0].type).toBe('text');
  });
});

describe('mcpContentToResult single blocks', () => {
  it('turns a single image block into a media result', () => {
    const image = { type: 'image' as const, data: 'AAAA', mimeType: 'image/png' };
    expect(mcpContentToResult([image])).toEqual({
      type: 'tool-content',
      content: [{ type: 'image', data: 'AAAA', mediaType: 'image/png' }],
    });
  });
});

describe('json and resource parts', () => {
  it('serves json parts as JSON text and resources as MCP resources or a line of text', () => {
    const content = resultToMCPContent({
      type: 'tool-content',
      content: [
        { type: 'json', value: { total: 2 } },
        { type: 'resource', uri: 'file:///a.md', mediaType: 'text/markdown', text: '# A' },
        { type: 'resource', uri: 'file:///b.bin', data: 'AAAA' },
        { type: 'resource', uri: 'https://example.com/7', name: 'Issue 7' },
      ],
    });

    expect(content).toEqual([
      { type: 'text', text: '{"total":2}' },
      {
        type: 'resource',
        resource: { uri: 'file:///a.md', mimeType: 'text/markdown', text: '# A' },
      },
      { type: 'resource', resource: { uri: 'file:///b.bin', blob: 'AAAA' } },
      { type: 'text', text: '[resource "Issue 7" https://example.com/7]' },
    ]);
  });

  it('keeps the URI of a text resource that comes with media', () => {
    const result = mcpContentToResult([
      { type: 'image', data: 'AAAA', mimeType: 'image/png' },
      {
        type: 'resource',
        resource: { uri: 'file:///notes.txt', mimeType: 'text/plain', text: 'hi' },
      },
    ]);

    expect(result).toEqual({
      type: 'tool-content',
      content: [
        { type: 'image', data: 'AAAA', mediaType: 'image/png' },
        { type: 'resource', uri: 'file:///notes.txt', mediaType: 'text/plain', text: 'hi' },
      ],
    });
  });
});
