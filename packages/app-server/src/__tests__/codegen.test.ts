import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  APP_SERVER_METHODS,
  APP_SERVER_NOTIFICATIONS,
  APP_SERVER_SCHEMAS,
} from '../protocol/methods';
import { generateJsonSchema } from '../codegen/json-schema';
import { generateTypeScriptClient, printType } from '../codegen/typescript';

const GENERATED = fileURLToPath(new URL('../client/generated.ts', import.meta.url));

describe('codegen', () => {
  it('has the committed client in step with the schemas', () => {
    const committed = readFileSync(GENERATED, 'utf8');
    const fresh = generateTypeScriptClient();
    expect(
      fresh === committed,
      'src/client/generated.ts is stale: run pnpm --filter @cogitator-ai/app-server generate'
    ).toBe(true);
  });

  it('bundles every type, method and notification into one JSON Schema', () => {
    const bundle = generateJsonSchema();
    expect(Object.keys(bundle.$defs)).toEqual(APP_SERVER_SCHEMAS.map(([name]) => name));
    expect(Object.keys(bundle['x-methods'])).toEqual(Object.keys(APP_SERVER_METHODS));
    expect(Object.keys(bundle['x-notifications'])).toEqual(Object.keys(APP_SERVER_NOTIFICATIONS));
    expect(bundle['x-methods']['turn/start']).toMatchObject({
      params: { $ref: '#/$defs/TurnStartParams' },
      result: { $ref: '#/$defs/TurnStartResult' },
      clientName: 'turnStart',
    });
    expect(bundle['x-serverRequests']['approval/request']?.params.$ref).toBe(
      '#/$defs/ApprovalRequestParams'
    );
    for (const schema of Object.values(bundle.$defs)) {
      expect(schema).not.toHaveProperty('$id');
      expect(schema).not.toHaveProperty('additionalProperties', false);
    }
    expect(JSON.parse(JSON.stringify(bundle))).toEqual(bundle);
  });

  it('prints JSON Schema as TypeScript types', () => {
    expect(printType({ type: 'string' })).toBe('string');
    expect(printType({ type: ['string', 'null'] })).toBe('string | null');
    expect(printType({ enum: ['a', "it's"] })).toBe("'a' | 'it\\'s'");
    expect(printType({ const: 3 })).toBe('3');
    expect(printType({ $ref: '#/$defs/Thread' })).toBe('Thread');
    expect(
      printType({ type: 'array', items: { anyOf: [{ type: 'number' }, { type: 'boolean' }] } })
    ).toBe('Array<number | boolean>');
    expect(printType({ type: 'object', additionalProperties: { type: 'number' } })).toBe(
      'Record<string, number>'
    );
    expect(printType({})).toBe('unknown');
    expect(
      printType({
        type: 'object',
        properties: { 'a-b': { type: 'string', description: 'Dashed' }, c: { type: 'integer' } },
        required: ['c'],
      })
    ).toBe("{\n  /** Dashed */\n  'a-b'?: string;\n  c: number;\n}");
  });
});
