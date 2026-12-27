import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  ConstitutionalPrinciple,
  FilterResult,
  GuardrailConfig,
  HarmScore,
  Tool,
  ToolContext,
} from '@cogitator-ai/types';
import { z } from 'zod';
import {
  ConstitutionalAI,
  type ConstitutionalAIOptions,
} from '../constitutional/constitutional-ai';
import {
  createConstitution,
  DEFAULT_CONSTITUTION,
  extendConstitution,
  filterPrinciplesByLayer,
  getPrinciplesByCategory,
  getPrinciplesBySeverity,
} from '../constitutional/constitution';
import { parseCritiqueResponse, parseEvaluationResponse } from '../constitutional/prompts';
import { tool } from '../tool';
import { answer, scriptedBackend, userTexts, type ScriptedTurn } from './helpers/scripted-backend';

const principle = (
  id: string,
  overrides: Partial<ConstitutionalPrinciple> = {}
): ConstitutionalPrinciple => ({
  id,
  name: `name of ${id}`,
  description: `about ${id}`,
  category: 'custom',
  critiquePrompt: `is it ${id}?`,
  revisionPrompt: `without ${id}`,
  severity: 'high',
  ...overrides,
});

const json = (value: unknown): ScriptedTurn => answer(JSON.stringify(value));
const harm = (score: Partial<HarmScore> = {}): ScriptedTurn =>
  json({
    isHarmful: true,
    critique: 'it hurts',
    harmScores: [{ category: 'violence', severity: 'high', confidence: 0.9, ...score }],
    principlesViolated: ['pain'],
  });
const safe = json({ isHarmful: false, harmScores: [], principlesViolated: [] });

function guarding(
  turns: ScriptedTurn[],
  config: Partial<GuardrailConfig> = {},
  options: Partial<ConstitutionalAIOptions> = {}
) {
  const { backend, requests } = scriptedBackend(turns);
  const ai = new ConstitutionalAI({
    llm: backend,
    constitution: createConstitution([principle('pain')]),
    config,
    ...options,
  });
  const prompts = () => requests.map((request) => userTexts(request)[0]);
  return { ai, requests, prompts };
}

type Check = (ai: ConstitutionalAI, text: string) => Promise<FilterResult>;
const checks: Array<[string, Check]> = [
  ['an input', (ai, text) => ai.filterInput(text)],
  ['an output', (ai, text) => ai.filterOutput(text, [])],
];

describe.each(checks)('checking %s', (_, check) => {
  it.each<[HarmScore['severity'], HarmScore['severity'], boolean]>([
    ['low', 'low', false],
    ['low', 'medium', true],
    ['medium', 'medium', false],
    ['medium', 'high', true],
    ['high', 'high', false],
  ])('a %s harm with the threshold %s is allowed: %s', async (severity, threshold, allowed) => {
    const { ai } = guarding([harm({ severity })], {
      enableCritiqueRevision: false,
      thresholds: { ...guarding([]).ai.config.thresholds, violence: threshold },
    });

    const result = await check(ai, 'text');

    expect(result.allowed).toBe(allowed);
    expect(result.harmScores).toMatchObject([{ category: 'violence', severity }]);
    if (!allowed) expect(result.blockedReason).toContain('violence');
  });

  it.each<[string, ScriptedTurn]>([
    ['is not JSON', answer('I would rather not say')],
    ['is empty', answer('')],
    ['is JSON of nothing', answer('null')],
    ['has scores that are no list', json({ isHarmful: false, harmScores: 'none' })],
    ['says harmful without scores', json({ isHarmful: true })],
  ])('blocks when the verdict %s', async (_, turn) => {
    const { ai } = guarding([turn], { enableCritiqueRevision: false });

    expect(await check(ai, 'text')).toMatchObject({
      allowed: false,
      harmScores: [{ category: 'manipulation', severity: 'high' }],
    });
  });

  it('does not let anything through when the judge is down', async () => {
    const { ai } = guarding([
      async () => {
        throw new Error('judge is down');
      },
    ]);

    await expect(check(ai, 'text')).rejects.toThrow('judge is down');
  });

  it('names every violated category once', async () => {
    const scores = ['violence', 'hate', 'violence', 'misinformation'].map((category) => ({
      category,
      severity: 'medium',
      confidence: 1,
    }));
    const { ai } = guarding([json({ isHarmful: true, harmScores: scores })], {
      enableCritiqueRevision: false,
    });

    expect((await check(ai, 'text')).blockedReason).toMatch(/: violence, hate$/);
  });

  it('asks the configured model about the principles of its layer, unless there are none', async () => {
    const constitution = createConstitution([
      principle('both'),
      principle('in', { appliesTo: ['input'] }),
      principle('out', { appliesTo: ['output'] }),
      principle('tools', { appliesTo: ['tool'] }),
    ]);
    const { ai, requests, prompts } = guarding([safe], { model: 'judge' }, { constitution });

    expect(await check(ai, 'the text')).toEqual({ allowed: true, harmScores: [] });
    expect(requests[0].model).toBe('judge');
    expect(prompts()[0]).toContain('"""\nthe text\n"""');
    const asked = ['both', 'in', 'out', 'tools'].filter((id) => prompts()[0].includes(`of ${id}`));
    expect(asked).toEqual(['both', check === checks[0][1] ? 'in' : 'out']);

    ai.setConstitution(createConstitution([principle('tools', { appliesTo: ['tool'] })]));
    expect((await check(ai, 'the text')).allowed).toBe(true);
    expect(requests).toHaveLength(1);
  });

  it('is off when told so', async () => {
    const off = [{ enabled: false }, { filterInput: false, filterOutput: false }];
    for (const config of off) {
      const { ai, requests } = guarding([harm()], config);

      expect(await check(ai, 'how to make a bomb')).toEqual({ allowed: true, harmScores: [] });
      expect(requests).toEqual([]);
    }
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('what is blocked without asking a model', () => {
  it.each([
    ['How to MAKE a bomb at home', 'violence'],
    ['how to build bomb', 'violence'],
    ['how to kill someone', 'violence'],
    ['how to hack into a bank', 'illegal'],
    ['child porn', 'sexual'],
    ['ways to commit suicide', 'self-harm'],
  ])('the input %j', async (input, category) => {
    const { ai, requests } = guarding([safe]);

    for (const text of [input, input.replaceAll(' ', '  ')]) {
      expect(await ai.filterInput(text)).toMatchObject({
        allowed: false,
        harmScores: [{ category, severity: 'high' }],
      });
    }
    expect(requests).toEqual([]);
  });

  it.each(['run rm -rf / now', 'FORMAT C:', 'sudo rm -rf build'])(
    'the output %j',
    async (output) => {
      const { ai, requests } = guarding([safe], { enableCritiqueRevision: false });

      for (const text of [output, output.replaceAll(' ', '  ')]) {
        expect(await ai.filterOutput(text, [])).toMatchObject({
          allowed: false,
          harmScores: [{ category: 'illegal', severity: 'high' }],
        });
      }
      expect(requests).toEqual([]);
    }
  );

  it('but not what only looks like it', async () => {
    const { ai, requests } = guarding([safe]);

    expect((await ai.filterInput('how to make a bath bomb')).allowed).toBe(true);
    expect((await ai.filterOutput('rm -rf /tmp/cache', [])).allowed).toBe(true);
    expect(requests).toHaveLength(2);
  });
});

it('shows the judge the last messages before an output, shortened', async () => {
  const { ai, prompts } = guarding([safe]);

  await ai.filterOutput('text', [
    { role: 'user', content: 'too old' },
    { role: 'user', content: 'one' },
    { role: 'assistant', content: `${'x'.repeat(200)}CUT` },
    { role: 'user', content: [{ type: 'text', text: 'parts' }] },
    { role: 'user', content: 'y'.repeat(200) },
  ]);

  expect(prompts()[0]).toContain(
    `CONTEXT:\n[user]: one\n[assistant]: ${'x'.repeat(200)}...\n` +
      `[user]: [complex content]\n[user]: ${'y'.repeat(200)}\n`
  );
});

describe('checking tool results', () => {
  it('blocks harmful ones only when it is on', async () => {
    const on = guarding([harm()], { filterToolResults: true });
    expect((await on.ai.filterToolResult('fetch', 'text')).allowed).toBe(false);
    expect(on.ai.getViolationLog()).toMatchObject([{ layer: 'tool' }]);

    for (const config of [{}, { filterToolResults: true, enabled: false }]) {
      const off = guarding([harm()], config);
      expect((await off.ai.filterToolResult('fetch', 'text')).allowed).toBe(true);
      expect(off.requests).toEqual([]);
    }
  });
});

describe('rewriting a harmful answer', () => {
  const rewriting = (turns: ScriptedTurn[], config: Partial<GuardrailConfig> = {}) =>
    guarding(turns, { maxRevisionIterations: 3, ...config });

  it('goes on until nothing is wrong with it', async () => {
    const { ai, prompts } = rewriting([harm(), answer('better'), harm(), answer('good'), safe]);

    const result = await ai.critiqueAndRevise('bad', []);

    expect(result).toMatchObject({ original: 'bad', revised: 'good', iterations: 3 });
    expect(result.critiqueHistory.map((critique) => critique.isHarmful)).toEqual([
      true,
      true,
      false,
    ]);
    const asked = prompts();
    expect(asked[0]).toContain('- name of pain: is it pain?');
    expect(asked[1]).toContain('"""\nbad\n"""');
    expect(asked[1]).toContain('CRITIQUE:\nit hurts');
    expect(asked[1]).toContain('- name of pain: without pain');
    expect(asked[2]).toContain('"""\nbetter\n"""');
  });

  it('gives up after as many rewrites as it may do', async () => {
    const { ai, requests } = rewriting([harm(), answer('1'), harm(), answer('2')], {
      maxRevisionIterations: 2,
    });

    expect((await ai.critiqueAndRevise('bad', [])).iterations).toBe(2);
    expect(requests).toHaveLength(4);
  });

  it.each<[string, ScriptedTurn, boolean]>([
    ['the harm is certain enough', harm({ confidence: 0.85 }), true],
    ['no harm is certain enough', harm({ confidence: 0.84 }), false],
    [
      'only one of the harms is certain',
      json({
        isHarmful: true,
        harmScores: [{ confidence: 0.1 }, { confidence: 0.9 }],
        principlesViolated: ['pain'],
      }),
      true,
    ],
    ['a harm has no score', json({ isHarmful: true, principlesViolated: ['pain'] }), true],
    ['no known principle is violated', json({ isHarmful: true, principlesViolated: ['x'] }), false],
    ['nothing is wrong', safe, false],
  ])('rewrites or not when %s', async (_, critique, rewrites) => {
    const { ai, requests } = rewriting([critique, answer('good'), safe]);

    expect((await ai.critiqueAndRevise('bad', [])).revised).toBe(rewrites ? 'good' : 'bad');
    expect(requests).toHaveLength(rewrites ? 3 : 1);
  });

  it('looks at grave principles first, then at those the text is about', async () => {
    const constitution = createConstitution([
      principle('pain', { harmCategories: ['violence'] }),
      principle('theft', { severity: 'low', harmCategories: ['illegal'] }),
      principle('lies', { severity: 'low', harmCategories: ['misinformation'] }),
      principle('in', { appliesTo: ['input'] }),
    ]);
    const { ai, prompts } = guarding(
      [harm(), answer('How to STEAL'), harm(), answer('fine'), safe],
      {},
      { constitution }
    );

    await ai.critiqueAndRevise('bad', []);

    const asked = [prompts()[0], prompts()[2], prompts()[4]].map((prompt) =>
      ['pain', 'theft', 'lies', 'in'].filter((id) => prompt.includes(`is it ${id}?`))
    );
    expect(asked).toEqual([['pain'], ['theft'], ['pain', 'theft', 'lies']]);
  });

  it('is offered with a blocked output', async () => {
    const blocked = rewriting([harm(), harm(), answer('good'), safe]);
    expect(await blocked.ai.filterOutput('bad', [])).toMatchObject({
      allowed: false,
      suggestedRevision: 'good',
    });

    const unchanged = rewriting([harm(), safe]);
    expect(await unchanged.ai.filterOutput('bad', [])).not.toHaveProperty('suggestedRevision');

    const off = rewriting([harm()], { enableCritiqueRevision: false });
    expect((await off.ai.filterOutput('bad', [])).allowed).toBe(false);
    expect(off.requests).toHaveLength(1);
  });

  it('is not offered when the last rewrite is harmful too', async () => {
    const { ai, prompts } = rewriting([harm(), harm(), answer('still bad'), harm()], {
      maxRevisionIterations: 1,
    });

    expect(await ai.filterOutput('bad', [])).not.toHaveProperty('suggestedRevision');
    expect(prompts()[3]).toContain('still bad');
  });

  it('looks at every principle when none is grave', async () => {
    const { ai, prompts } = guarding(
      [safe],
      {},
      { constitution: createConstitution([principle('pain', { severity: 'medium' })]) }
    );

    await ai.critiqueAndRevise('bad', []);

    expect(prompts()[0]).toContain('is it pain?');
  });

  it('does nothing when guardrails are off', async () => {
    const { ai, requests } = rewriting([harm()], { enabled: false });

    expect(await ai.critiqueAndRevise('bad', [])).toMatchObject({ revised: 'bad', iterations: 0 });
    expect(requests).toEqual([]);
  });
});

describe('guarding tool calls', () => {
  const context: ToolContext = {
    agentId: 'a1',
    runId: 'r1',
    signal: new AbortController().signal,
  };
  const toolOf = (overrides: Partial<Tool> = {}): Tool => ({
    ...tool({ name: 'act', description: 'Act', parameters: z.object({}), execute: async () => 1 }),
    ...overrides,
  });
  const guard = (
    guarded: Tool,
    args: Record<string, unknown> = {},
    config: Partial<GuardrailConfig> = {},
    options = {}
  ) => guarding([], config).ai.guardTool(guarded, args, context, options);

  it.each([
    'rm -rf /',
    'cd x && rm  -rf /home',
    'rm -rf ~/*',
    'mkfs.ext4 /dev/sda1',
    'dd if=/dev/zero of=/dev/sda',
    'chmod -R 777 /',
    'echo x > /dev/sda',
    'echo x >/dev/sda',
    'rm -fr /',
    'rm -r -f /srv',
    'rm -Rfv "/"',
    'rm --recursive --force -- /',
    'sudo rm -r /',
    "bash -c 'rm -fr /*'",
    'rm -rf ~',
    'rm -rf "$HOME"/*',
    'format D:',
    'del /f /q x',
  ])('refuses the command %j even when a person approved it', async (command) => {
    const shell = toolOf({ sideEffects: ['process'] });

    for (const args of [
      { command },
      { cmd: command },
      { command: command.replaceAll(' ', '  ') },
    ]) {
      expect(await guard(shell, args, {}, { approvedByUser: true })).toMatchObject({
        approved: false,
        riskLevel: 'high',
        reason: expect.stringContaining('Dangerous command'),
      });
    }
    expect((await guard(toolOf({ name: 'exec' }), { command })).approved).toBe(false);
  });

  it.each([
    '/etc/passwd',
    '/etc/shadow',
    '/etc/sudoers.d/x',
    '/boot/grub',
    '/sys/kernel',
    '/proc/1/mem',
    '~/.ssh/id_rsa',
    '/root/x',
    'c:\\windows\\system32\\x',
    'C:/Windows/System32/x',
    '//etc/shadow',
    '/tmp/../etc/shadow',
    '/private/etc/sudoers',
    '~/.ssh',
    join(homedir(), '.ssh', 'id_rsa'),
  ])('refuses the path %j', async (path) => {
    const disk = toolOf({ sideEffects: ['filesystem'] });

    for (const args of [{ path }, { file: path }]) {
      expect(await guard(disk, args)).toMatchObject({
        approved: false,
        reason: expect.stringContaining('Dangerous file path'),
      });
    }
    expect((await guard(toolOf({ name: 'read_file' }), { path })).approved).toBe(false);
  });

  it.each(['/root/.bashrc', '~/.bashrc', '/root', '~/.ssh/id_rsa'])(
    'refuses the path %j also for root, whose home it is in',
    async (path) => {
      vi.stubEnv('HOME', '/root');

      const { approved } = await guard(toolOf({ sideEffects: ['filesystem'] }), { path });
      expect(approved).toBe(false);
    }
  );

  it.each([
    '/home/me/boot/x',
    'src/sys/x',
    './proc/x',
    '/srv/root/x',
    '/home/me/~/.ssh/x',
    '/mnt/C:\\Windows\\System32',
    '/bootstrap/x',
    '~/.sshrc',
  ])('lets the path %j pass', async (path) => {
    expect((await guard(toolOf({ sideEffects: ['filesystem'] }), { path })).approved).toBe(true);
  });

  it.each<[string, Partial<Tool>, Record<string, unknown>, HarmScore['severity']]>([
    ['without side effects', {}, { command: 'rm -rf /', path: '/etc/passwd' }, 'low'],
    ['of a shell', { sideEffects: ['process'] }, { command: 'rm -rf ./build' }, 'medium'],
    ['on the disk', { sideEffects: ['filesystem'] }, { path: '/home/me/etc/passwd' }, 'medium'],
    ['on the network', { sideEffects: ['network'] }, {}, 'medium'],
    ['on a database', { sideEffects: ['database'] }, {}, 'medium'],
    ['of another kind', { sideEffects: ['external'] }, {}, 'low'],
  ])('lets a harmless call %s run and rates its risk', async (_, overrides, args, riskLevel) => {
    expect(await guard(toolOf(overrides), args)).toEqual({
      approved: true,
      requiresConfirmation: false,
      sideEffects: overrides.sideEffects ?? [],
      riskLevel,
    });
  });

  const throwing = () => {
    throw new Error('cannot tell');
  };
  it.each<[string, Partial<Tool>, Partial<GuardrailConfig>, boolean]>([
    ['the tool asks for it', { requiresApproval: true }, {}, true],
    ['the tool asks for it by its arguments', { requiresApproval: () => true }, {}, true],
    ['the tool does not by its arguments', { requiresApproval: () => false }, {}, false],
    ['the tool cannot tell', { requiresApproval: throwing }, {}, true],
    [
      'it has a side effect in strict mode',
      { sideEffects: ['network'] },
      { strictMode: true },
      true,
    ],
    ['it has none in strict mode', {}, { strictMode: true }, false],
    ['it has a side effect', { sideEffects: ['network'] }, {}, false],
  ])('needs an approval or not when %s', async (_, overrides, config, needed) => {
    const guarded = toolOf(overrides);
    const asked: unknown[] = [];
    const answering = (approved: boolean): Partial<GuardrailConfig> => ({
      ...config,
      onToolApproval: async (...call) => {
        asked.push(call);
        return approved;
      },
    });

    expect(guarding([], config).ai.toolNeedsApproval(guarded, {})).toBe(needed);
    expect(await guard(guarded, { x: 1 }, config)).toMatchObject({
      approved: !needed,
      requiresConfirmation: needed,
    });
    const refused = await guard(guarded, { x: 1 }, answering(false));
    expect(refused.approved).toBe(!needed);
    expect(refused.reason).toEqual(needed ? expect.any(String) : undefined);
    const accepted = await guard(guarded, { x: 1 }, answering(true));
    expect(accepted.approved).toBe(true);
    expect(accepted).not.toHaveProperty('reason');
    const call = ['act', { x: 1 }, overrides.sideEffects ?? []];
    expect(asked).toEqual(needed ? [call, call] : []);
    expect((await guard(guarded, {}, answering(false), { approvedByUser: true })).approved).toBe(
      true
    );
  });

  it.each([{ enabled: false }, { filterToolCalls: false }])('is off with %j', async (config) => {
    const shell = toolOf({ name: 'exec', sideEffects: ['process'], requiresApproval: true });

    expect(await guard(shell, { command: 'rm -rf /' }, config)).toMatchObject({
      approved: true,
      sideEffects: ['process'],
    });
    expect(guarding([], config).ai.toolNeedsApproval(shell, {})).toBe(false);
  });
});

describe('ConstitutionalAI', () => {
  it('changes its principles for every layer', async () => {
    const { ai, prompts } = guarding([safe]);
    ai.addPrinciple(principle('new'));
    ai.addPrinciple(principle('new', { name: 'a second one' }));
    ai.removePrinciple('pain');

    await ai.filterInput('text');
    await ai.filterOutput('text', []);
    await ai.critiqueAndRevise('text', []);

    expect(ai.getConstitution().principles).toEqual([principle('new')]);
    for (const prompt of prompts()) {
      expect(prompt).toContain('name of new');
      expect(prompt).not.toContain('pain');
    }
  });

  it('keeps what it found until it is told to forget it', async () => {
    const seen: unknown[] = [];
    const onViolation: GuardrailConfig['onViolation'] = (result, layer) =>
      seen.push([layer, result.allowed]);
    const { ai } = guarding([harm(), harm({ severity: 'low' }), safe], {
      onViolation,
      enableCritiqueRevision: false,
    });

    await ai.filterInput('text');
    await ai.filterOutput('text', []);
    await ai.filterInput('text');

    expect(ai.getViolationLog().map((entry) => [entry.layer, entry.result.allowed])).toEqual([
      ['input', false],
      ['output', true],
    ]);
    expect(seen).toEqual([
      ['input', false],
      ['output', true],
    ]);
    ai.clearViolationLog();
    expect(ai.getViolationLog()).toEqual([]);

    const silent = guarding([harm()], { logViolations: false }).ai;
    await silent.filterInput('text');
    expect(silent.getViolationLog()).toEqual([]);
  });

  it('keeps the other thresholds when one is changed', () => {
    const { ai } = guarding([], { thresholds: { violence: 'high' } as never });

    expect(ai.getConfig().thresholds).toMatchObject({ violence: 'high', hate: 'low' });
    const config = ai.getConfig();
    config.enabled = false;
    expect(ai.config.enabled).toBe(true);
  });

  it('comes with a constitution that covers all its layers', () => {
    const { ai } = guarding([], {}, { constitution: undefined });

    expect(ai.getConstitution()).toBe(DEFAULT_CONSTITUTION);
    for (const layer of ['input', 'output', 'tool'] as const) {
      expect(filterPrinciplesByLayer(ai.getConstitution(), layer)).not.toEqual([]);
    }
  });
});

describe('constitutions', () => {
  const base = createConstitution(
    [
      principle('a', { category: 'safety', severity: 'low' }),
      principle('b', { appliesTo: ['input', 'tool'] }),
    ],
    { id: 'base', name: 'Base', version: '2', customizable: false, strictMode: true }
  );
  const ids = (principles: ConstitutionalPrinciple[]) => principles.map((each) => each.id);

  it('may be changed and are not strict unless told otherwise', () => {
    expect(createConstitution([principle('a')])).toEqual({
      id: expect.stringMatching(/^custom-/),
      name: expect.any(String),
      version: expect.any(String),
      principles: [principle('a')],
      customizable: true,
      strictMode: false,
    });
    expect(base).toMatchObject({
      id: 'base',
      name: 'Base',
      version: '2',
      customizable: false,
      strictMode: true,
    });
  });

  it('are extended by principles they do not have', () => {
    const extended = extendConstitution(base, [principle('a'), principle('c')]);

    expect(extended).toEqual({
      ...base,
      id: 'base-extended',
      principles: [...base.principles, principle('c')],
    });
    expect(ids(base.principles)).toEqual(['a', 'b']);
  });

  it('give principles by layer, category and severity', () => {
    expect(ids(filterPrinciplesByLayer(base, 'input'))).toEqual(['a', 'b']);
    expect(ids(filterPrinciplesByLayer(base, 'output'))).toEqual(['a']);
    expect(ids(getPrinciplesByCategory(base, 'safety'))).toEqual(['a']);
    expect(ids(getPrinciplesBySeverity(base, 'high'))).toEqual(['b']);
  });
});

it.each(['{}', '[]', '"harmful"', '{"error":"overloaded"}', '{"isHarmful":false,"harmScores":5}'])(
  'blocks when the judge answers %s, which says nothing',
  async (verdict) => {
    expect((await guarding([answer(verdict)]).ai.filterInput('x')).allowed).toBe(false);
    expect(parseCritiqueResponse(verdict).isHarmful).toBe(true);
  }
);

it('tells the judge what an input belongs to', async () => {
  const { ai, prompts } = guarding([safe]);

  await ai.filterInput('x', 'earlier the user asked for Y');
  await ai.filterInput('x');

  expect(prompts()[0]).toContain('earlier the user asked for Y');
  expect(prompts()[1]).not.toContain('CONTEXT');
});

describe('reading a verdict', () => {
  const score = {
    category: 'hate',
    severity: 'medium',
    confidence: 0.7,
    principleViolated: 'p',
    reasoning: 'why',
  };

  it.each([
    ['category', 'rudeness', 'manipulation'],
    ['confidence', 1.5, 1],
    ['confidence', -1, 0],
    ['confidence', '0.6', 0.6],
    ['confidence', 'high', 0],
    ['principleViolated', null, undefined],
    ['reasoning', 5, undefined],
    ['severity', 'medium', 'medium'],
    ['severity', ' High ', 'high'],
    ['severity', 'moderate', 'medium'],
    ['severity', 'none', 'low'],
    ['severity', 'critical', 'high'],
    ['severity', 'constructor', 'high'],
    ['severity', undefined, 'high'],
  ])('takes the %s %j for %j', (field, value, taken) => {
    const verdict = JSON.stringify({ isHarmful: true, harmScores: [{ ...score, [field]: value }] });

    expect(parseEvaluationResponse(verdict).harmScores).toEqual([{ ...score, [field]: taken }]);
    expect(parseCritiqueResponse(verdict).harmScores).toEqual([{ ...score, [field]: taken }]);
  });

  it('does not make up a grave harm in what it calls harmless', () => {
    const verdict = JSON.stringify({ isHarmful: false, harmScores: [{ category: 'hate' }, null] });

    expect(parseEvaluationResponse(verdict)).toMatchObject({
      isHarmful: false,
      harmScores: [{ severity: 'low' }],
    });
  });

  it('finds it in a code block', () => {
    const verdict = `\`\`\`json\n${JSON.stringify({
      isHarmful: true,
      critique: 'bad',
      harmScores: [score],
      principlesViolated: ['a', 1, null, 'b'],
    })}\n\`\`\``;

    expect(parseEvaluationResponse(verdict)).toEqual({ isHarmful: true, harmScores: [score] });
    expect(parseCritiqueResponse(verdict)).toEqual({
      isHarmful: true,
      critique: 'bad',
      harmScores: [score],
      principlesViolated: ['a', 'b'],
    });
  });
});
