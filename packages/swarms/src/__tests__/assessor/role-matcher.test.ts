import { describe, it, expect } from 'vitest';
import type { RoleRequirements, SwarmAgentMetadata, TaskRequirements } from '@cogitator-ai/types';
import { RoleMatcher } from '../../assessor/role-matcher';
import { createMockAgent, createMockSwarmAgent } from '../strategies/__mocks__/mock-helpers';

const task = (over: Partial<TaskRequirements> = {}): TaskRequirements => ({
  needsVision: false,
  needsToolCalling: false,
  needsLongContext: false,
  needsReasoning: 'basic',
  needsSpeed: 'slow-ok',
  costSensitivity: 'medium',
  complexity: 'simple',
  ...over,
});

const matcher = new RoleMatcher();

describe('RoleMatcher', () => {
  it.each<
    [SwarmAgentMetadata['role'], Partial<TaskRequirements>, string[], Partial<RoleRequirements>]
  >([
    [
      'supervisor',
      {},
      [],
      { needsReasoning: 'advanced', needsSpeed: 'balanced', costSensitivity: 'low' },
    ],
    ['supervisor', { costSensitivity: 'low' }, [], { costSensitivity: 'low' }],
    ['worker', {}, [], { needsReasoning: 'basic', needsSpeed: 'slow-ok', costSensitivity: 'high' }],
    ['worker', { costSensitivity: 'high' }, [], { costSensitivity: 'high' }],
    ['worker', {}, ['Programming'], { needsToolCalling: true, domains: ['code'] }],
    ['worker', {}, ['research'], { needsReasoning: 'moderate', domains: ['analysis'] }],
    ['worker', {}, ['writing', 'content'], { domains: ['creative'] }],
    ['worker', { domains: ['legal'] }, ['statistics'], { domains: ['legal', 'math'] }],
    ['worker', {}, ['visual design'], { needsVision: true }],
    ['critic', {}, [], { needsReasoning: 'moderate' }],
    ['advocate', { needsReasoning: 'moderate' }, [], { needsReasoning: 'advanced' }],
    ['critic', { needsReasoning: 'advanced' }, [], { needsReasoning: 'advanced' }],
    [
      'moderator',
      { needsReasoning: 'advanced' },
      [],
      { needsReasoning: 'moderate', needsSpeed: 'balanced' },
    ],
    ['router', {}, [], { needsReasoning: 'moderate', needsSpeed: 'fast' }],
    [undefined, {}, ['programming'], { needsToolCalling: false, costSensitivity: 'medium' }],
  ])('should ask of a %s for %j with the skills %j %j', (role, over, expertise, expected) => {
    const agent = createMockSwarmAgent('a', { role, expertise });

    expect(matcher.analyzeRole(agent, task(over))).toMatchObject({
      role,
      agentName: 'a',
      ...expected,
    });
  });

  it('should assess the agents of every slot, those without a role as workers', () => {
    const agents = matcher.extractAgentsFromConfig({
      name: 'all',
      strategy: 'pipeline',
      supervisor: createMockAgent('boss'),
      agents: [createMockAgent('plain'), createMockAgent('judge')],
      moderator: createMockAgent('mod'),
      stages: [{ name: 'draft', agent: createMockAgent('writer') }],
      agentMetadata: { judge: { role: 'critic', locked: true } },
    });

    expect(agents.map((a) => [a.agent.name, a.metadata.role, a.metadata.locked])).toEqual([
      ['boss', 'supervisor', undefined],
      ['plain', 'worker', undefined],
      ['judge', 'critic', true],
      ['mod', 'moderator', undefined],
      ['writer', 'worker', undefined],
    ]);
  });
});
