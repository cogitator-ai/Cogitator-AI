import { describe, it, expect } from 'vitest';
import { Agent as CoreAgent } from '@cogitator-ai/core';
import type { SwarmConfig, SwarmStrategy } from '@cogitator-ai/types';
import { Swarm, SwarmBuilder, swarm } from '../swarm';
import { getDefaultStrategyConfig } from '../strategies';
import { createMockAgent, createMockCogitator } from './strategies/__mocks__/mock-helpers';

const { cogitator } = createMockCogitator();
const agents = (...names: string[]) => names.map((name) => createMockAgent(name));
const negotiation = { maxRounds: 5, onDeadlock: 'escalate' } as const;
const consensus = {
  threshold: 0.5,
  maxRounds: 3,
  resolution: 'majority',
  onNoConsensus: 'fail',
} as const;

describe('Swarm configuration', () => {
  it.each<[string, Partial<SwarmConfig>, string]>([
    [
      'an unknown strategy',
      { strategy: 'chaos' as SwarmStrategy },
      'Invalid swarm strategy: chaos. Valid strategies: hierarchical, round-robin',
    ],
    [
      'hierarchical without a supervisor',
      { strategy: 'hierarchical' },
      'Hierarchical strategy requires a supervisor agent',
    ],
    [
      'pipeline without stages',
      { strategy: 'pipeline' },
      'Pipeline strategy requires at least one stage',
    ],
    [
      'pipeline with two lists of stages',
      {
        strategy: 'pipeline',
        stages: [{ name: 'draft', agent: createMockAgent('writer') }],
        pipeline: { stages: [{ name: 'review', agent: createMockAgent('editor') }] },
      },
      'configured twice',
    ],
    [
      'consensus without its configuration',
      { strategy: 'consensus', agents: agents('a', 'b') },
      'Consensus strategy requires consensus configuration',
    ],
    [
      'consensus with one agent',
      { strategy: 'consensus', agents: agents('solo'), consensus },
      'Consensus strategy requires at least 2 agents',
    ],
    [
      'debate without its configuration',
      { strategy: 'debate' },
      'Debate strategy requires debate configuration',
    ],
    [
      'auction without its configuration',
      { strategy: 'auction' },
      'Auction strategy requires auction configuration',
    ],
    [
      'negotiation without its configuration',
      { strategy: 'negotiation', agents: agents('a', 'b') },
      'Negotiation strategy requires negotiation configuration',
    ],
    [
      'negotiation with one agent',
      { strategy: 'negotiation', agents: agents('solo'), negotiation },
      'Negotiation strategy requires at least 2 agents',
    ],
    [
      'negotiation without agents',
      { strategy: 'negotiation', negotiation },
      'Negotiation strategy requires at least 2 agents',
    ],
    ['a team without a lead', { strategy: 'team', workers: agents('a') }, 'requires a lead'],
    [
      'a team without members',
      { strategy: 'team', supervisor: createMockAgent('lead'), workers: [] },
      'requires at least one member',
    ],
    [
      'a team without messages',
      {
        strategy: 'team',
        supervisor: createMockAgent('lead'),
        workers: agents('a'),
        messaging: { enabled: false },
      },
      'Team strategy needs the message bus: messaging.enabled is false',
    ],
    [
      'a team without a blackboard',
      {
        strategy: 'team',
        supervisor: createMockAgent('lead'),
        workers: agents('a'),
        blackboard: { enabled: false, sections: {} },
      },
      'Team strategy needs the blackboard: blackboard.enabled is false',
    ],
    [
      'messaging tools without messages',
      { agentTools: { messaging: true }, messaging: { enabled: false } },
      'agentTools.messaging needs the message bus: messaging.enabled is false',
    ],
    [
      'blackboard tools without a blackboard',
      { agentTools: { blackboard: true }, blackboard: { enabled: false, sections: {} } },
      'agentTools.blackboard needs the blackboard: blackboard.enabled is false',
    ],
    [
      'agent tools in a distributed swarm',
      { agentTools: { messaging: true }, distributed: { enabled: true } },
      'agentTools are not available in distributed swarms',
    ],
    ...(['hierarchical', 'negotiation', 'team'] as const).map(
      (strategy): [string, Partial<SwarmConfig>, string] => [
        `a distributed ${strategy} swarm, whose tools only exist in this process`,
        {
          strategy,
          supervisor: createMockAgent('lead'),
          workers: agents('w'),
          negotiation,
          distributed: { enabled: true },
        },
        `The ${strategy} strategy cannot run distributed`,
      ]
    ),
  ])('should refuse %s', (_name, config, message) => {
    const build = () => new Swarm(cogitator, { name: 'test', strategy: 'round-robin', ...config });

    expect(build).toThrow(message);
  });

  it.each<SwarmStrategy>(['pipeline', 'round-robin', 'consensus', 'debate', 'auction'])(
    'should take a distributed %s swarm without connecting to Redis',
    (strategy) => {
      const config: SwarmConfig = {
        ...getDefaultStrategyConfig(strategy),
        name: 'remote',
        strategy,
        agents: agents('a', 'b'),
        ...(strategy === 'pipeline' && {
          pipeline: { stages: [{ name: 'one', agent: createMockAgent('one') }] },
        }),
        distributed: { enabled: true },
      };

      expect(new Swarm(cogitator, config).isDistributed).toBe(true);
    }
  );

  it.each<SwarmStrategy>([
    'hierarchical',
    'round-robin',
    'consensus',
    'auction',
    'pipeline',
    'debate',
    'negotiation',
    'team',
  ])('should give a default configuration that works for %s', (strategy) => {
    const { pipeline, ...defaults } = getDefaultStrategyConfig(strategy);
    const stages = [{ name: 'one', agent: createMockAgent('one') }];

    const built = new Swarm(cogitator, {
      name: 'defaults',
      strategy,
      supervisor: createMockAgent('lead'),
      workers: agents('w'),
      agents: agents('a', 'b'),
      ...defaults,
      ...(pipeline && { pipeline: { ...pipeline, stages } }),
    });

    expect(built.strategyType).toBe(strategy);
    expect(built.isDistributed).toBe(false);
  });
});

describe('getDefaultStrategyConfig', () => {
  it('should keep workers apart, rotate without sticky sessions and leave the stages out', () => {
    expect(getDefaultStrategyConfig('hierarchical').hierarchical?.workerCommunication).toBe(false);
    expect(getDefaultStrategyConfig('round-robin').roundRobin?.sticky).toBe(false);
    expect(getDefaultStrategyConfig('pipeline').pipeline?.stages).toEqual([]);
  });
});

describe('SwarmBuilder', () => {
  it('should need a name and a strategy', () => {
    expect(() => new SwarmBuilder('').strategy('round-robin').build(cogitator)).toThrow(
      'Swarm name is required'
    );
    expect(() => swarm('test').build(cogitator)).toThrow('Swarm strategy is required');
  });

  it('should put agents into the slot they were given for', () => {
    const built = swarm('slots')
      .strategy('round-robin')
      .supervisor(createMockAgent('boss'))
      .workers(agents('w'))
      .agents(agents('a'))
      .moderator(createMockAgent('mod'))
      .router(createMockAgent('rtr'))
      .agentMetadata({ a: { role: 'critic' } })
      .agentMetadata({ w: { weight: 3 } })
      .build(cogitator);

    expect(built.name).toBe('slots');
    expect(built.getAgents().map((a) => [a.agent.name, a.metadata.role])).toEqual([
      ['boss', 'supervisor'],
      ['w', 'worker'],
      ['a', 'critic'],
      ['mod', 'moderator'],
      ['rtr', 'router'],
    ]);
    expect(built.getAgent('w')?.metadata.weight).toBe(3);
  });

  it('should pass the configuration of every strategy on', () => {
    const base = () => swarm('test').agents(agents('a', 'b'));
    const ready = [
      base().strategy('consensus').consensus(consensus),
      base().strategy('auction').auction({ bidding: 'capability-match', selection: 'highest-bid' }),
      base()
        .strategy('pipeline')
        .pipeline({ stages: [{ name: 'one', agent: createMockAgent('one') }] }),
      base().strategy('debate').debate({ rounds: 3, format: 'structured' }),
      base().strategy('negotiation').negotiation(negotiation),
    ];

    for (const builder of ready) expect(() => builder.build(cogitator)).not.toThrow();
  });

  it('should pass the options of the swarm on', async () => {
    const { cogitator: runtime, run } = createMockCogitator((agent) =>
      agent.name === 'broken' ? Promise.reject(new Error('down')) : `${agent.name} done`
    );
    const core = (name: string) =>
      new CoreAgent({ name, model: 'ollama/test', instructions: 'x', tools: [] });
    const built = swarm('options')
      .strategy('round-robin')
      .agents([core('a'), core('b')])
      .roundRobin({ sticky: true, rotation: 'sequential', stickyKey: () => 'same' })
      .blackboardConfig({ enabled: true, sections: { plan: { step: 1 } } })
      .messaging({ enabled: true, protocol: 'direct', maxMessagesPerTurn: 1 })
      .agentTools({ messaging: true })
      .resources({ perAgent: { timeout: 77 } })
      .build(runtime);

    await built.run({ input: 'one', threadId: 't' });
    await built.run({ input: 'two', threadId: 't' });

    expect(run.mock.calls.map(([agent, options]) => [agent.name, options.timeout])).toEqual([
      ['a', 77],
      ['a', 77],
    ]);
    expect(run.mock.calls[0][0].tools.map((t) => t.name)).toContain('send_message');
    expect(built.blackboard.read('plan')).toEqual({ step: 1 });
    const hello = {
      swarmId: 's',
      from: 'b',
      to: 'a',
      type: 'request',
      content: 'hi',
    } as const;
    await built.messageBus.send(hello);
    await expect(built.messageBus.send(hello)).rejects.toThrow('max messages per turn');

    const tolerant = swarm('tolerant')
      .strategy('round-robin')
      .agents(agents('broken'))
      .errorHandling({ onAgentFailure: 'skip' })
      .build(runtime);
    expect((await tolerant.run({ input: 'x' })).output).toBe('');
    expect(
      swarm('remote').strategy('round-robin').distributed({ enabled: true }).build(cogitator)
        .isDistributed
    ).toBe(true);
  });

  it('should pass the assessor and hierarchical configuration on', async () => {
    const { cogitator: runtime, run } = createMockCogitator((agent) => `${agent.name} done`);
    const assessed = swarm('assessed')
      .strategy('round-robin')
      .agents(agents('a'))
      .withAssessor({ enabledProviders: [], preferLocal: false })
      .build(runtime);
    const plan = await assessed.dryRun({ input: 'x' });
    expect(plan.assignments.map((a) => a.agentName)).toEqual(['a']);
    expect(run).not.toHaveBeenCalled();

    const team = swarm('hierarchy')
      .strategy('hierarchical')
      .supervisor(createMockAgent('boss'))
      .workers(agents('w'))
      .hierarchical({ maxDelegationDepth: 7 })
      .build(runtime);
    await team.run({ input: 'x' });
    expect(team.blackboard.read('hierarchy')).toMatchObject({ maxDelegationDepth: 7 });
  });
});
