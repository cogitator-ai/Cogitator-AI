import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { statSync } from 'node:fs';
import { createHash, createPublicKey, verify as nodeVerify } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import {
  createBase64Tool,
  createCalcTool,
  createColorTool,
  createCompressionTool,
  createCsvTool,
  createDatetimeTool,
  createDiffTool,
  createHashTool,
  createJsonTool,
  createMarkdownTool,
  createRegexTool,
  createSemverTool,
  createSigningTool,
  createSlugTool,
  createTextcaseTool,
  createUnitsTool,
  createValidationTool,
  createXmlTool,
  getWasmPath,
} from '@cogitator-ai/wasm-tools';
import { SandboxManager } from '@cogitator-ai/sandbox';
import { Agent, Cogitator } from '@cogitator-ai/core';
import type { Tool, ToolContext } from '@cogitator-ai/types';
import { startFakeOllama } from '../../helpers/fake-ollama';

function wasmBuilt(): boolean {
  try {
    return statSync(getWasmPath('calc')).size > 0;
  } catch {
    return false;
  }
}

const describeIfWasm = wasmBuilt() ? describe : describe.skip;

function context(signal: AbortSignal = AbortSignal.timeout(60_000)): ToolContext {
  return { agentId: 'e2e-wasm', runId: 'e2e-wasm-run', signal };
}

async function run<T>(tool: Pick<Tool<never>, 'execute'>, params: unknown): Promise<T> {
  return (await tool.execute(params as never, context())) as T;
}

const SPKI_ED25519_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

describeIfWasm('WASM Tools: real execution (tool.execute)', () => {
  it('calc evaluates expressions and reports errors', async () => {
    expect(await run(createCalcTool(), { expression: '(2 + 3) * 4 - 10 % 4' })).toEqual({
      result: 18,
      expression: '(2 + 3) * 4 - 10 % 4',
    });
    expect(await run(createCalcTool(), { expression: '1/0' })).toMatchObject({
      error: 'Division by zero',
    });
  });

  it('hash matches node:crypto for unicode input', async () => {
    const text = 'Привет 😀';
    for (const algorithm of ['md5', 'sha1', 'sha256'] as const) {
      const out = await run<{ hash: string }>(createHashTool(), { text, algorithm });
      expect(out.hash).toBe(createHash(algorithm).update(text, 'utf8').digest('hex'));
    }
  });

  it('base64 round-trips and rejects garbage', async () => {
    const encoded = await run<{ result: string }>(createBase64Tool(), {
      text: 'héllo wörld?',
      operation: 'encode',
      urlSafe: true,
    });
    expect(encoded.result).toBe(Buffer.from('héllo wörld?').toString('base64url'));
    const decoded = await run<{ result: string }>(createBase64Tool(), {
      text: encoded.result,
      operation: 'decode',
    });
    expect(decoded.result).toBe('héllo wörld?');
    expect(
      await run<{ error?: string }>(createBase64Tool(), { text: '!!!', operation: 'decode' })
    ).toMatchObject({ error: expect.stringContaining('Invalid base64') });
  });

  it('json supports wildcard JSONPath queries', async () => {
    const out = await run(createJsonTool(), {
      json: JSON.stringify({ items: [{ id: 1 }, { id: 2 }] }),
      query: '$.items[*].id',
    });
    expect(out).toEqual({ result: [1, 2], type: 'array', found: true });
  });

  it('compression interoperates with zlib in both directions', async () => {
    const text = 'The quick brown fox jumps over the lazy dog. '.repeat(50);
    const compressed = await run<{ result: string }>(createCompressionTool(), {
      data: text,
      operation: 'compress',
    });
    expect(gunzipSync(Buffer.from(compressed.result, 'base64')).toString()).toBe(text);

    const restored = await run<{ result: string }>(createCompressionTool(), {
      data: gzipSync(text).toString('base64'),
      operation: 'decompress',
    });
    expect(restored.result).toBe(text);
  });

  it('signing generates keys with a host-provided seed and signs verifiably', async () => {
    const keys = await run<{ privateKey: string; publicKey: string }>(createSigningTool(), {
      operation: 'generateKeypair',
      algorithm: 'ed25519',
    });
    expect(keys.privateKey).toMatch(/^[0-9a-f]{64}$/);

    const signed = await run<{ signature: string }>(createSigningTool(), {
      operation: 'sign',
      algorithm: 'ed25519',
      privateKey: keys.privateKey,
      message: 'cogitator',
    });
    const publicKey = createPublicKey({
      key: Buffer.concat([SPKI_ED25519_PREFIX, Buffer.from(keys.publicKey, 'hex')]),
      format: 'der',
      type: 'spki',
    });
    expect(
      nodeVerify(null, Buffer.from('cogitator'), publicKey, Buffer.from(signed.signature, 'hex'))
    ).toBe(true);
  });

  it('markdown neutralizes javascript: links', async () => {
    const out = await run<{ html: string }>(createMarkdownTool(), {
      markdown: '# T\n\n[x](javascript:alert(1)) **b**',
    });
    expect(out.html).toBe('<h1>T</h1>\n<p><a href="#">x</a> <strong>b</strong></p>');
  });

  it('the other built-in modules load and produce correct results', async () => {
    expect(
      await run(createXmlTool(), { xml: '<a><b>1</b><c><b>2</b></c></a>', query: '//b/text()' })
    ).toEqual({ result: ['1', '2'], type: 'array' });
    expect(
      await run(createCsvTool(), { data: 'n,v\n"a,b",1', operation: 'parse', headers: true })
    ).toMatchObject({ result: [['a,b', '1']], headers: ['n', 'v'] });
    expect(
      await run(createDatetimeTool(), {
        date: '2024-01-31',
        operation: 'add',
        amount: 1,
        unit: 'months',
      })
    ).toMatchObject({ result: '2024-02-29T00:00:00.000Z' });
    expect(await run(createDiffTool(), { original: 'a\nb', modified: 'a\nc' })).toMatchObject({
      diff: '--- original\n+++ modified\n@@ -1,2 +1,2 @@\n a\n-b\n+c',
    });
    expect(await run(createSlugTool(), { text: 'Crème brûlée, hello/world' })).toMatchObject({
      slug: 'creme-brulee-hello-world',
    });
    expect(
      await run(createValidationTool(), { value: '2001:DB8:0:0:0:0:0:1', type: 'ipv6' })
    ).toMatchObject({ valid: true, normalized: '2001:db8::1' });
    expect(
      await run(createSemverTool(), { operation: 'satisfies', version: '1.4.2', range: '^1.2.0' })
    ).toMatchObject({ satisfies: true });
    expect(
      await run(createTextcaseTool(), { text: 'maxRetryCount', to: 'constant' })
    ).toMatchObject({ result: 'MAX_RETRY_COUNT' });
    expect(await run(createUnitsTool(), { value: 100, from: 'C', to: 'F' })).toMatchObject({
      value: 212,
    });
    expect(
      await run(createColorTool(), { operation: 'contrast', color: '#000', color2: '#fff' })
    ).toMatchObject({ ratio: 21 });
  });

  it('regex rejects ambiguous repeats and the timeout stops other slow patterns', async () => {
    expect(
      await run(createRegexTool(), { text: 'aaaa', pattern: '(a|aa)+$', operation: 'test' })
    ).toMatchObject({ error: expect.stringContaining('ReDoS') });

    const started = Date.now();
    await expect(
      run(createRegexTool({ timeout: 500 }), {
        text: `${'a'.repeat(40)}!`,
        pattern: '(a+){20}$',
        operation: 'test',
      })
    ).rejects.toThrow('timed out after 500ms');
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

describeIfWasm('WASM Tools: execution through @cogitator-ai/sandbox', () => {
  let manager: SandboxManager;

  beforeAll(async () => {
    manager = new SandboxManager();
    await manager.initialize();
  });

  afterAll(async () => {
    await manager.shutdown();
  });

  it('runs pre-built tools with their sandbox config', async () => {
    const hashTool = createHashTool();
    const result = await manager.execute(
      { command: [], stdin: JSON.stringify({ text: 'abc', algorithm: 'sha256' }), timeout: 10_000 },
      hashTool.sandbox!
    );
    expect(result.success).toBe(true);
    if (result.success) {
      expect(JSON.parse(result.data.stdout)).toEqual({
        hash: createHash('sha256').update('abc').digest('hex'),
        algorithm: 'sha256',
      });
    }
  });

  it('receives the host-generated signing seed from schema validation', async () => {
    const signingTool = createSigningTool();
    const args = signingTool.parameters.parse({
      operation: 'generateKeypair',
      algorithm: 'ed25519',
    });
    const result = await manager.execute(
      { command: [], stdin: JSON.stringify(args), timeout: 20_000 },
      signingTool.sandbox!
    );
    expect(result.success).toBe(true);
    if (result.success) {
      expect(JSON.parse(result.data.stdout)).toMatchObject({
        privateKey: (args as { seed: string }).seed,
        publicKey: expect.stringMatching(/^[0-9a-f]{64}$/),
      });
    }
  });
});

describeIfWasm('WASM Tools: as tools of an agent', () => {
  it('compute what the model asks for and give it the result', async () => {
    const fake = await startFakeOllama(
      (messages) => {
        const last = messages.at(-1)!;
        return last.role === 'tool'
          ? { content: `It is ${(JSON.parse(last.content) as { result: number }).result}.` }
          : { toolCalls: [{ name: 'calculate', arguments: { expression: '1234 * 5678' } }] };
      },
      ['qwen2.5:0.5b']
    );
    const cogitator = new Cogitator({ llm: { providers: { ollama: { baseUrl: fake.url } } } });
    try {
      const result = await cogitator.run(
        new Agent({
          name: 'calculator',
          model: 'ollama/qwen2.5:0.5b',
          instructions: 'Use the calculate tool.',
          tools: [createCalcTool()],
        }),
        { input: 'What is 1234 times 5678?' }
      );
      expect(result.output).toBe('It is 7006652.');
    } finally {
      await cogitator.close();
      await fake.close();
    }
  });
});
