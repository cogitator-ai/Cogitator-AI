import { describe, it, expect } from 'vitest';
import type { CapabilityGap, ToolContext } from '@cogitator-ai/types';
import {
  ToolGenerator,
  buildToolGenerationPrompt,
  buildToolImprovementPrompt,
  parseToolGenerationResponse,
  type ToolGeneratorOptions,
} from '../tool-generation';
import { backend, generated, promptOf, toolConfig } from './fixtures';

const gap: CapabilityGap = {
  id: 'gap_double',
  description: 'No tool can double a number',
  requiredCapability: 'Twice the value',
  suggestedToolName: 'Double Number',
  complexity: 'simple',
  confidence: 0.9,
};

const DOUBLE =
  "async function execute(params) { if (typeof params.value !== 'number') { throw new Error('value required'); } return params.value * 2; }";

const answer = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    name: 'double_number',
    description: 'Doubles a number',
    implementation: DOUBLE,
    parameters: { type: 'object', properties: { value: { type: 'number' } }, required: ['value'] },
    ...over,
  });

const broken = "async function execute(params) { throw new Error('todo'); }";

function generatorOf(answers: string[], over: Partial<ToolGeneratorOptions> = {}) {
  const queue = [...answers];
  const llm = backend(() => (queue.length > 1 ? queue.shift()! : queue[0]));
  const generator = new ToolGenerator({ llm, model: 'coder', config: toolConfig, ...over });
  return { llm, generator, prompt: (call: number) => promptOf(llm.chat.mock.calls[call]?.[0]) };
}

const context: ToolContext = { agentId: 'a', runId: 'r', signal: new AbortController().signal };

describe('ToolGenerator.generate', () => {
  it('asks for a tool, tries it and hands it over as validated', async () => {
    const { generator, llm, prompt } = generatorOf([answer({ reasoning: 'simple' })], {
      maxTokens: 1200,
    });
    const existing = generator.createExecutableTool(
      generated('', { name: 'half', description: 'Halves' })
    );

    const result = await generator.generate(gap, [existing]);

    expect(result).toMatchObject({
      success: true,
      iterations: 1,
      tool: {
        name: 'double_number',
        description: 'Doubles a number',
        status: 'validated',
        validationScore: 1,
        metadata: { gapId: 'gap_double', capability: 'Twice the value', reasoning: 'simple' },
      },
    });
    expect(llm.chat).toHaveBeenCalledTimes(1);
    expect(llm.chat.mock.calls[0][0]).toMatchObject({ model: 'coder', maxTokens: 1200 });
    expect(prompt(0)).toContain('Create a tool named "double_number"');
    expect(prompt(0)).toContain('- half: Halves');
    expect(prompt(0)).toContain('No eval, Function constructor, process');
  });

  it('sends the issues back and keeps the identity of the tool', async () => {
    const { generator, prompt } = generatorOf([
      answer({ implementation: broken, examples: [{ input: { value: 2 } }] }),
      answer({ name: 'renamed', description: '' }),
    ]);

    const result = await generator.generate(gap, []);

    expect(prompt(1)).toContain('[LOGIC] Test failed for input {"value":2}: todo');
    expect(prompt(1)).toContain(broken);
    expect(result).toMatchObject({
      success: true,
      iterations: 2,
      tool: {
        name: 'double_number',
        description: 'Doubles a number',
        implementation: DOUBLE,
        version: 2,
        metadata: { examples: [{ input: { value: 2 } }], previousVersion: 1, gapId: 'gap_double' },
      },
    });
  });

  it('runs the test cases of the caller', async () => {
    const { generator } = generatorOf([answer()]);
    const wrong = await generator.generate(gap, [], [{ input: { value: 2 }, expectedOutput: 5 }]);
    expect(wrong).toMatchObject({
      success: false,
      iterations: 2,
      error: 'Failed to generate valid tool after 2 iterations',
    });
    expect(
      (await generator.generate(gap, [], [{ input: { value: 2 }, expectedOutput: 4 }])).success
    ).toBe(true);
  });

  it('stops when the code stays unsafe', async () => {
    const { generator, llm } = generatorOf(
      [answer({ implementation: 'async function execute() { return eval("1"); }' })],
      {
        config: { ...toolConfig, maxIterationsPerTool: 5 },
      }
    );
    const result = await generator.generate(gap, []);
    expect(result).toMatchObject({ success: false, iterations: 2 });
    expect(result.error).toMatch(/^Security issues persist after 2 iterations: .*no_eval/);
    expect(result.tool?.status).toBe('pending_validation');
    expect(llm.chat).toHaveBeenCalledTimes(2);
  });

  it('spends an iteration on an answer it cannot read, before or after the first tool', async () => {
    const config = { ...toolConfig, maxIterationsPerTool: 4 };
    const { generator } = generatorOf(
      ['no json', answer({ implementation: broken, examples: [{ value: 1 }] }), 'sorry', answer()],
      { config }
    );
    expect(await generator.generate(gap, [])).toMatchObject({ success: true, iterations: 4 });
    expect(await generatorOf(['no json']).generator.generate(gap, [])).toMatchObject({
      success: false,
      tool: null,
      iterations: 2,
    });
  });

  it('reports a backend that fails', async () => {
    const { generator } = generatorOf([''], {
      llm: backend(() => {
        throw new Error('rate limited');
      }),
    });
    expect(await generator.generate(gap, [])).toMatchObject({
      success: false,
      iterations: 1,
      error: 'rate limited',
    });
  });

  it.each([
    ['', 'Twice the value'],
    ['no tool can DOUBLE a number!', 'Twice the value'],
    [' Doubles it ', 'Doubles it'],
  ])('describes what the tool does, not the gap: %j', async (description, expected) => {
    const result = await generatorOf([answer({ description })]).generator.generate(gap, []);
    expect(result.tool?.description).toBe(expected);
  });

  it('generateQuick holds the tool to the parameters asked for, or gives null', async () => {
    const { generator, prompt } = generatorOf([answer()]);
    const tool = await generator.generateQuick('Double a number', 'double_number', {
      value: { type: 'number' },
    });
    expect(tool?.parameters).toEqual({ type: 'object', properties: { value: { type: 'number' } } });
    expect(prompt(0)).toContain('MUST accept exactly this parameters JSON Schema');
    expect(
      await generatorOf(['no json']).generator.generateQuick('Nothing', 'nothing', {})
    ).toBeNull();
  });
});

describe('ToolGenerator.createExecutableTool', () => {
  const { generator } = generatorOf(['']);
  const executable = (parameters: Record<string, unknown>, code = DOUBLE) =>
    generator.createExecutableTool(generated(code, { name: 'double', parameters }));

  it('runs in the sandbox and passes failures on', async () => {
    const tool = executable({
      type: 'object',
      properties: { value: { type: 'number' } },
      required: ['value'],
    });
    expect(await tool.execute({ value: 4 }, context)).toBe(8);
    await expect(tool.execute({ value: 'x' }, context)).rejects.toThrow(
      /^Invalid parameters: value: /
    );
    const loose = executable({ type: 'object', properties: {} });
    await expect(loose.execute({}, context)).rejects.toThrow('value required');
    const unsafe = executable({}, 'async function execute() { return eval("1"); }');
    await expect(unsafe.execute({}, context)).rejects.toThrow('Security violation');
  });

  it.each([
    ['string', 'a', 1],
    ['number', 1.5, '1'],
    ['integer', 1, 1.5],
    ['boolean', true, 'true'],
    ['array', [1], {}],
    ['object', { a: 1 }, 'a'],
  ])('checks a %s parameter', (type, good, bad) => {
    const { parameters } = executable({
      type: 'object',
      properties: { v: { type } },
      required: ['v'],
    });
    expect(parameters.safeParse({ v: good, extra: 1 })).toEqual({
      success: true,
      data: { v: good, extra: 1 },
    });
    expect(parameters.safeParse({ v: bad }).success).toBe(false);
    expect(parameters.safeParse({}).success).toBe(false);
  });

  it('lets an optional parameter be left out and an unknown type be anything', () => {
    const { parameters } = executable({
      type: 'object',
      properties: { a: { type: 'string' }, b: {} },
    });
    expect(parameters.safeParse({ b: [1] }).success).toBe(true);
    expect(parameters.safeParse({ a: 1 }).success).toBe(false);
  });

  it.each([
    [
      { type: 'object', properties: { a: { type: 'string' } }, required: ['a', 5] },
      { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] },
    ],
    [
      { type: 'object', properties: { a: {} }, required: [] },
      { type: 'object', properties: { a: {} } },
    ],
    [
      { type: 'array', properties: { a: {} } },
      { type: 'object', properties: {} },
    ],
    [
      { type: 'object', properties: [1] },
      { type: 'object', properties: {} },
    ],
  ])('shows the model a plain JSON schema of %j', (parameters, schema) => {
    expect(executable(parameters).toJSON()).toEqual({
      name: 'double',
      description: 'A tool',
      parameters: schema,
    });
  });
});

describe('parseToolGenerationResponse', () => {
  const parse = (over: Record<string, unknown>) => parseToolGenerationResponse(answer(over));

  it('reads a tool out of the prose', () => {
    expect(
      parseToolGenerationResponse(
        `Here you go:\n${answer({ examples: [{ input: { value: 1 } }, { value: 2 }, { input: 3 }, 'junk'] })}\nDone.`
      )
    ).toMatchObject({
      name: 'double_number',
      implementation: DOUBLE,
      version: 1,
      status: 'pending_validation',
      metadata: { examples: [{ input: { value: 1 } }, { input: { value: 2 } }] },
    });
  });

  it.each([
    ['CSV Parser!', 'csv_parser_'],
    ['2fast', '_2fast'],
    ['x'.repeat(80), 'x'.repeat(64)],
  ])('makes a usable name of %j', (name, expected) => {
    expect(parse({ name })?.name).toBe(expected);
  });

  it.each([
    [undefined, { type: 'object', properties: {} }],
    [[1], { type: 'object', properties: {} }],
    [null, { type: 'object', properties: {} }],
    ['a: string', { type: 'object', properties: {} }],
    [
      { properties: { a: {} }, required: 'a' },
      { type: 'object', properties: { a: {} } },
    ],
    [
      { type: 'x', properties: { a: {} }, required: ['a', 'ghost', 1], title: 't' },
      { type: 'object', properties: { a: {} }, required: ['a'], title: 't' },
    ],
    [
      { properties: [1], required: ['a'] },
      { type: 'object', properties: {} },
    ],
  ])('repairs the parameters %j', (parameters, expected) => {
    expect(parse({ parameters })?.parameters).toEqual(expected);
  });

  it('keeps a description only when it is text', () => {
    expect(parse({ description: ' Doubles ' })?.description).toBe('Doubles');
    expect(parse({ description: { en: 'Doubles' } })).toMatchObject({
      description: '',
      parameters: { required: ['value'] },
    });
  });

  it('unescapes code the model escaped twice, and no other code', () => {
    const escaped = String.raw`async function execute(params) {\n  if (!params.text) throw new Error(\"text\");\n  return 1;\n}`;
    expect(parse({ implementation: escaped })?.implementation).toBe(
      'async function execute(params) {\n  if (!params.text) throw new Error("text");\n  return 1;\n}'
    );
    for (const code of [
      String.raw`async function execute(p) { return p.text.split('\n').length; }`,
      String.raw`async function execute( {\n`,
      String.raw`async function execute( { "a" \n`,
    ]) {
      expect(parse({ implementation: code })?.implementation).toBe(code);
    }
  });

  it('finds a bare function when there is no JSON', () => {
    const code = 'function execute(params) { if (params.a) { return 1; } return 2; }';
    expect(parseToolGenerationResponse(`name: "adder"\n${code}\n // } the end`)).toMatchObject({
      name: 'adder',
      implementation: code,
      description: '',
    });
    expect(parseToolGenerationResponse(code)?.name).toBe('generated_tool');

    const braces = 'async function execute(p) { const end = "}"; return /}/.test(p.a) + end; }';
    expect(parseToolGenerationResponse(`${braces}\n}`)?.implementation).toBe(braces);
  });

  it.each([
    '',
    'no tool today',
    '{"name": "x"}',
    '{"implementation": "x"}',
    'function execute(params) {',
  ])('gives null for %j', (response) => {
    expect(parseToolGenerationResponse(response)).toBeNull();
  });
});

describe('the prompts of the generator', () => {
  it('name only the limits that were set', () => {
    const limits = (constraints?: Parameters<typeof buildToolGenerationPrompt>[2]) =>
      /\nCONSTRAINTS:\n([\s\S]*?)\n\n/
        .exec(buildToolGenerationPrompt(gap, [], constraints))?.[1]
        .split('\n');
    expect(limits()).toBeUndefined();
    expect(limits({ allowedModules: [] })).toBeUndefined();
    expect(limits({ maxLines: 40, allowedModules: ['a', 'b'] })).toEqual([
      '- Maximum 40 lines of code',
      '- Only these modules may be referenced: a, b',
    ]);
    expect(limits({ securityLevel: 'moderate' })).toEqual(['- Security level: moderate']);
    expect(limits({ securityLevel: 'strict' })).toHaveLength(4);
    expect(buildToolGenerationPrompt(gap, [])).not.toContain('EXISTING TOOLS');
  });

  it('list everything there is to improve', () => {
    const prompt = buildToolImprovementPrompt(
      generated(DOUBLE),
      {
        isValid: false,
        securityIssues: ['leaks'],
        logicIssues: ['wrong'],
        edgeCases: ['zero'],
        suggestions: ['round', 'log'],
        testResults: [],
        overallScore: 0,
      },
      2
    );
    expect(prompt).toContain(
      'ISSUES TO FIX:\n1. [SECURITY] leaks\n2. [LOGIC] wrong\n3. [EDGE CASE] zero\n\nSUGGESTIONS:\n1. round\n2. log\n'
    );
  });
});
