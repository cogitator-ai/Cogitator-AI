import { describe, it, expect } from 'vitest';
import type { DiscoveredModel, RoleRequirements } from '@cogitator-ai/types';
import { ModelScorer } from '../../assessor/scoring';

const model = (over: Partial<DiscoveredModel> = {}): DiscoveredModel => ({
  id: 'some-model',
  provider: 'openai',
  displayName: 'Some Model',
  capabilities: { supportsVision: true, supportsTools: true },
  pricing: { input: 2, output: 2 },
  contextWindow: 50_000,
  isLocal: false,
  isAvailable: true,
  ...over,
});

const needs = (over: Partial<RoleRequirements> = {}): RoleRequirements => ({
  needsVision: false,
  needsToolCalling: false,
  needsLongContext: true,
  needsReasoning: 'moderate',
  needsSpeed: 'balanced',
  costSensitivity: 'medium',
  complexity: 'moderate',
  role: 'moderator',
  agentName: 'a',
  ...over,
});

const small = { contextWindow: 31_999 };
const ADVANCED = 'claude-opus-5-6';
const FAST = 'gemini-3.8-flash';

describe('ModelScorer', () => {
  const scorer = new ModelScorer();

  it.each<[string, Partial<DiscoveredModel>, Partial<RoleRequirements>, number]>([
    ['nothing to add or take away', {}, {}, 100],
    ['a window too small for a long task', small, {}, 70],
    ['a small window for a short task', small, { needsLongContext: false }, 100],
    ['a large window', { ...small, contextWindow: 100_000 }, { needsReasoning: 'advanced' }, 85],
    ['a local model', { ...small, isLocal: true }, {}, 85],
    ['a local model for a worker', { ...small, isLocal: true }, { role: 'worker' }, 90],
    [
      'an expensive model where cost matters',
      { ...small, pricing: { input: 5, output: 16 } },
      { costSensitivity: 'high' },
      45,
    ],
    [
      'a cheap model where cost matters',
      { ...small, pricing: { input: 0.5, output: 1 } },
      { costSensitivity: 'high' },
      80,
    ],
    [
      'an expensive model where quality matters',
      { ...small, pricing: { input: 5, output: 16 } },
      { costSensitivity: 'low' },
      75,
    ],
    ['weak reasoning for a hard task', small, { needsReasoning: 'advanced' }, 50],
    [
      'strong reasoning for a hard task',
      { ...small, id: ADVANCED },
      { needsReasoning: 'advanced' },
      85,
    ],
    ['weak reasoning for an easy task', small, { needsReasoning: 'basic' }, 75],
    [
      'strong reasoning for an easy task',
      { ...small, id: ADVANCED },
      { needsReasoning: 'basic' },
      70,
    ],
    ['a slow model in a hurry', small, { needsSpeed: 'fast' }, 60],
    ['a fast model in a hurry', { ...small, id: FAST }, { needsSpeed: 'fast' }, 80],
    ['a local model in a hurry', { ...small, isLocal: true }, { needsSpeed: 'fast' }, 95],
    ['a strong model with time', { ...small, id: ADVANCED }, { needsSpeed: 'slow-ok' }, 75],
    ['a coding model for code', { ...small, id: ADVANCED }, { domains: ['code'] }, 80],
    ['another model for code', small, { domains: ['code'] }, 70],
    [
      'a strong model for a complex task',
      { ...small, id: ADVANCED },
      { complexity: 'complex' },
      80,
    ],
    ['a fast model for a simple task', { ...small, id: FAST }, { complexity: 'simple' }, 75],
    ['a strong model as the supervisor', { ...small, id: ADVANCED }, { role: 'supervisor' }, 80],
    ['no vision where it is needed', { capabilities: {} }, { needsVision: true }, 0],
    ['no tools where they are needed', { capabilities: {} }, { needsToolCalling: true }, 0],
    ['more than all points', { isLocal: true }, {}, 100],
  ])('should score %s', (_name, over, requirements, score) => {
    expect(scorer.score(model(over), needs(requirements)).score).toBe(score);
  });

  it('should tell why', () => {
    expect(scorer.score(model({ ...small, isLocal: true }), needs()).reasons).toEqual([
      'Limited context window (31999 tokens)',
      'Local model (no API cost)',
    ]);
    expect(
      scorer.score(model({ ...small, id: ADVANCED }), needs({ needsReasoning: 'advanced' })).reasons
    ).toContain('Strong reasoning capability');
    expect(
      scorer.score(model({ ...small, id: FAST }), needs({ needsSpeed: 'fast' })).reasons
    ).toContain('Fast response time');
    expect(scorer.score(model({ capabilities: {} }), needs({ needsVision: true })).reasons).toEqual(
      ['Does not support vision (required)']
    );
  });

  it('should put the best models first and leave out those that cannot do the task', () => {
    const scored = scorer.scoreAll(
      [
        model({ id: 'small', ...small }),
        model({ id: 'blind', capabilities: {} }),
        model({ id: 'good' }),
      ],
      needs({ needsVision: true })
    );

    expect(scored.map((s) => [s.model.id, s.score])).toEqual([
      ['good', 100],
      ['small', 70],
    ]);
  });
});
