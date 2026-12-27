import { describe, expect, it } from 'vitest';
import type { CausalHypothesis, CausalPattern } from '@cogitator-ai/types';
import { CausalExtractor, CausalHypothesisGenerator, CausalValidator } from '../causal';
import { graphOf, idsOf, toolStep, traceOf } from './helpers/causal';
import { answer, scriptedBackend, userTexts } from './helpers/scripted-backend';

const relation = (cause: string, effect: string, more: Record<string, unknown> = {}) => ({
  cause: { id: cause, name: cause, type: 'treatment' },
  effect: { id: effect, name: effect, type: 'outcome' },
  relationType: 'causes',
  strength: 0.8,
  confidence: 0.9,
  ...more,
});

const hypothesis = (overrides: Partial<CausalHypothesis> = {}): CausalHypothesis => ({
  id: 'h1',
  cause: 'cache',
  effect: 'speedup',
  relationType: 'causes',
  strength: 0.8,
  confidence: 0.8,
  source: 'extraction',
  evidence: [],
  status: 'pending',
  createdAt: 0,
  ...overrides,
});

describe('CausalExtractor', () => {
  const extractor = (...answers: unknown[]) => {
    const { backend, requests } = scriptedBackend(
      answers.map((a) => answer(typeof a === 'string' ? a : JSON.stringify(a)))
    );
    return {
      requests,
      extract: new CausalExtractor({ llmBackend: backend, model: 'm', batchSize: 2 }),
    };
  };

  it('reads the relations out of an answer with text around them', async () => {
    const { extract, requests } = extractor(
      `Here you go:\n${JSON.stringify({
        relationships: [
          relation('rain', 'wet', { relationType: 'Enables', strength: 5, mechanism: 'water' }),
          relation('sun', 'wet', { relationType: 'sort of', strength: 'big', confidence: null }),
        ],
      })}\nDone`
    );

    const { nodes, edges } = await extract.extractFromText('It rained', graphOf(''));

    expect(requests[0].model).toBe('m');
    expect(nodes.map((n) => [n.id, n.variableType])).toEqual([
      ['rain', 'treatment'],
      ['wet', 'outcome'],
      ['sun', 'treatment'],
    ]);
    expect(edges.map((e) => [e.source, e.relationType, e.strength, e.confidence])).toEqual([
      ['rain', 'enables', 1, 0.9],
      ['sun', 'causes', 0.5, 0.5],
    ]);
    expect(edges[0].mechanism).toBe('water');
  });

  it('skips broken relations and names a variable without a name by its id', async () => {
    const { extract } = extractor({
      relationships: [
        {},
        null,
        'rain',
        relation('rain', ' '),
        { ...relation('a', 'b'), cause: 'rain' },
        { cause: { id: 'rain', type: 'weather' }, effect: { id: 'wet' } },
      ],
    });

    const { nodes, edges } = await extract.extractFromText('text', graphOf(''));

    expect(nodes).toEqual([
      { id: 'rain', name: 'rain', variableType: 'observed' },
      { id: 'wet', name: 'wet', variableType: 'observed' },
    ]);
    expect(edges).toHaveLength(1);
  });

  it.each(['no idea', '{"relationships": "rain"}', '{"relationships": [}', '[]'])(
    'finds nothing in the answer %j',
    async (content) => {
      const { extract } = extractor(content);

      expect(await extract.extractFromText('text', graphOf(''))).toEqual({ nodes: [], edges: [] });
    }
  );

  it('drops weak and unsure relations together with their variables', async () => {
    const { extract } = extractor({
      relationships: [
        relation('weak', 'x', { strength: 0.09 }),
        relation('unsure', 'x', { confidence: 0.29 }),
        relation('enough', 'y', { strength: 0.1, confidence: 0.3 }),
      ],
    });

    const { nodes, edges } = await extract.extractFromText('text', graphOf(''));

    expect(idsOf(nodes)).toEqual(['enough', 'y']);
    expect(edges.map((e) => e.source)).toEqual(['enough']);
  });

  it('returns only what the graph does not know yet, and tells the model what it knows', async () => {
    const { extract, requests } = extractor({
      relationships: [relation('rain', 'wet'), relation('wet', 'slip')],
    });

    const { nodes, edges } = await extract.extractFromText('text', graphOf('rain->wet'));

    expect(idsOf(nodes)).toEqual(['slip']);
    expect(edges.map((e) => [e.source, e.target])).toEqual([['wet', 'slip']]);
    expect(userTexts(requests[0])[0]).toContain('- rain: rain (observed)');
  });

  it('reads a trace in batches and keeps the relations of each', async () => {
    const { extract, requests } = extractor(
      { relationships: [relation('a', 'b')] },
      { relationships: [relation('c', 'd')] }
    );
    const trace = traceOf([
      toolStep('fetch', 'page'),
      toolStep('parse', null, 'bad html'),
      { index: 0, type: 'llm_call', timestamp: 0, duration: 1, response: 'the summary' },
    ]);

    const { edges } = await extract.extractFromTrace(trace, graphOf(''));

    expect(edges.map((e) => e.source)).toEqual(['a', 'c']);
    expect(requests).toHaveLength(2);
    const [first, second] = requests.map((request) => userTexts(request)[0]);
    expect(first).toMatch(/fetch[^]*Result: page\nSuccess: true[^]*parse[^]*Success: false/);
    expect(first).not.toContain('the summary');
    expect(second).toContain('Result: the summary');
  });

  it('asks about a single tool result and about a reflection', async () => {
    const { extract, requests } = extractor({ relationships: [relation('a', 'b')] });
    const call = { id: 'c', name: 'deploy', arguments: { env: 'prod' } };

    const fromTool = await extract.extractFromToolResult(
      call,
      { status: 500 },
      { taskDescription: 'ship it', previousActions: ['build'] },
      graphOf('')
    );
    const fromReflection = await extract.extractFromReflection(
      { analysis: 'too slow', insights: ['no cache'], recommendations: ['add one'] },
      graphOf('')
    );

    expect(fromTool.edges).toHaveLength(1);
    expect(fromReflection.edges).toHaveLength(1);
    const [tool, reflection] = requests.map((request) => userTexts(request)[0]);
    for (const part of ['deploy', '{"env":"prod"}', '{"status":500}', 'ship it', 'build']) {
      expect(tool).toContain(part);
    }
    for (const part of ['too slow', '- no cache', '- add one']) expect(reflection).toContain(part);
  });
});

describe('CausalValidator', () => {
  const judge = (reply: unknown, threshold?: number) => {
    const { backend, requests } = scriptedBackend([
      answer(typeof reply === 'string' ? reply : JSON.stringify(reply)),
    ]);
    return {
      requests,
      validator: new CausalValidator({ llmBackend: backend, validationThreshold: threshold }),
    };
  };

  it.each<[string, number, boolean]>([
    ['validated', 0.7, true],
    ['validated', 0.69, false],
    ['rejected', 0.95, false],
    ['inconclusive', 0.95, false],
  ])('takes the verdict %s with confidence %d', async (verdict, confidence, validated) => {
    const { validator } = judge({
      verdict,
      confidence,
      adjustedStrength: 0.6,
      evidence: [
        { type: 'supporting', description: 'faster with it' },
        { type: 'refuting', description: 'fast without it' },
      ],
      reasoning: 'because',
    });

    const result = await validator.validateHypothesis(hypothesis(), {
      originalTrace: traceOf([toolStep('a')]),
      forkResults: [],
    });

    expect(result).toMatchObject({
      validated,
      adjustedStrength: 0.6,
      adjustedConfidence: confidence,
      reasoning: 'because',
    });
    expect(result.evidence.map((e) => [e.description, e.strength])).toEqual([
      ['faster with it', 0.6],
      ['fast without it', 0],
    ]);
  });

  it.each(['no idea', '{"verdict": "maybe"}', '{"verdict": '])(
    'does not validate on the answer %j and trusts the hypothesis less',
    async (content) => {
      const { validator } = judge(content);

      const result = await validator.validateHypothesis(hypothesis(), {
        originalTrace: traceOf([]),
        forkResults: [],
      });

      expect(result).toMatchObject({
        validated: false,
        adjustedStrength: 0.8,
        adjustedConfidence: 0.4,
        evidence: [],
      });
    }
  );

  it('tells the judge what every fork changed', async () => {
    const { validator, requests } = judge({ verdict: 'validated', confidence: 1 });
    const steps = [toolStep('a', 'one'), toolStep('b', 'two')];
    const failed = { metrics: { ...traceOf([]).metrics, success: false } };

    await validator.validateHypothesis(hypothesis(), {
      originalTrace: traceOf(steps),
      forkResults: [
        { intervention: { cache: null }, trace: traceOf(steps, failed) },
        { intervention: {}, trace: traceOf([toolStep('a')]) },
        { intervention: {}, trace: traceOf([toolStep('a'), toolStep('c')]) },
        { intervention: {}, trace: traceOf(steps) },
      ],
    });

    const [prompt] = userTexts(requests[0]);
    expect(prompt).toContain('Intervention: {"cache":null}\n  Outcome: Failure: two');
    expect([...prompt.matchAll(/Difference: (.*)/g)].map((match) => match[1])).toEqual([
      'Outcome changed from success to failure',
      'Step count changed from 2 to 1',
      '1 steps differed in actions',
      'No significant differences observed',
    ]);
  });

  const both = traceOf([toolStep('cache', 'speedup seen')], { id: 'both' });
  const causeOnly = traceOf([toolStep('cache', 'slow')], { id: 'cause' });
  const neither = traceOf([toolStep('other', 'speedup')], { id: 'neither' });

  it('weighs the traces that speak for a cause against those that speak against it', async () => {
    const { validator } = judge('');

    const result = await validator.validateFromObservations(hypothesis(), [
      both,
      causeOnly,
      both,
      neither,
      both,
    ]);

    expect(result.validated).toBe(true);
    expect(result.adjustedStrength).toBeCloseTo(0.6);
    expect(result.adjustedConfidence).toBeCloseTo(0.875);
    expect(result.evidence.map((e) => [e.traceId, e.strength])).toEqual([
      ['both', 0.6],
      ['cause', -0.4],
      ['both', 0.6],
      ['both', 0.6],
    ]);
  });

  it.each([
    ['an object', toolStep('cache', { speedup: 'seen' })],
    ['an error', toolStep('cache', null, 'no speedup')],
  ])('sees an effect in a result that is %s', async (_, step) => {
    const { validator } = judge('');

    const { evidence } = await validator.validateFromObservations(hypothesis(), [traceOf([step])]);

    expect(evidence).toMatchObject([{ strength: 0.6 }]);
  });

  it.each<[string, Partial<CausalHypothesis>, Array<typeof both>, boolean, number]>([
    ['too few traces agree', {}, [both, causeOnly], false, 0.8],
    ['the hypothesis was a guess', { confidence: 0.5 }, [both], false, 0.65],
    ['the confidence is capped', { confidence: 0.9 }, [both], true, 0.95],
    ['no trace has the cause', {}, [neither], false, 0.8],
    ['the effect was prevented', { relationType: 'prevents' }, [causeOnly], true, 0.95],
    ['the effect came anyway', { relationType: 'prevents' }, [both], false, 0.65],
  ])('decides from traces when %s', async (_, overrides, traces, validated, confidence) => {
    const { validator } = judge('');

    const result = await validator.validateFromObservations(hypothesis(overrides), traces);

    expect(result.validated).toBe(validated);
    expect(result.adjustedConfidence).toBeCloseTo(confidence);
  });

  it('asks for forks without the cause and with more of it', () => {
    const { backend } = scriptedBackend([answer('')]);
    const validator = new CausalValidator({ llmBackend: backend });
    const interventions = (relationType: CausalHypothesis['relationType']) =>
      validator
        .generateForkRequests(hypothesis({ relationType }), 'cp1')
        .map((request) => [request.checkpointId, request.intervention]);

    expect(interventions('causes')).toEqual([
      ['cp1', { cache: null }],
      ['cp1', { cache: 'amplified' }],
    ]);
    expect(interventions('prevents')).toEqual([
      ['cp1', { cache: null }],
      ['cp1', { cache: 'removed' }],
    ]);
    expect(
      new CausalValidator({ llmBackend: backend, maxForksPerHypothesis: 1 }).generateForkRequests(
        hypothesis(),
        'cp1'
      )
    ).toHaveLength(1);
  });
});

describe('CausalHypothesisGenerator', () => {
  const idea = (cause: string, expectedStrength?: number) => ({
    cause,
    effect: 'done',
    relationType: 'enables',
    expectedStrength,
    rationale: `${cause} helps`,
  });
  const generator = (reply: unknown) => {
    const { backend, requests } = scriptedBackend([
      answer(typeof reply === 'string' ? reply : JSON.stringify(reply)),
    ]);
    return {
      requests,
      generator: new CausalHypothesisGenerator({
        llmBackend: backend,
        maxHypothesesPerBatch: 3,
      }),
    };
  };

  it('keeps the strong ideas, up to its limit, for the agent it asked for', async () => {
    const { generator: ideas, requests } = generator({
      hypotheses: [idea('weak', 0.29), idea('a', 0.3), idea('b'), idea('c', 0.9), idea('d', 1)],
    });
    const pattern: CausalPattern = {
      id: 'p',
      agentId: 'a1',
      pattern: { trigger: 'search', effect: 'found', conditions: [] },
      occurrences: 4,
      successRate: 1,
      avgStrength: 1,
      lastSeen: 0,
      createdAt: 0,
    };

    const found = await ideas.generateHypotheses(
      [pattern],
      [traceOf([toolStep('fetch'), toolStep('parse', null, 'broken')])],
      { agentId: 'a1', goal: 'ship' }
    );

    expect(found.map((h) => [h.cause, h.relationType, h.strength, h.status])).toEqual([
      ['a', 'enables', 0.3, 'pending'],
      ['b', 'enables', 0.5, 'pending'],
      ['c', 'enables', 0.9, 'pending'],
    ]);
    expect(ideas.getPendingHypotheses('a1')).toEqual(found);
    expect(ideas.getPendingHypotheses('a2')).toEqual([]);
    const [prompt] = userTexts(requests[0]);
    expect(prompt).toContain('- "search" → "found" (observed 4 times)');
    expect(prompt).toContain('- [SUCCESS] 2 steps (1 successful), last: parse');
    expect(prompt).toContain('Agent goal: ship');
  });

  it('tests the most promising idea first and never the same one twice', async () => {
    const { generator: ideas } = generator({
      hypotheses: [idea('a', 0.4), idea('b', 0.9), idea('c', 0.6)],
    });
    await ideas.generateHypotheses([], [], { agentId: 'a1' });

    const first = ideas.getNextHypothesisToTest('a1');
    const second = ideas.getNextHypothesisToTest('a1');
    expect([first?.cause, second?.cause]).toEqual(['b', 'c']);

    ideas.markHypothesisValidated(first!.id, 0.7, 0.95);
    ideas.markHypothesisRejected(second!.id, 'no difference');
    expect(ideas.getValidatedHypotheses('a1')).toMatchObject([
      { cause: 'b', strength: 0.7, confidence: 0.95 },
    ]);
    expect(second).toMatchObject({
      status: 'rejected',
      evidence: [{}, { description: 'Rejected: no difference' }],
    });
    expect(ideas.getPendingHypotheses('a1').map((h) => h.cause)).toEqual(['a']);

    expect(ideas.getNextHypothesisToTest('a1')?.cause).toBe('a');
    expect(ideas.getNextHypothesisToTest('a1')).toBeNull();
    ideas.clearHypotheses('a1');
    expect(ideas.getValidatedHypotheses('a1')).toEqual([]);
  });

  it('takes the ideas that name a cause and an effect, whatever else is wrong with them', async () => {
    const { generator: ideas } = generator(
      JSON.stringify({
        hypotheses: [
          { rationale: 'hm' },
          'cache',
          { cause: 'a', effect: 'b', relationType: 1, rationale: [], expectedStrength: 7 },
        ],
      })
    );

    expect(await ideas.generateHypotheses([], [], { agentId: 'a1' })).toMatchObject([
      { cause: 'a', effect: 'b', relationType: 'causes', strength: 1 },
    ]);
  });

  it.each(['no idea', '{"hypotheses": {}}', '{"hypotheses": ['])(
    'has no ideas after the answer %j',
    async (content) => {
      const { generator: ideas } = generator(content);
      const failed = traceOf([toolStep('fetch', null, 'timeout')]);

      expect(await ideas.generateHypotheses([], [], { agentId: 'a1' })).toEqual([]);
      expect(await ideas.generateFromFailure(failed, { agentId: 'a1' })).toEqual([]);
      expect(await ideas.generateFromSuccess(failed, { agentId: 'a1', outcome: 'x' })).toEqual([]);
    }
  );

  it('asks why a run failed only when a step of it failed', async () => {
    const { generator: ideas, requests } = generator({ hypotheses: [idea('timeout', 0.1)] });

    expect(
      await ideas.generateFromFailure(traceOf([toolStep('fetch')]), { agentId: 'a1' })
    ).toEqual([]);
    expect(requests).toHaveLength(0);

    const found = await ideas.generateFromFailure(
      traceOf([toolStep('login'), toolStep('fetch', null, 'timed out')]),
      { agentId: 'a1', errorMessage: 'run failed' }
    );
    expect(found.map((h) => h.cause)).toEqual(['timeout']);
    const [prompt] = userTexts(requests[0]);
    expect(prompt).toContain('Failed steps:\n- fetch({}): timed out\n\nError: run failed');
    expect(prompt).toContain('before failure:\n- login({})\n\n');
  });

  it('asks what made a run succeed', async () => {
    const { generator: ideas, requests } = generator({ hypotheses: [idea('login', 0.8)] });

    const found = await ideas.generateFromSuccess(
      traceOf([toolStep('login'), toolStep('fetch', null, 'timed out')]),
      { agentId: 'a1', outcome: 'shipped' }
    );

    expect(found.map((h) => h.cause)).toEqual(['login']);
    expect(userTexts(requests[0])[0]).toContain(
      'Outcome: shipped\n\nKey steps:\n- [OK] login({})\n- [FAIL] fetch({})'
    );
  });
});
