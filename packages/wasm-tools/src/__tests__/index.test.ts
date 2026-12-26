import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../runtime.js', () => ({
  invokeWasm: vi.fn().mockResolvedValue({ ok: true }),
}));

import { invokeWasm } from '../runtime.js';
import {
  defineWasmTool,
  getWasmPath,
  createCalcTool,
  createHashTool,
  createJsonTool,
  createBase64Tool,
  createSlugTool,
  createTextcaseTool,
  createUnitsTool,
  createValidationTool,
  createDiffTool,
  createRegexTool,
  createCsvTool,
  createMarkdownTool,
  createXmlTool,
  createDatetimeTool,
  createCompressionTool,
  createSigningTool,
  createColorTool,
  createSemverTool,
  signingToolSchema,
} from '../index.js';
import { basename } from 'node:path';
import { z } from 'zod';
import { runPlugin } from './helpers/run-plugin.js';

describe('defineWasmTool', () => {
  it('defaults wasmFunction to "run" and timeout to 5000', () => {
    const tool = defineWasmTool({
      name: 'test',
      description: 'test',
      wasmModule: '/path.wasm',
      parameters: z.object({}),
    });

    expect(tool.sandbox!.wasmFunction).toBe('run');
    expect(tool.sandbox!.timeout).toBe(5000);
  });

  describe('execute', () => {
    beforeEach(() => {
      vi.mocked(invokeWasm).mockClear();
    });

    it('runs the WASM module with validated params and returns its output', async () => {
      const tool = defineWasmTool({
        name: 'test',
        description: 'test',
        wasmModule: '/path.wasm',
        wasmFunction: 'process',
        parameters: z.object({ a: z.string(), n: z.number().default(3) }),
        timeout: 1234,
        wasi: true,
      });
      const controller = new AbortController();

      const result = await tool.execute({ a: 'hello' } as never, {
        agentId: 'a',
        runId: 'r',
        signal: controller.signal,
      });

      expect(result).toEqual({ ok: true });
      expect(invokeWasm).toHaveBeenCalledWith({
        toolName: 'test',
        wasmModule: '/path.wasm',
        wasmFunction: 'process',
        wasi: true,
        timeout: 1234,
        input: JSON.stringify({ a: 'hello', n: 3 }),
        signal: controller.signal,
      });
    });

    it('rejects invalid params before touching WASM', async () => {
      const tool = defineWasmTool({
        name: 'test',
        description: 'test',
        wasmModule: '/path.wasm',
        parameters: z.object({ a: z.string() }),
      });

      await expect(tool.execute({ a: 1 } as never, {} as never)).rejects.toThrow();
      expect(invokeWasm).not.toHaveBeenCalled();
    });

    it('works without a tool context and exposes the timeout on the tool', async () => {
      const tool = defineWasmTool({
        name: 'test',
        description: 'test',
        wasmModule: '/path.wasm',
        parameters: z.object({}),
      });

      await tool.execute({}, undefined as never);
      expect(tool.timeout).toBe(5000);
      expect(vi.mocked(invokeWasm).mock.calls[0][0]).toMatchObject({
        wasi: false,
        signal: undefined,
      });
    });
  });

  describe('signingToolSchema seed generation', () => {
    it('adds a secure random hex seed for generateKeypair when none is given', () => {
      const first = signingToolSchema.parse({ operation: 'generateKeypair', algorithm: 'ed25519' });
      const second = signingToolSchema.parse({
        operation: 'generateKeypair',
        algorithm: 'ed25519',
      });
      expect(first.seed).toMatch(/^[0-9a-f]{64}$/);
      expect(first.seed).not.toBe(second.seed);
    });

    it('encodes the generated seed as base64 when requested', () => {
      const parsed = signingToolSchema.parse({
        operation: 'generateKeypair',
        algorithm: 'ed25519',
        encoding: 'base64',
      });
      expect(Buffer.from(parsed.seed!, 'base64')).toHaveLength(32);
    });

    it('keeps a caller-provided seed and leaves other operations untouched', () => {
      expect(
        signingToolSchema.parse({ operation: 'generateKeypair', algorithm: 'ed25519', seed: 'ab' })
          .seed
      ).toBe('ab');
      expect(
        signingToolSchema.parse({ operation: 'sign', algorithm: 'ed25519', message: 'm' }).seed
      ).toBeUndefined();
    });

    it('still exposes the input schema to the LLM', () => {
      const json = createSigningTool().toJSON();
      expect(json.parameters.properties).toHaveProperty('operation');
      expect(json.parameters.properties).toHaveProperty('seed');
      expect(json.parameters.required).toEqual(['operation', 'algorithm']);
    });
  });
});

describe('defineWasmTool schemas', () => {
  it('keeps the definitions a recursive parameter schema refers to', () => {
    interface Expr {
      op: string;
      args: Expr[];
    }
    const ExprSchema: z.ZodType<Expr> = z.lazy(() =>
      z.object({ op: z.string(), args: z.array(ExprSchema) })
    );
    const tool = defineWasmTool({
      name: 'evaluate',
      description: 'Evaluate an expression tree',
      wasmModule: '/path.wasm',
      parameters: z.object({ expr: ExprSchema }),
    });

    const { parameters } = tool.toJSON();
    const ref = (parameters.properties.expr as { $ref: string }).$ref;
    const [, container, name] = ref.split('/');

    expect(parameters).not.toHaveProperty('$schema');
    expect((parameters[container] as Record<string, unknown>)[name]).toMatchObject({
      type: 'object',
    });
  });
});

describe('pre-built tools', () => {
  it.each([
    ['calculate', createCalcTool],
    ['hash_text', createHashTool],
    ['process_json', createJsonTool],
    ['base64', createBase64Tool],
    ['slug', createSlugTool],
    ['textcase', createTextcaseTool],
    ['units', createUnitsTool],
    ['validate', createValidationTool],
    ['diff', createDiffTool],
    ['regex', createRegexTool],
    ['csv', createCsvTool],
    ['markdown', createMarkdownTool],
    ['xml', createXmlTool],
    ['datetime', createDatetimeTool],
    ['compression', createCompressionTool],
    ['signing', createSigningTool],
    ['color', createColorTool],
    ['semver', createSemverTool],
  ])('%s calls a function its own plugin exports, with WASI', (name, create) => {
    const tool = create();
    const { wasmModule = '', wasmFunction = '', wasi } = tool.sandbox ?? {};
    const plugin = basename(wasmModule, '.wasm');
    expect(tool.name).toBe(name);
    expect(wasmModule).toBe(getWasmPath(plugin));
    expect(wasi).toBe(true);
    expect(runPlugin(plugin, wasmFunction, {}).output).toBeTypeOf('object');
    expect(create({ timeout: 1234 }).timeout).toBe(1234);
  });
});
