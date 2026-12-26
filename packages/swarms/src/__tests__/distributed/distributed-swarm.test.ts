import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { SwarmConfig } from '@cogitator-ai/types';
import type { SwarmAgentJobPayload } from '../../distributed/distributed-coordinator';
import { Swarm } from '../../swarm';
import { createMockAgent, createMockCogitator } from '../strategies/__mocks__/mock-helpers';
import { FakeRedisServer } from './__mocks__/fake-redis';

const redis = vi.hoisted(() => ({ server: undefined as unknown }));

vi.mock('ioredis', async () => {
  const { FakeRedis } = await import('./__mocks__/fake-redis');
  class Redis extends FakeRedis {
    constructor() {
      super(redis.server as FakeRedisServer);
    }
  }
  return { Redis, Cluster: class Cluster extends Redis {} };
});

describe('a distributed Swarm', () => {
  let server: FakeRedisServer;
  let jobs: SwarmAgentJobPayload[];

  beforeEach(() => {
    redis.server = server = new FakeRedisServer();
    jobs = [];
    server.onPush = (key, raw) => {
      if (!key.includes(':jobs:')) return;
      const job = JSON.parse(raw) as SwarmAgentJobPayload;
      jobs.push(job);
      server.publish(
        job.stateKeys.results,
        JSON.stringify({
          jobId: job.jobId,
          swarmId: job.swarmId,
          agentName: job.agentName,
          output: 'done elsewhere',
          toolCalls: [],
          tokenUsage: { prompt: 1, completion: 1, total: 2 },
        })
      );
    };
  });

  const { cogitator, run } = createMockCogitator();
  const config: SwarmConfig = {
    name: 'remote',
    strategy: 'round-robin',
    agents: [createMockAgent('worker')],
    distributed: { enabled: true },
  };

  const openClients = () => server.clients.filter((client) => client.status !== 'end');

  it('runs its agents on the workers and closes every connection', async () => {
    const swarm = new Swarm(cogitator, config);

    const result = await swarm.run({ input: 'go', threadId: 't', saveHistory: false });

    expect(result.output).toBe('done elsewhere');
    expect(jobs).toMatchObject([
      {
        agentName: 'worker',
        input: 'go',
        runOptions: { threadId: 't:worker', saveHistory: false },
      },
    ]);
    expect(run).not.toHaveBeenCalled();
    expect(openClients()).not.toEqual([]);

    await swarm.close();
    expect(openClients()).toEqual([]);
  });

  it('closes the connections of the swarm it was before the models were assigned', async () => {
    const swarm = new Swarm(cogitator, config, { enabledProviders: [], preferLocal: false });
    const before = [...server.clients];

    await swarm.run({ input: 'go' });

    expect(before.length).toBeGreaterThan(0);
    expect(before.every((client) => client.status === 'end')).toBe(true);
    await swarm.close();
    expect(openClients()).toEqual([]);
  });
});
