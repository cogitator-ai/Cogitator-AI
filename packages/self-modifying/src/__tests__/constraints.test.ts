import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { z } from 'zod';
import type {
  AgentConfig,
  AppliedModification,
  ConstraintRule,
  ModificationConstraints,
  ModificationRequest,
  Tool,
} from '@cogitator-ai/types';
import { ModificationValidator, RollbackManager } from '../constraints';

const change = (
  payload?: Record<string, unknown>,
  over: Partial<ModificationRequest> = {}
): ModificationRequest => ({
  type: 'config_change',
  target: 'agent',
  changes: {},
  reason: 'test',
  payload,
  ...over,
});

const newTool = (payload?: Record<string, unknown>) => change(payload, { type: 'tool_generation' });

const safe = { sandboxExecution: true, linesOfCode: 50, modificationDepth: 1 };

const only = (constraints: Partial<ModificationConstraints>, strictMode = false) =>
  new ModificationValidator({ constraints, strictMode });

const rule = (text: ConstraintRule) => ({
  id: 'r',
  name: 'r',
  rule: text as string,
  severity: 'error' as const,
  description: 'broke the rule',
});

describe('default constraints', () => {
  const validator = new ModificationValidator();

  it.each<[string, Record<string, unknown> | undefined, boolean, boolean]>([
    ['a small sandboxed tool', safe, true, false],
    ['a tool outside the sandbox', { ...safe, sandboxExecution: false }, false, true],
    ['a tool of 100 lines', { ...safe, linesOfCode: 100 }, false, false],
    ['a tool made three levels deep', { ...safe, modificationDepth: 3 }, false, true],
    ['a tool nobody describes', undefined, false, true],
    ['a network tool', { ...safe, category: 'network' }, false, false],
    ['a tool of an unknown category', { ...safe, category: 'magic' }, false, false],
    ['a math tool', { ...safe, category: 'math', complexity: 100 }, true, false],
    ['a very complex tool', { ...safe, category: 'math', complexity: 101 }, false, false],
  ])('%s', async (_what, payload, valid, rollbackRequired) => {
    const result = await validator.validate(newTool(payload));
    expect(result).toMatchObject({ valid, rollbackRequired, warnings: [] });
    expect(result.errors).toEqual(valid ? [] : expect.arrayContaining([expect.any(String)]));
  });

  it.each<[Record<string, unknown>, string[]]>([
    [{ tokensUsed: 100_000, cost: 1, activeTools: 20 }, []],
    [{ tokensUsed: 100_001 }, ['Tokens 100001 exceeds max 100000']],
    [{ cost: 1.01 }, ['Cost 1.01 exceeds max 1']],
    [{ activeTools: 21 }, ['Active tools 21 exceeds max 20']],
  ])('limit the resources of a change: %j', async (payload, errors) => {
    expect(await validator.validate(change(payload))).toMatchObject({
      valid: !errors.length,
      errors,
    });
  });

  it('leave a config change alone', async () => {
    expect(await validator.validate(change({ category: 'network' }))).toMatchObject({
      valid: true,
      errors: [],
      rollbackRequired: false,
    });
  });
});

describe('rules', () => {
  it.each<[string, Record<string, unknown>, boolean]>([
    ['n <= 1.5', { n: 1.5 }, true],
    ['n <= 1.5', { n: 1.6 }, false],
    ['n >= 2', { n: 2 }, true],
    ['n >= 2', { n: 1 }, false],
    ['n < 2', { n: 2 }, false],
    ['n > 2', { n: 2 }, false],
    ['n > -5', { n: -2 }, true],
    ['n < 5', {}, false],
    ['n = 2', { n: 2 }, true],
    ['n = 2', { n: '2' }, false],
    ['n != 2', { n: 2 }, false],
    ['n != 2', { n: 3 }, true],
    ["kind = 'math'", { kind: 'math' }, true],
    ['kind = "math"', { kind: 'net' }, false],
    ['on = true', { on: true }, true],
    ['on = false', { on: true }, false],
    ['on = false', { on: false }, true],
    ['n = 1.25', { n: 1.25 }, true],
    ['v1 = 1', { v1: 1 }, true],
    ['2nd = 1', { '2nd': 1 }, true],
    ['a  AND  b  OR  c', { a: 1, b: 0, c: 0 }, false],
    ['boss = null', { boss: null }, true],
    ['boss = null', {}, false],
    ['a.b.c = 1', { a: { b: { c: 1 } } }, true],
    ['a.b.c = 1', { a: 5 }, false],
    ['a = b', { a: 1, b: 1 }, true],
    ['on', { on: 1 }, true],
    ['on', { on: 0 }, false],
    ['a and b', { a: 1, b: 0 }, false],
    ['a AND b', { a: 1, b: 1 }, true],
    ['a OR b', { a: 0, b: 1 }, true],
    ['a OR b', { a: 0, b: 0 }, false],
    ['a OR b AND c', { a: 1, b: 0, c: 0 }, true],
    ['a AND b OR c', { a: 0, b: 0, c: 1 }, true],
    ['a AND b OR c', { a: 1, b: 0, c: 0 }, false],
  ])('%s with %j is %s', async (text, payload, valid) => {
    const result = await only({ safety: [rule(text)] }).validate(change(payload));
    expect(result.valid).toBe(valid);
    expect(result.errors).toEqual(valid ? [] : ['broke the rule']);
  });

  it('match a pattern against what changes, together with the expression', async () => {
    const check = async (text: ConstraintRule, request: ModificationRequest) =>
      (await only({ safety: [rule(text)] }).validate(request)).valid;
    const harmless = { type: 'pattern', pattern: /^((?!danger).)*$/ };
    expect(await check(harmless, change({}, { changes: { code: 'fine' } }))).toBe(true);
    expect(await check(harmless, change({}, { changes: { code: 'danger' } }))).toBe(false);
    expect(await check({ ...harmless, expression: 'n < 1' }, change({ n: 5 }))).toBe(false);
    expect(await check({ ...harmless, expression: 'n < 1' }, change({ n: 0 }))).toBe(true);
    expect(await check({ type: 'pattern' }, change({}))).toBe(false);

    const validator = only({ safety: [rule({ type: 'pattern', pattern: /fine/g })] });
    const fine = change({}, { changes: { code: 'fine' } });
    expect((await validator.validate(fine)).valid).toBe(true);
    expect((await validator.validate(fine)).valid).toBe(true);
  });
});

describe('ModificationValidator', () => {
  it('adds the constraints it is given to the defaults', async () => {
    const validator = only({
      safety: [rule('n < 1')],
      capability: [
        { id: 'cap', name: 'cap', type: 'tool_category', description: '', forbidden: ['math'] },
      ],
      resource: [{ id: 'res', name: 'res', resource: 'x', description: '', maxToolsActive: 3 }],
      custom: [
        { id: 'c', name: 'c', description: 'said no', predicate: ({ target }) => target !== 'x' },
      ],
    });
    const errors = async (payload: Record<string, unknown>, target = 'agent') =>
      (await validator.validate({ ...newTool({ ...safe, n: 0, ...payload }), target })).errors;
    expect(await errors({})).toEqual([]);
    expect(await errors({ n: 1 })).toEqual(['broke the rule']);
    expect(await errors({ sandboxExecution: false })).toHaveLength(1);
    expect(await errors({ category: 'math' })).toEqual(["Category 'math' is forbidden"]);
    expect(await errors({ category: 'network' })).toEqual(["Category 'network' is forbidden"]);
    expect(await errors({ activeTools: 4 })).toEqual(['Active tools 4 exceeds max 3']);
    expect(await errors({ cost: 2 })).toEqual(['Cost 2 exceeds max 1']);
    expect(await errors({}, 'x')).toEqual(['said no']);

    const { safety, capability, resource, custom } = validator.getConstraints();
    expect(safety.map(({ id }) => id)).toContain('r');
    expect([capability, resource, custom ?? []].map((list) => list.map(({ id }) => id))).toEqual([
      ['allowed_tool_categories', 'cap'],
      ['default_resource_limits', 'res'],
      ['c'],
    ]);
  });

  it.each([
    ['maxCostPerRun', 'cost'],
    ['maxTokensPerRun', 'tokensUsed'],
    ['maxToolsActive', 'activeTools'],
  ])('takes a %s of 0 for a limit', async (limit, used) => {
    const none = { id: 'none', name: 'none', resource: 'runtime', description: '', [limit]: 0 };
    const validator = only({ resource: [none] });
    expect((await validator.validate(change({ [used]: 1 }))).valid).toBe(false);
    expect((await validator.validate(change({ [used]: 0 }))).valid).toBe(true);
  });

  it('replaces and removes a default constraint, the first of its kind too', async () => {
    const validator = new ModificationValidator();
    const allowed = async (payload: Record<string, unknown>) =>
      (await validator.validate(newTool({ ...safe, ...payload }))).valid;
    const [firstSafety] = validator.getConstraints().safety;
    validator.addSafetyConstraint({ ...rule('n < 1'), id: firstSafety.id });
    validator.addCapabilityConstraint({
      id: 'allowed_tool_categories',
      name: 'c',
      type: 'tool_category',
      description: '',
      allowed: ['network'],
    });
    validator.addResourceConstraint({
      id: 'default_resource_limits',
      name: 'r',
      resource: 'x',
      description: '',
      maxCostPerRun: 5,
    });
    expect(await allowed({ n: 0, category: 'network', cost: 4 })).toBe(true);
    expect(await allowed({ n: 1 })).toBe(false);
    expect(await allowed({ n: 0, category: 'math' })).toBe(false);
    for (const id of [firstSafety.id, 'allowed_tool_categories', 'default_resource_limits']) {
      expect(validator.removeConstraint(id)).toBe(true);
    }
    expect(await allowed({ n: 1, category: 'math', cost: 6 })).toBe(true);
  });

  it('turns a warning into a refusal only in strict mode', async () => {
    const safety = [{ ...rule('n < 1'), severity: 'warning' as const }];
    expect(await only({ safety }).validate(change({ n: 5 }))).toMatchObject({
      valid: true,
      errors: [],
      warnings: ['broke the rule'],
      rollbackRequired: false,
    });
    expect((await only({ safety }, true).validate(change({ n: 5 }))).valid).toBe(false);
    expect((await only({ safety }, true).validate(change({ n: 0 }))).valid).toBe(true);
  });

  it('asks a custom check and takes a crash for a no', async () => {
    const custom = (predicate: (request: ModificationRequest) => boolean | Promise<boolean>) =>
      only({ custom: [{ id: 'c', name: 'c', description: 'said no', predicate }] }).validate(
        change({ n: 1 })
      );
    expect((await custom(async (request) => request.target === 'agent')).valid).toBe(true);
    expect(await custom(() => false)).toMatchObject({ valid: false, errors: ['said no'] });
    expect(
      (
        await custom(() => {
          throw new Error('crash');
        })
      ).valid
    ).toBe(false);
  });

  it('adds, replaces and removes a constraint of every kind', async () => {
    const validator = new ModificationValidator();
    const verdict = async (request: ModificationRequest) =>
      (await validator.validate(request)).errors;
    const custom = { id: 'c', name: 'c', description: 'said no', predicate: () => false };
    const capability = {
      id: 'cap',
      name: 'cap',
      type: 'tool_category',
      description: '',
      forbidden: ['math'],
    };
    const resource = { id: 'res', name: 'res', resource: 'x', description: '', maxCostPerRun: 0.1 };

    validator.addSafetyConstraint(rule('n < 1'));
    validator.addCapabilityConstraint(capability);
    validator.addResourceConstraint(resource);
    validator.addCustomConstraint(custom);
    expect(await verdict(newTool({ ...safe, n: 1, category: 'math', cost: 0.2 }))).toEqual([
      'broke the rule',
      "Category 'math' is forbidden",
      'Cost 0.2 exceeds max 0.1',
      'said no',
    ]);

    validator.addSafetyConstraint(rule('n < 2'));
    validator.addCapabilityConstraint({ ...capability, forbidden: [] });
    validator.addResourceConstraint({ ...resource, maxCostPerRun: 0.3 });
    validator.addCustomConstraint({ ...custom, predicate: () => true });
    expect(await verdict(newTool({ ...safe, n: 1, category: 'math', cost: 0.2 }))).toEqual([]);
    expect(await verdict(newTool({ ...safe, n: 2 }))).toEqual(['broke the rule']);

    for (const id of ['r', 'cap', 'res', 'c']) {
      expect(validator.removeConstraint(id)).toBe(true);
      expect(validator.removeConstraint(id)).toBe(false);
    }
    expect(await verdict(newTool({ ...safe, n: 2 }))).toEqual([]);
  });

  it('lets a constraint with a known id replace the default, for this validator only', async () => {
    const outside = newTool({ ...safe, sandboxExecution: false });
    const relaxed = only({ safety: [{ ...rule('linesOfCode < 100'), id: 'no_arbitrary_code' }] });
    expect((await relaxed.validate(outside)).valid).toBe(true);
    relaxed.getConstraints().safety.length = 0;
    relaxed.removeConstraint('no_self_modification_loop');
    expect((await relaxed.validate(newTool({ ...safe, linesOfCode: 100 }))).valid).toBe(false);
    expect((await new ModificationValidator().validate(outside)).valid).toBe(false);
    expect(
      (await new ModificationValidator().validate(newTool({ ...safe, modificationDepth: 3 }))).valid
    ).toBe(false);
  });
});

describe('RollbackManager', () => {
  let manager: RollbackManager;

  const config = (over: Partial<AgentConfig> = {}): AgentConfig => ({
    name: 'agent',
    instructions: 'Test agent',
    ...over,
  });

  const tool = (name: string): Tool => ({
    name,
    description: name,
    parameters: z.object({}),
    execute: async () => name,
    toJSON: () => ({ name, description: name, parameters: { type: 'object', properties: {} } }),
  });

  const save = async (
    over: Partial<AgentConfig> = {},
    tools: Tool[] = [],
    agentId = 'a',
    mods: AppliedModification[] = []
  ) => {
    vi.advanceTimersByTime(1000);
    return manager.createCheckpoint(agentId, config(over), tools, mods);
  };

  beforeEach(() => {
    vi.useFakeTimers();
    manager = new RollbackManager({ maxCheckpoints: 3 });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('gives back the config and the tools as they were', async () => {
    const full = {
      model: 'm',
      id: 'i',
      description: 'd',
      provider: 'p',
      temperature: 0,
      topP: 0.5,
      maxTokens: 10,
      maxIterations: 3,
      timeout: 5,
      stopSequences: ['END'],
      responseFormat: { type: 'json' as const },
    };
    const live = config(full);
    const tools = [tool('one')];
    vi.advanceTimersByTime(1000);
    const { id } = await manager.createCheckpoint('a', live, tools, []);
    live.temperature = 1;
    tools[0].name = 'renamed';
    tools.push(tool('two'));

    const restored = await manager.rollbackTo(id);
    expect(restored?.agentConfig).toEqual(config(full));
    expect(restored?.tools.map(({ name }) => name)).toEqual(['one']);
    expect(await restored?.tools[0].execute({}, {} as never)).toBe('one');
    restored!.tools[0].name = 'changed';
    expect((await manager.rollbackTo(id))?.tools[0].name).toBe('one');

    const bare = await save();
    expect((await manager.rollbackTo(bare.id))?.agentConfig).toEqual(config());
    expect(await manager.rollbackTo('missing')).toBeNull();
  });

  it('gives back a tool that is an instance of a class with its methods', async () => {
    class Echo {
      #word = 'echo';
      name = 'echo';
      description = 'echo';
      parameters = z.object({});
      async execute() {
        return this.#word;
      }
      toJSON() {
        return { name: 'echo', description: 'echo', parameters: { type: 'object' as const } };
      }
    }
    const { id } = await save({}, [new Echo() as unknown as Tool]);
    expect(await (await manager.rollbackTo(id))?.tools[0].execute({}, {} as never)).toBe('echo');
  });

  it('knows the newest of the checkpoints made in one millisecond', async () => {
    const made = [];
    for (const temperature of [0.1, 0.2, 0.3, 0.4]) {
      made.push(await manager.createCheckpoint('a', config({ temperature }), [], []));
    }
    expect((await manager.listCheckpoints('a')).map(({ id }) => id)).toEqual(
      [made[3], made[2], made[1]].map(({ id }) => id)
    );
    expect((await manager.rollbackToLatest('a'))?.agentConfig.temperature).toBe(0.4);
  });

  it('goes back to the newest checkpoint of the agent', async () => {
    await save({ temperature: 0.1 });
    const latest = await save({ temperature: 0.2 });
    await save({ temperature: 0.9 }, [], 'b');
    expect((await manager.getLatestCheckpoint('a'))?.id).toBe(latest.id);
    expect((await manager.rollbackToLatest('a'))?.agentConfig.temperature).toBe(0.2);
    expect(await manager.rollbackToLatest('nobody')).toBeNull();
  });

  it('keeps the newest checkpoints of each agent up to the limit', async () => {
    const other = await save({}, [], 'b');
    const saved = [];
    for (let i = 0; i < 5; i++) saved.push((await save()).id);
    const listed = async () => (await manager.listCheckpoints('a')).map(({ id }) => id);
    expect(await listed()).toEqual([saved[4], saved[3], saved[2]]);
    expect(await manager.getCheckpoint(saved[0])).toBeNull();
    expect(await manager.pruneCheckpoints('a', 2)).toBe(1);
    expect(await manager.pruneCheckpoints('a')).toBe(0);
    expect(await manager.deleteCheckpoint(saved[4])).toBe(true);
    expect(await manager.deleteCheckpoint(saved[4])).toBe(false);
    expect(await listed()).toEqual([saved[3]]);
    expect(await manager.getCheckpoint(other.id)).not.toBeNull();
  });

  it('shows what changed between two checkpoints', async () => {
    const mod = (id: string) => ({ id }) as AppliedModification;
    const before = await save({ model: 'm', temperature: 0.7 }, [tool('kept'), tool('gone')], 'a', [
      mod('1'),
    ]);
    const after = await save({ model: 'n', maxTokens: 5 }, [tool('kept'), tool('new')], 'a', [
      mod('1'),
      mod('2'),
    ]);
    expect(manager.compareCheckpoints(before, after)).toEqual({
      configChanges: [
        { key: 'model', before: 'm', after: 'n' },
        { key: 'temperature', before: 0.7, after: undefined },
        { key: 'maxTokens', before: undefined, after: 5 },
      ],
      toolsAdded: ['new'],
      toolsRemoved: ['gone'],
      modificationsApplied: [mod('2')],
    });
  });
});
