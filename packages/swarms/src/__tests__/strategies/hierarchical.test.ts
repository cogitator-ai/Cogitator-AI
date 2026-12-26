import { describe, it, expect, beforeEach } from 'vitest';
import type { HierarchicalConfig, ToolContext } from '@cogitator-ai/types';
import { HierarchicalStrategy } from '../../strategies/hierarchical';
import { createDelegationTools } from '../../tools/delegation';
import { MockCoordinator } from './__mocks__/mock-coordinator';
import { createMockRunResult, createMockSwarmAgent } from './__mocks__/mock-helpers';

const ctx: ToolContext = { agentId: 'a', runId: 'r', signal: new AbortController().signal };

describe('HierarchicalStrategy', () => {
  let coordinator: MockCoordinator;

  beforeEach(() => {
    coordinator = new MockCoordinator();
    coordinator.addAgent(createMockSwarmAgent('boss', { role: 'supervisor' }));
    coordinator.addAgent(
      createMockSwarmAgent('coder', {
        role: 'worker',
        expertise: ['python', 'review'],
        description: 'Writes code',
      })
    );
    coordinator.addAgent(
      createMockSwarmAgent('tester', { role: 'worker', instructions: 'I test. '.repeat(50) })
    );
    coordinator.setAgentResponse('coder', 'code written');
    coordinator.setAgentResponse('tester', 'tests written');
  });

  const run = (config?: HierarchicalConfig) =>
    new HierarchicalStrategy(coordinator, config).execute({
      input: 'build it',
      context: { tenant: 'acme' },
    });

  const delegate = (worker: string, from = 'boss') =>
    createDelegationTools(coordinator, coordinator.blackboard, from).delegateTask.execute(
      { worker, task: 'work' },
      ctx
    );

  it('should throw when no supervisor exists', async () => {
    coordinator.reset();
    coordinator.addAgent(createMockSwarmAgent('coder', { role: 'worker' }));

    await expect(run()).rejects.toThrow('Hierarchical strategy requires a supervisor agent');
  });

  it('should give the task to the supervisor with the roster of its workers', async () => {
    coordinator.setAgentResponse(
      'boss',
      createMockRunResult('shipped', { structured: { ok: true } })
    );

    const result = await run();

    expect(result).toMatchObject({ output: 'shipped', structured: { ok: true } });
    expect([...result.agentResults.keys()]).toEqual(['boss']);
    const [call] = coordinator.getCalls();
    expect(call).toMatchObject({ agent: 'boss', input: 'build it' });
    expect(call.context).toMatchObject({
      tenant: 'acme',
      availableWorkers: [
        { name: 'coder', description: 'Writes code', expertise: ['python', 'review'] },
        { name: 'tester', description: 'I test. '.repeat(25), expertise: [] },
      ],
      hierarchyConfig: {
        maxDelegationDepth: 3,
        workerCommunication: false,
        routeThrough: 'supervisor',
        visibility: 'full',
      },
    });
    const instructions = call.context?.delegationInstructions as string;
    expect(instructions).toContain('- coder: Writes code (expertise: python, review)');
    expect(instructions).toMatch(/- tester: I test\.(?!.*expertise)/);
    expect(instructions).toContain('limited to 3 level(s)');
  });

  it.each<[string, HierarchicalConfig, string]>([
    ['work apart', {}, "Workers cannot see each other's outputs"],
    ['talk through it', { workerCommunication: true }, 'Workers may only message you'],
    [
      'talk directly',
      { workerCommunication: true, routeThrough: 'direct' },
      'Workers may message each other directly',
    ],
  ])('should tell the supervisor that workers %s', async (_name, config, expected) => {
    await run(config);

    expect(coordinator.getLastCallFor('boss')?.context?.delegationInstructions).toContain(expected);
  });

  it('should collect results of workers that ran during the supervisor turn', async () => {
    await coordinator.runAgent('tester', 'an earlier run');
    coordinator.setAgentResponse('boss', async () => {
      await delegate('coder');
      return 'shipped';
    });

    const result = await run();

    expect([...result.agentResults].map(([name, r]) => [name, r.output])).toEqual([
      ['boss', 'shipped'],
      ['coder', 'code written'],
    ]);
  });

  it('should bind the delegation tools to its limits', async () => {
    const outcomes: unknown[] = [];
    coordinator.setAgentResponse('coder', async () => {
      outcomes.push(await delegate('tester', 'coder'));
      outcomes.push(await delegate('boss', 'coder'));
      return 'code';
    });
    coordinator.setAgentResponse('boss', async () => {
      outcomes.push(await delegate('coder'));
      return 'done';
    });

    await run({ maxDelegationDepth: 1, visibility: 'none' });

    expect(outcomes).toMatchObject([
      { success: false, error: 'Maximum delegation depth (1) reached' },
      { success: false, error: 'Tasks cannot be delegated to the supervisor' },
      { success: true, output: undefined },
    ]);
  });

  it('should start every run without the tasks of the last one', async () => {
    coordinator.setAgentResponse('boss', async () => {
      await delegate('coder');
      return 'done';
    });
    await run();
    expect(coordinator.blackboard.read('tasks')).toHaveLength(1);

    coordinator.setAgentResponse('boss', 'done');
    await run();

    expect(coordinator.blackboard.read('tasks')).toEqual([]);
    expect(coordinator.blackboard.read('workerResults')).toEqual({});
  });
});
