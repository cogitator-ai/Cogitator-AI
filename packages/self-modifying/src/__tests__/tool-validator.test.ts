import { describe, it, expect } from 'vitest';
import type { GeneratedTool } from '@cogitator-ai/types';
import { ToolValidator, type SandboxTestCase } from '../tool-generation';
import { backend, generated, promptOf, toolConfig } from './fixtures';

const alone = new ToolValidator({ config: toolConfig });

const LENGTH = `async function execute(params) {
  if (typeof params.text !== 'string') throw new Error('text must be a string');
  return params.text.length;
}`;

const TEXT_SCHEMA = {
  type: 'object',
  properties: { text: { type: 'string' } },
  required: ['text'],
};

const lengthTool = (over: Partial<GeneratedTool> = {}) =>
  generated(LENGTH, { parameters: TEXT_SCHEMA, ...over });

describe('static checks', () => {
  it.each([
    ['no_eval', 'return eval ("1")'],
    ['no_eval', 'return new Function("return 1")()'],
    ['no_dynamic_import', 'return import("node:fs")'],
    ['no_dynamic_import', 'return import/**/("node:fs")'],
    ['no_dynamic_import', 'return require("x")'],
    ['no_global_access', 'return process.env'],
    ['no_global_access', 'return global.x'],
    ['no_global_access', 'return globalThis.x'],
    ['no_prototype_pollution', 'params.__proto__ = {}'],
    ['no_prototype_pollution', 'params.x.prototype = {}'],
    ['no_prototype_pollution', 'Object.setPrototypeOf(params, null)'],
    ['no_shell_commands', 'return "child_process"'],
    ['no_shell_commands', 'return exec("ls")'],
    ['no_shell_commands', 'return params.x.spawnSync("ls")'],
    ['no_shell_commands', 'return spawn("ls")'],
    ['no_shell_commands', 'return params.x.execFileSync("ls")'],
    ['no_file_system', 'return fs.x'],
    ['no_file_system', 'return params.x.readFileSync("a")'],
    ['no_file_system', 'return params.x.writeFile("a")'],
  ])('%s refuses: %s', async (rule, body) => {
    const llm = backend(() => '{"isValid": true, "recommendation": "approve"}');
    const validator = new ToolValidator({
      llm,
      model: 'm',
      config: { ...toolConfig, requireLLMValidation: true },
    });
    const spread = body.replace(/\s*\(/g, '\n  (').replace('new ', 'new\n  ');
    for (const code of [body, spread, body.replace(' = ', '  =  '), body.replace(' = ', '=')]) {
      const result = await validator.validate(
        generated(`async function execute(params) { ${code} }`)
      );
      expect(result).toMatchObject({ isValid: false, overallScore: 0, testResults: [] });
      expect(result.securityIssues.join('\n')).toContain(rule);
    }
    expect(llm.chat).not.toHaveBeenCalled();
  });

  it('refuses a tool without an execute function', async () => {
    const result = await alone.validate(generated('function helper(x) { return x; }'));
    expect(result.isValid).toBe(false);
    expect(result.securityIssues.join()).toContain('Missing execute function');
  });

  it.each([
    'function execute(params) { return /(a)/.exec("a")[1]; }',
    'const execute = async (params) => "a";',
    'const execute = async function (params) { return "a"; };',
    'let execute = (params) => "a";',
    'let execute; execute = async (params) => "a";',
    'async  function  execute  (params) { return "a"; }',
    'const execute=(params)=>"a";',
    'const  execute  =  async  (params) => "a";',
    'const execute=function(params) { return "a"; };',
    'const  execute  =  async  function(params) { return "a"; };',
    'let  execute  =  async  (params) => "a";',
    'let execute=async(params)=>"a";',
    'var execute=(params)=>"a";',
    'var execute  =  async  (params) => "a";',
  ])('accepts: %s', async (code) => {
    const result = await alone.validate(generated(code), [{ input: {}, expectedOutput: 'a' }]);
    expect(result).toMatchObject({ isValid: true, securityIssues: [] });
  });

  it.each([
    ['no_infinite_loops', 'async function execute() { while (true) {} }'],
    ['no_infinite_loops', 'async function execute() { for (;;) {} }'],
    ['no_infinite_loops', 'async function execute() { while(true){} }'],
    ['no_infinite_loops', 'async function execute() { while  (  true  ) {} }'],
    ['no_infinite_loops', 'async function execute() { for(;;){} }'],
    ['no_infinite_loops', 'async function execute() { for  (  ;  ;  ) {} }'],
    ['reasonable_length', `async function execute() {${'\n'.repeat(150)}}`],
    ['has_error_handling', 'async function execute() { return 1; }'],
  ])('only advises on %s', async (rule, code) => {
    const result = await alone.validate(generated(code), []);
    expect(result.isValid).toBe(true);
    expect(result.suggestions.join('\n')).toContain(rule);
  });

  it('has nothing to advise on a tool that does it right', async () => {
    const code = `async function execute() { try { while (true) { for (;;) break; break; } } catch (e) { throw e; }${'\n'.repeat(149)}}`;
    expect((await alone.validate(generated(code), [])).suggestions).toEqual([]);
  });

  it.each([
    'async function execute() { try{ return 1; }catch(e) { throw e; } }',
    'async function execute(p) { return Promise.resolve(p).catch  (() => 0); }',
    'async function execute(p) { return Promise.resolve(p).catch(() => 0); }',
  ])('sees that errors are handled in: %s', async (code) => {
    expect((await alone.validate(generated(code), [])).suggestions).toEqual([]);
  });

  it('applies an added rule by its severity', async () => {
    const validator = new ToolValidator({ config: toolConfig });
    const rule = {
      id: 'no_math',
      name: 'No math',
      check: (code: string) => (code.includes('Math') ? 'Uses Math' : null),
    };
    validator.addRule({ ...rule, severity: 'error' });
    const math = generated('async function execute() { return Math.PI; }');
    expect((await validator.validate(math, [])).securityIssues.join()).toContain('Uses Math');
    expect((await validator.validate(lengthTool(), [])).isValid).toBe(true);
  });
});

describe('trial runs', () => {
  it('makes inputs up from the schema: typical, only required, edge values and one missing', async () => {
    const properties = {
      text: { type: 'string' },
      count: { type: 'integer' },
      ratio: { type: ['null', 'number'] },
      flag: { type: 'boolean' },
      list: { type: 'array' },
      options: { type: 'object' },
      any: {},
      unit: { type: 'string', default: 'km' },
      city: { type: 'string', examples: ['Rome'] },
      mode: { enum: ['fast', 'slow'] },
    };
    const result = await alone.validate(
      generated(
        'async function execute(p) { if (p.text === undefined) throw new Error("text"); return 1; }',
        { parameters: { type: 'object', properties, required: ['text', 'count'] } }
      )
    );
    const optional = {
      ratio: 42,
      flag: true,
      list: [],
      options: {},
      any: null,
      unit: 'km',
      city: 'Rome',
      mode: 'fast',
    };
    expect(result.isValid).toBe(true);
    expect(result.testResults.map(({ input }) => input)).toEqual([
      { text: 'test', count: 42, ...optional },
      { text: 'test', count: 42 },
      {
        text: '',
        count: -1,
        ratio: 0,
        flag: false,
        list: [null, 0, ''],
        options: { unexpected: true },
        any: undefined,
        unit: '',
        city: '',
        mode: undefined,
      },
      optional,
    ]);
  });

  it('runs a tool without parameters once, and it must work', async () => {
    const broken = generated('async function execute() { throw new Error("broken"); }', {
      parameters: {},
    });
    const result = await alone.validate(broken);
    expect(result.logicIssues).toEqual(['Test failed for input {}: broken']);
    expect(result.overallScore).toBeCloseTo(0.8 * 0.6);
  });

  it('accepts a descriptive refusal, but not silence about a missing parameter', async () => {
    expect((await alone.validate(lengthTool())).isValid).toBe(true);
    const careless = lengthTool({ implementation: 'async function execute() { return 0; }' });
    expect((await alone.validate(careless)).logicIssues).toEqual([
      'Test failed for input {}: unexpected output',
    ]);
  });

  it('runs the examples that fit the schema, and those must succeed', async () => {
    const examples = [
      { input: { text: 'a long text' } },
      { input: { text: 42 } },
      { input: { number: '1' } },
      { input: { text: 'a', extra: 1 } },
      { input: 'x' },
      'junk',
    ];
    const picky = lengthTool({
      implementation:
        "async function execute(p) { if (typeof p.text !== 'string' || p.text.length > 5) throw new Error('unsupported'); return 1; }",
      metadata: { examples },
    });
    const result = await alone.validate(picky);
    expect(result.logicIssues).toEqual([
      'Test failed for input {"text":"a long text"}: unsupported',
    ]);
    expect(result.testResults).toHaveLength(4);
  });

  it('skips an example without a required parameter, and takes any without a schema', async () => {
    const failing = 'async function execute() { throw new Error("x"); }';
    const tried = async (parameters: Record<string, unknown>, ...inputs: unknown[]) =>
      (
        await alone.validate(
          generated(failing, {
            parameters,
            metadata: { examples: inputs.map((input) => ({ input })) },
          })
        )
      ).logicIssues;
    const both = { type: 'object', properties: { a: {}, b: {} }, required: ['a', 5] };
    expect(await tried(both, { b: 1 }, { a: 2 })).toEqual(['Test failed for input {"a":2}: x']);
    expect(await tried({ type: 'object', properties: {} }, { z: 1 })).toContain(
      'Test failed for input {"z":1}: x'
    );
  });

  it.each([
    ['string', 'a', 1],
    ['number', 1.5, '1'],
    ['integer', 2, 1.5],
    ['boolean', false, 0],
    ['array', [1], { 0: 1 }],
    ['object', { a: 1 }, [1]],
    ['null', null, 0],
    [['string', 'null'], null, 5],
  ])('checks an example against the type %j', async (type, fits, wrong) => {
    const tool = generated('async function execute() { throw new Error("x"); }', {
      parameters: { type: 'object', properties: { v: { type } } },
      metadata: { examples: [{ input: { v: fits } }, { input: { v: wrong } }] },
    });
    expect((await alone.validate(tool)).logicIssues).toEqual([
      `Test failed for input ${JSON.stringify({ v: fits })}: x`,
    ]);
  });
});

describe('the review of a model', () => {
  const review = async (
    answer: Record<string, unknown>,
    testCases: SandboxTestCase[] = [],
    maxTokens?: number
  ) => {
    const llm = backend(() => `My verdict: ${JSON.stringify(answer)}`);
    const validator = new ToolValidator({
      llm,
      model: 'reviewer',
      maxTokens,
      config: { ...toolConfig, requireLLMValidation: true },
    });
    return {
      ...(await validator.validate(lengthTool(), testCases)),
      request: llm.chat.mock.calls[0]?.[0],
    };
  };

  it('approves: its notes become suggestions and lower the score a little', async () => {
    const result = await review({
      isValid: true,
      recommendation: 'approve',
      securityIssues: ['No upper bound'],
      logicIssues: ['Could accept numbers'],
      edgeCases: ['Empty text'],
      suggestions: ['Document it'],
    });
    expect(result).toMatchObject({
      isValid: true,
      securityIssues: [],
      logicIssues: [],
      edgeCases: ['Empty text'],
    });
    expect(result.suggestions).toEqual(
      expect.arrayContaining([
        'Document it',
        'Review note (security): No upper bound',
        'Review note (logic): Could accept numbers',
      ])
    );
    expect(result.overallScore).toBeCloseTo(0.85);
    const many = Array.from({ length: 30 }, (_, i) => `case ${i}`);
    expect((await review({ isValid: true, edgeCases: many })).overallScore).toBeCloseTo(0.7);
  });

  it.each([
    [
      'rejects',
      { isValid: false, recommendation: 'reject', securityIssues: ['Leaks'] },
      ['Leaks'],
      [],
      0,
    ],
    [
      'wants a revision',
      { isValid: true, recommendation: 'revise', logicIssues: ['Wrong unit'] },
      [],
      ['Wrong unit'],
      0.8,
    ],
    [
      'rejects without a reason',
      { isValid: false },
      [],
      [
        'The review recommends to reject the tool without naming an issue: check it against its description',
      ],
      0.8,
    ],
  ])(
    '%s: the tool is invalid and gets something to fix',
    async (_what, answer, security, logic, score) => {
      expect(await review(answer)).toMatchObject({
        isValid: false,
        securityIssues: security,
        logicIssues: logic,
        overallScore: score,
      });
    }
  );

  it.each([
    ['Reject', { isValid: true, recommendation: ' Reject' }, false],
    ['the word false', { isValid: 'false' }, false],
    ['the word true', { isValid: 'True', recommendation: 'Approve' }, true],
  ])('is understood when it says %s', async (_what, answer, isValid) => {
    expect((await review(answer)).isValid).toBe(isValid);
  });

  it.each([
    ['cannot be read', () => 'I would reject this tool.', /no verdict that can be read/],
    [
      'fails',
      () => {
        throw new Error('503');
      },
      /review failed: 503/,
    ],
  ])('approves nothing when it %s', async (_what, reply, reason) => {
    const validator = new ToolValidator({
      llm: backend(reply),
      model: 'reviewer',
      config: { ...toolConfig, requireLLMValidation: true },
    });
    const result = await validator.validate(lengthTool());
    expect(result.isValid).toBe(false);
    expect(result.logicIssues).toEqual([expect.stringMatching(reason)]);
  });

  it('does not outweigh a failed trial run', async () => {
    const result = await review({ isValid: true, recommendation: 'approve' }, [
      { input: { text: 'abc' }, expectedOutput: 4 },
    ]);
    expect(result.isValid).toBe(false);
    expect(result.logicIssues).toEqual(['Test failed for input {"text":"abc"}: unexpected output']);
  });

  it('is asked with the code, the cases and the limits', async () => {
    const { request } = await review(
      { isValid: true },
      [
        { input: { text: 'abc' }, expectedOutput: 3 },
        { input: { n: 1 }, shouldThrow: true },
        { input: { n: 2 }, allowThrow: true },
        { input: { text: '' } },
        { input: { text: '-' }, expectedOutput: 0 },
      ],
      900
    );
    expect(request).toMatchObject({ model: 'reviewer', maxTokens: 900 });
    const prompt = promptOf(request);
    expect(prompt).toContain(LENGTH);
    expect(prompt).toContain('1. Input: {"text":"abc"} - Expected: Should return 3');
    expect(prompt).toContain('2. Input: {"n":1} - Expected: Should throw an error');
    expect(prompt).toContain(
      '3. Input: {"n":2} - Expected: Should either return a result or throw'
    );
    expect(prompt).toContain('4. Input: {"text":""} - Expected: Should execute successfully');
    expect(prompt).toContain('5. Input: {"text":"-"} - Expected: Should return 0');
  });

  it('is not asked for when the configuration does not require it', async () => {
    const llm = backend(() => '{"isValid": false}');
    const validator = new ToolValidator({ llm, model: 'm', config: toolConfig });
    expect((await validator.validate(lengthTool(), [])).isValid).toBe(true);
    expect(llm.chat).not.toHaveBeenCalled();
    expect(() => new ToolValidator({ llm, config: toolConfig })).toThrow(
      'ToolValidator needs a model'
    );
  });
});
