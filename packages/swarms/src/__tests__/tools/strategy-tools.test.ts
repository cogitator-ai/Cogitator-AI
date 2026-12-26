import { describe, it, expect, beforeEach } from 'vitest';
import type { SwarmAgentMetadata, ToolContext } from '@cogitator-ai/types';
import { createStrategyTools, createSwarmTools } from '../../tools';
import { TeamTaskBoard } from '../../team/board';
import { MockCoordinator } from '../strategies/__mocks__/mock-coordinator';
import { createMockSwarmAgent } from '../strategies/__mocks__/mock-helpers';

const ctx: ToolContext = { agentId: 'a', runId: 'r', signal: new AbortController().signal };

const MESSAGING = ['broadcast_message', 'read_messages', 'reply_to_message', 'send_message'];
const BLACKBOARD = [
  'append_blackboard',
  'get_blackboard_history',
  'list_blackboard_sections',
  'read_blackboard',
  'write_blackboard',
];
const DELEGATION = ['check_progress', 'delegate_task', 'list_workers', 'request_revision'];
const VOTING = ['cast_vote', 'change_vote', 'get_consensus_status', 'get_votes'];
const NEGOTIATION = [
  'accept_offer',
  'counter_offer',
  'declare_interests',
  'get_current_offers',
  'get_negotiation_status',
  'join_coalition',
  'make_offer',
  'propose_coalition',
  'reject_offer',
];

describe('tools of a swarm agent', () => {
  let coordinator: MockCoordinator;

  beforeEach(() => {
    coordinator = new MockCoordinator();
    const roles: Record<string, SwarmAgentMetadata['role']> = {
      boss: 'supervisor',
      ann: 'worker',
      bob: 'worker',
    };
    for (const [name, role] of Object.entries(roles)) {
      coordinator.addAgent(createMockSwarmAgent(name, { role }));
    }
  });

  const context = (agentName: string) => ({
    coordinator,
    blackboard: coordinator.blackboard,
    messageBus: coordinator.messageBus,
    events: coordinator.events,
    agentName,
    swarmId: 'swarm-1',
  });
  const names = (tools: { name: string }[]) => tools.map((t) => t.name).sort();

  it.each([
    ['hierarchical', DELEGATION],
    ['consensus', VOTING],
    ['debate', VOTING],
    ['negotiation', NEGOTIATION],
    ['auction', []],
    ['pipeline', []],
    ['round-robin', []],
  ] as const)('should be messaging, the blackboard and those of %s', (strategy, own) => {
    expect(names(createStrategyTools(strategy, context('ann')))).toEqual(
      [...MESSAGING, ...BLACKBOARD, ...own].sort()
    );
  });

  it('should let only the lead of a team create and assign tasks, each tool once', () => {
    TeamTaskBoard.initialize(coordinator.blackboard, coordinator.events, {
      lead: 'boss',
      members: ['ann', 'bob'],
    });
    const lead = names(createStrategyTools('team', context('boss')));
    const member = names(createStrategyTools('team', context('ann')));

    expect(lead).toEqual(expect.arrayContaining(['create_task', 'assign_task', 'list_tasks']));
    expect(member).toEqual(expect.arrayContaining(['claim_task', 'list_tasks']));
    expect(member).not.toContain('create_task');
    expect(member).not.toContain('assign_task');
    for (const all of [lead, member]) expect(new Set(all).size).toBe(all.length);
  });

  it('should be the tools of every strategy but team together', () => {
    expect(names(createSwarmTools(context('ann')))).toEqual(
      [...MESSAGING, ...BLACKBOARD, ...DELEGATION, ...VOTING, ...NEGOTIATION].sort()
    );
  });

  it('should keep workers from messaging each other when the hierarchy forbids it', async () => {
    coordinator.blackboard.write(
      'hierarchy',
      { supervisor: 'boss', workers: ['ann', 'bob'], workerCommunication: false },
      'system'
    );
    const send = createStrategyTools('hierarchical', context('ann')).find(
      (t) => t.name === 'send_message'
    )!;

    expect(await send.execute({ to: 'bob', message: 'psst' }, ctx)).toEqual({
      sent: false,
      error: 'Workers cannot message each other; send your message to boss',
    });
    expect(await send.execute({ to: 'boss', message: 'done' }, ctx)).toMatchObject({
      sent: true,
    });
    expect(coordinator.messageBus.getAllMessages()).toMatchObject([
      { from: 'ann', to: 'boss', swarmId: 'swarm-1' },
    ]);
  });
});
