import { describe, it, expect } from 'vitest';
import { jsonParse, jsonStringify } from '../tools/json';
import { createToolContext } from './helpers/tool-context';

describe('json_parse', () => {
  const parse = (json: string) => jsonParse.execute({ json }, createToolContext());

  it('gives the value, null and false included', async () => {
    expect(await parse('{"name": "test", "list": [1]}')).toEqual({
      result: { name: 'test', list: [1] },
      valid: true,
    });
    expect(await parse('null')).toEqual({ result: null, valid: true });
    expect(await parse('false')).toEqual({ result: false, valid: true });
  });

  it('says what is wrong with broken JSON', async () => {
    expect(await parse('{"unclosed": ')).toEqual({
      error: expect.stringContaining('JSON'),
      valid: false,
    });
  });
});

describe('json_stringify', () => {
  const stringify = (args: Parameters<typeof jsonStringify.execute>[0]) =>
    jsonStringify.execute(args, createToolContext());

  it('writes one line, or indents when asked to', async () => {
    const data = { a: 1 };
    expect(await stringify({ data, indent: 4 })).toEqual({ result: '{"a":1}', pretty: false });
    expect(await stringify({ data, pretty: true })).toEqual({
      result: '{\n  "a": 1\n}',
      pretty: true,
    });
    expect(await stringify({ data, pretty: true, indent: 4 })).toMatchObject({
      result: '{\n    "a": 1\n}',
    });
  });

  it('answers with an error for a value JSON cannot hold', async () => {
    const data: Record<string, unknown> = {};
    data.self = data;
    expect(await stringify({ data })).toEqual({ error: expect.stringContaining('circular') });
  });
});
