import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Agent } from '@cogitator-ai/core';
import { getModel } from '@cogitator-ai/models';
import type {
  AssessmentResult,
  AssessorConfig,
  ModelAssignment,
  SwarmConfig,
} from '@cogitator-ai/types';
import { createAssessor, qualifiedModelId } from '../../assessor/assessor';
import type { AssessorRuntime } from '../../assessor/ai-task-analyzer';

const agent = (name: string, model?: string) =>
  new Agent({ name, instructions: `Be ${name}`, ...(model && { model }) });

const lead: SwarmConfig = {
  name: 'lead-only',
  strategy: 'hierarchical',
  supervisor: agent('lead', 'openai/gpt-4o'),
};

const ASTRA = 'openai/gpt-6.3-astra';
const LUNA = 'openai/gpt-6-luna';

describe('SwarmAssessor', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn(async () => Response.json({ models: [{ name: 'my-model' }] }));
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  /** An assessor that is offered my-model of Ollama and the given cloud models */
  function assessor(config: AssessorConfig = {}, cloud = [ASTRA, LUNA]) {
    const route = (model: string) => {
      if (!cloud.includes(model)) throw new Error('no key');
      return { model };
    };
    return createAssessor(config, { route } as unknown as AssessorRuntime);
  }

  const costOf = (model: string, tokens: number) => {
    const { pricing } = getModel(model)!;
    return ((pricing.input + pricing.output) * tokens) / 1_000_000;
  };

  it('should qualify the id of a model with its provider once', () => {
    expect(qualifiedModelId({ id: 'llama3.2:3b', provider: 'ollama' })).toBe('ollama/llama3.2:3b');
    expect(qualifiedModelId({ id: 'openai/gpt-4o', provider: 'openai' })).toBe('openai/gpt-4o');
  });

  describe('choosing a model', () => {
    it('should prefer a local model that is nearly as good', async () => {
      const [assignment] = (await assessor().analyze('Go home', lead)).assignments;

      expect(assignment).toMatchObject({
        agentName: 'lead',
        originalModel: 'openai/gpt-4o',
        assignedModel: 'ollama/my-model',
        provider: 'ollama',
        score: 95,
        fallbackModels: [ASTRA, LUNA],
        locked: false,
      });
      expect(assignment.reasons).toContain('Local model (no API cost)');
    });

    it.each<[string, string, AssessorConfig]>([
      ['a local model is not preferred', 'Go home', { preferLocal: false }],
      ['the local one is much worse', 'Go through the whole codebase', {}],
    ])('should take the best model when %s', async (_name, task, config) => {
      const result = await assessor(config).analyze(task, lead);

      expect(result.assignments).toMatchObject([
        { assignedModel: ASTRA, provider: 'openai', score: 100 },
      ]);
    });

    it('should add up the cost of cloud models by how complex the task is', async () => {
      const cost = async (task: string, config: AssessorConfig = { preferLocal: false }) =>
        (await assessor(config).analyze(task, lead)).totalEstimatedCost;

      expect(await cost('Go home')).toBeCloseTo(costOf(ASTRA, 500), 10);
      expect(await cost('Go home, then sleep')).toBeCloseTo(costOf(ASTRA, 1500), 10);
      expect(await cost('Go. If it rains, wait. Then go. Eat. Read. Sleep.')).toBeCloseTo(
        costOf(ASTRA, 4000),
        10
      );
      expect(await cost('Go home', {})).toBe(0);
    });

    it('should keep the model of an agent when none is good enough', async () => {
      const result = await assessor({ minCapabilityMatch: 0.96 }, []).analyze('Go home', lead);

      expect(result.assignments).toMatchObject([
        { assignedModel: 'openai/gpt-4o', provider: 'openai', score: 50, fallbackModels: [] },
      ]);
      expect(result.warnings).toEqual([
        'No suitable model found for lead, keeping original: openai/gpt-4o',
      ]);
    });

    it.each([
      ['mistral/large', 'mistral'],
      ['gpt-4o', 'openai'],
      ['o3-mini', 'openai'],
      ['claude-opus-5-6', 'anthropic'],
      ['gemini-pro', 'google'],
      ['mixtral-8x7b', 'mistral'],
      ['llama3', 'ollama'],
    ])('should leave a locked agent on %s of %s', async (model, provider) => {
      const result = await assessor().analyze(
        'Go home',
        {
          ...lead,
          supervisor: agent('lead'),
          agentMetadata: { lead: { locked: true } },
        },
        () => model
      );

      expect(result.assignments).toEqual([
        {
          agentName: 'lead',
          originalModel: model,
          assignedModel: model,
          provider,
          score: 100,
          reasons: ['Model locked by configuration'],
          fallbackModels: [],
          locked: true,
        },
      ]);
    });

    it('should need a resolver for an agent without a model', async () => {
      await expect(
        assessor().analyze('Go home', { ...lead, supervisor: agent('lead') })
      ).rejects.toThrow('Agent "lead" has no model');
    });
  });

  describe('maxCostPerRun', () => {
    const team: SwarmConfig = {
      ...lead,
      workers: [agent('locked', ASTRA)],
      agentMetadata: { locked: { locked: true } },
    };

    it('should move to a cheaper model when the run would cost more', async () => {
      const result = await assessor({
        preferLocal: false,
        enabledProviders: ['openai'],
        maxCostPerRun: costOf(ASTRA, 500) + costOf(LUNA, 500),
      }).analyze('Go home', team);

      expect(result.assignments).toMatchObject([
        { agentName: 'lead', assignedModel: LUNA, score: 90, fallbackModels: [ASTRA] },
        { agentName: 'locked', assignedModel: ASTRA },
      ]);
      expect(result.assignments[0].reasons).toContain('Downgraded for cost optimization');
      expect(result.totalEstimatedCost).toBeCloseTo(costOf(ASTRA, 500) + costOf(LUNA, 500), 10);
    });

    it('should take a free model for a budget of 0', async () => {
      const { assignments } = await assessor({ maxCostPerRun: 0, preferLocal: false }).analyze(
        'Go home',
        lead
      );

      expect(assignments[0].assignedModel).toBe('ollama/my-model');
    });

    it('should leave the models alone within the budget', async () => {
      const result = await assessor({
        preferLocal: false,
        enabledProviders: ['openai'],
        maxCostPerRun: 2 * costOf(ASTRA, 500),
      }).analyze('Go home', team);

      expect(result.assignments.map((a) => a.assignedModel)).toEqual([ASTRA, ASTRA]);
    });

    it('should downgrade only as many agents as it takes', async () => {
      const result = await assessor({
        preferLocal: false,
        enabledProviders: ['openai'],
        maxCostPerRun: costOf(ASTRA, 500) + costOf(LUNA, 500),
      }).analyze('Go home', {
        ...lead,
        router: agent('second', ASTRA),
        agentMetadata: {
          second: { role: 'supervisor' },
        },
      });

      expect(result.assignments.map((a) => a.assignedModel).sort()).toEqual([LUNA, ASTRA]);
    });
  });

  describe('cache', () => {
    it('should answer again for the same task and agents until the TTL', async () => {
      vi.useFakeTimers();
      const cached = assessor({ cacheTTL: 1000 });
      const first = await cached.analyze('Go home', lead);

      vi.advanceTimersByTime(999);
      expect(await cached.analyze('Go home', lead)).toBe(first);
      expect(await cached.analyze('Go away', lead)).not.toBe(first);
      expect(
        await cached.analyze('Go home', { ...lead, agentMetadata: { lead: { locked: true } } })
      ).not.toBe(first);
      vi.advanceTimersByTime(1);
      expect(await cached.analyze('Go home', lead)).not.toBe(first);
    });

    it('should assess every time without a cache', async () => {
      const uncached = assessor({ cacheAssessments: false });

      expect(await uncached.analyze('Go home', lead)).not.toBe(
        await uncached.analyze('Go home', lead)
      );
    });
  });

  it('should suggest models for a task, the best first', async () => {
    const suggestions = await assessor().suggestModels({
      needsVision: false,
      needsToolCalling: true,
      needsLongContext: false,
      needsReasoning: 'advanced',
      needsSpeed: 'balanced',
      costSensitivity: 'medium',
      complexity: 'simple',
    });

    expect(suggestions.map((s) => [s.modelId, s.provider, s.score])).toEqual([
      ['gpt-6.3-astra', 'openai', 100],
      ['gpt-6-luna', 'openai', 90],
    ]);
  });

  describe('assignModels', () => {
    const assign = (name: string, over: Partial<ModelAssignment> = {}): ModelAssignment => ({
      agentName: name,
      originalModel: 'openai/gpt-4o',
      assignedModel: 'ollama/new',
      provider: 'ollama',
      score: 90,
      reasons: [],
      fallbackModels: [],
      locked: false,
      ...over,
    });

    const result = (...assignments: ModelAssignment[]) => ({ assignments }) as AssessmentResult;

    it('should give the agents of every slot their new model and nothing else', () => {
      const stage = { name: 'draft', agent: agent('staged', 'openai/gpt-4o'), gate: true };
      const config: SwarmConfig = {
        name: 'all',
        strategy: 'pipeline',
        supervisor: agent('boss', 'openai/gpt-4o'),
        workers: [agent('worker', 'openai/gpt-4o')],
        agents: [agent('plain', 'openai/gpt-4o'), stage.agent],
        moderator: agent('mod', 'openai/gpt-4o'),
        router: agent('router', 'openai/gpt-4o'),
        stages: [stage],
        pipeline: { stages: [stage], gates: {} },
      };
      const names = ['boss', 'worker', 'plain', 'mod', 'router', 'staged'];

      const updated = createAssessor().assignModels(config, result(...names.map((n) => assign(n))));

      const agents = [
        updated.supervisor,
        ...(updated.workers ?? []),
        ...(updated.agents ?? []),
        updated.moderator,
        updated.router,
        updated.stages?.[0].agent,
        updated.pipeline?.stages[0].agent,
      ];
      expect(agents.map((a) => a?.model)).toEqual(Array(8).fill('ollama/new'));
      expect(updated.workers?.[0].instructions).toBe('Be worker');
      expect(updated.stages?.[0]).toMatchObject({ name: 'draft', gate: true });
      expect(updated.stages?.[0].agent).toBe(updated.agents?.[1]);
      expect(updated.pipeline?.gates).toEqual({});
      expect(config.supervisor?.model).toBe('openai/gpt-4o');
    });

    it('should leave locked agents and those that keep their model as they are', () => {
      const config = {
        ...lead,
        workers: [agent('same', 'openai/gpt-4o'), agent('unknown', 'x/y')],
      };

      const updated = createAssessor().assignModels(
        config,
        result(assign('lead', { locked: true }), assign('same', { assignedModel: 'openai/gpt-4o' }))
      );

      expect(updated.supervisor).toBe(lead.supervisor);
      expect(updated.workers).toEqual(config.workers);
      expect(updated.workers?.[0]).toBe(config.workers[0]);
    });
  });
});
