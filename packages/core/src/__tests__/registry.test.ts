import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { Tool } from '@cogitator-ai/types';
import { getLogger } from '../logger';
import { ToolRegistry } from '../registry';
import { tool } from '../tool';

const named = (name: string): Tool =>
  tool({
    name,
    description: `Test tool: ${name}`,
    parameters: z.object({ input: z.string() }),
    execute: async () => 'result',
  });

describe('ToolRegistry', () => {
  let registry: ToolRegistry;
  let replaced: unknown[];

  beforeEach(() => {
    registry = new ToolRegistry();
    replaced = [];
    vi.spyOn(getLogger(), 'warn').mockImplementation((message, meta) => {
      if (message.includes('replaces another tool')) replaced.push(meta?.tool);
    });
  });
  afterEach(() => vi.restoreAllMocks());

  it('finds tools by name and forgets them on clear', () => {
    const [a, b] = [named('a'), named('b')];
    registry.registerMany([a, b]);

    expect(registry.get('a')).toBe(a);
    expect(registry.has('b')).toBe(true);
    expect(registry.has('c')).toBe(false);
    expect(registry.getAll()).toEqual([a, b]);
    expect(registry.getNames()).toEqual(['a', 'b']);

    registry.clear();
    expect(registry.getAll()).toEqual([]);
  });

  it('gives the schemas of the tools, or of the ones asked for', () => {
    registry.registerMany([named('a'), named('b')]);

    expect(registry.getSchemas((each) => each.name === 'b')).toEqual([
      {
        name: 'b',
        description: 'Test tool: b',
        parameters: {
          type: 'object',
          properties: { input: { type: 'string' } },
          required: ['input'],
        },
      },
    ]);
    expect(registry.getSchemas()).toHaveLength(2);
  });

  it('gives the schema of a hand-built tool without toJSON', () => {
    const { toJSON: _toJSON, ...handBuilt } = named('plain');
    registry.register(handBuilt as Tool);

    expect(registry.getSchemas()[0].parameters.properties).toEqual({ input: { type: 'string' } });
  });

  it('lets the later of two tools of one name win, with a warning', () => {
    const [first, second] = [named('search'), named('search')];
    registry.register(first);
    registry.register(first);
    expect(replaced).toEqual([]);

    registry.register(second);
    expect(registry.getAll()).toEqual([second]);
    expect(replaced).toEqual(['search']);

    registry.registerMany([named('search'), named('b'), named('b')]);
    expect(replaced).toEqual(['search', 'search', 'b']);
  });

  it('replaces a tool on purpose without a warning', () => {
    const replacement = named('search');
    registry.register(named('search'));
    registry.register(replacement, { replace: true });

    expect(registry.get('search')).toBe(replacement);
    expect(replaced).toEqual([]);
  });

  it('takes tools out again, but not the ones that replaced them since', () => {
    const remove = registry.registerMany([named('a'), named('b')]);
    const later = named('b');
    registry.register(later, { replace: true });

    remove();

    expect(registry.getAll()).toEqual([later]);
  });

  it('refuses a hand-built tool whose maxResultLength is not a positive integer', () => {
    expect(() => registry.register({ ...named('dump'), maxResultLength: -1 })).toThrow(
      /maxResultLength of tool "dump" must be a positive integer/
    );
    expect(registry.has('dump')).toBe(false);
  });
});
