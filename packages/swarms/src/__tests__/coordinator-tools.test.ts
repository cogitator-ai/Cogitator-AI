import { describe, it, expect } from 'vitest';
import { Agent as CoreAgent } from '@cogitator-ai/core';
import type { ToolContext } from '@cogitator-ai/types';
import { SwarmCoordinator } from '../coordinator';
import { Swarm } from '../swarm';
import { createMockCogitator } from './strategies/__mocks__/mock-helpers';

describe('SwarmCoordinator strategy tools', () => {
  const coreAgent = (name: string, tools: CoreAgent['tools'] = []) =>
    new CoreAgent({ name, model: 'ollama/test', instructions: name, tools });

  it('equips the hierarchical supervisor with delegation tools only', async () => {
    const { cogitator, run } = createMockCogitator();
    const lead = coreAgent('lead');
    const worker = coreAgent('worker');
    const coord = new SwarmCoordinator(cogitator, {
      name: 'h',
      strategy: 'hierarchical',
      supervisor: lead,
      workers: [worker],
    });

    await coord.runAgent('lead', 'plan');
    await coord.runAgent('worker', 'do');

    const supervisorTools = run.mock.calls[0][0].tools.map((t) => t.name);
    expect(supervisorTools).toEqual(
      expect.arrayContaining([
        'delegate_task',
        'check_progress',
        'request_revision',
        'list_workers',
      ])
    );
    expect(run.mock.calls[1][0]).toBe(worker);
    expect(lead.tools).toHaveLength(0);
  });

  it('gives negotiating agents the negotiation tools without duplicating existing ones', async () => {
    const { cogitator, run } = createMockCogitator();
    const custom = {
      name: 'make_offer',
      description: 'custom',
    } as CoreAgent['tools'][number];
    const buyer = coreAgent('buyer', [custom]);
    const coord = new SwarmCoordinator(cogitator, {
      name: 'n',
      strategy: 'negotiation',
      agents: [buyer, coreAgent('seller')],
      negotiation: { maxRounds: 1, onDeadlock: 'fail' },
    });

    await coord.runAgent('buyer', 'go');

    const names = run.mock.calls[0][0].tools.map((t) => t.name);
    expect(names.filter((n) => n === 'make_offer')).toHaveLength(1);
    expect(run.mock.calls[0][0].tools[0]).toBe(custom);
    expect(names).toEqual(expect.arrayContaining(['accept_offer', 'declare_interests']));
  });

  const toolContext: ToolContext = {
    agentId: 'agent',
    runId: 'run',
    signal: new AbortController().signal,
  };
  const consensusConfig = {
    threshold: 0.5,
    maxRounds: 1,
    resolution: 'majority' as const,
    onNoConsensus: 'fail' as const,
  };

  it('gives consensus voters the voting tools with their configured weight', async () => {
    const { cogitator, run } = createMockCogitator();
    const coord = new SwarmCoordinator(cogitator, {
      name: 'c',
      strategy: 'consensus',
      supervisor: coreAgent('chair'),
      agents: [coreAgent('alice'), coreAgent('bob')],
      consensus: { ...consensusConfig, weights: { alice: 3 } },
    });
    coord.blackboard.write('consensus', { currentRound: 1, votes: [] }, 'system');

    await coord.runAgent('alice', 'vote');
    await coord.runAgent('chair', 'decide');

    const aliceTools = run.mock.calls[0][0].tools;
    expect(aliceTools.map((t) => t.name)).toEqual(
      expect.arrayContaining(['cast_vote', 'get_votes', 'change_vote', 'get_consensus_status'])
    );
    const castVote = aliceTools.find((t) => t.name === 'cast_vote');
    await expect(castVote?.execute({ decision: 'ship' }, toolContext)).resolves.toMatchObject({
      success: true,
      weight: 3,
    });
    expect(run.mock.calls[1][0].tools).toHaveLength(0);
  });

  it('reaches consensus from votes cast with the cast_vote tool', async () => {
    const { cogitator } = createMockCogitator(async (agent) => {
      const castVote = agent.tools.find((t) => t.name === 'cast_vote');
      await castVote?.execute({ decision: 'ship it' }, toolContext);
      return 'I have cast my vote.';
    });
    const swarm = new Swarm(cogitator, {
      name: 'c',
      strategy: 'consensus',
      agents: [coreAgent('alice'), coreAgent('bob')],
      consensus: consensusConfig,
    });

    const result = await swarm.run({ input: 'Release on Friday?' });

    expect(result.output).toContain('CONSENSUS REACHED');
    expect(result.output).toContain('Decision: ship it');
  });

  it('adds the messaging and blackboard tools enabled with agentTools to every agent', async () => {
    const { cogitator, run } = createMockCogitator();
    const coord = new SwarmCoordinator(cogitator, {
      name: 't',
      strategy: 'round-robin',
      agents: [coreAgent('a'), coreAgent('b')],
      agentTools: { messaging: true, blackboard: true },
    });

    await coord.runAgent('a', 'go');
    const names = run.mock.calls[0][0].tools.map((t) => t.name);

    expect(names).toEqual(
      expect.arrayContaining([
        'send_message',
        'read_messages',
        'broadcast_message',
        'reply_to_message',
        'read_blackboard',
        'write_blackboard',
        'append_blackboard',
        'list_blackboard_sections',
        'get_blackboard_history',
      ])
    );

    const sendMessage = run.mock.calls[0][0].tools.find((t) => t.name === 'send_message');
    await sendMessage?.execute({ to: 'b', message: 'hello' }, toolContext);
    expect(coord.messageBus.getUnreadMessages('b')).toEqual([
      expect.objectContaining({ from: 'a', content: 'hello', swarmId: coord.getSwarmId() }),
    ]);
  });

  it('adds no built-in tools without agentTools', async () => {
    const { cogitator, run } = createMockCogitator();
    const agent = coreAgent('a');
    const coord = new SwarmCoordinator(cogitator, {
      name: 't',
      strategy: 'round-robin',
      agents: [agent],
    });

    await coord.runAgent('a', 'go');

    expect(run.mock.calls[0][0]).toBe(agent);
  });
});
