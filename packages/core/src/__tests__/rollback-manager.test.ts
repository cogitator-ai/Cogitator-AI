import { beforeEach, describe, expect, it } from 'vitest';
import type { InstructionVersionMetrics } from '@cogitator-ai/types';
import { InMemoryInstructionVersionStore } from '../learning/prompt-stores';
import { RollbackManager } from '../learning/rollback-manager';

describe('RollbackManager', () => {
  let store: InMemoryInstructionVersionStore;
  let manager: RollbackManager;

  beforeEach(() => {
    store = new InMemoryInstructionVersionStore();
    manager = new RollbackManager({ store, maxVersionsToKeep: 3 });
  });

  const measured = async (
    instructions: string,
    metrics: Partial<InstructionVersionMetrics> = {}
  ) => {
    const version = await manager.deployVersion('a1', instructions, 'manual');
    await store.updateMetrics(version.id, { runCount: 10, ...metrics });
    return version;
  };
  const current = async (agentId = 'a1') => {
    const version = await manager.getCurrentVersion(agentId);
    return version && [version.version, version.instructions];
  };

  it('numbers the versions of each agent and retires the one before', async () => {
    const first = await manager.deployVersion('a1', 'one', 'manual');
    const second = await manager.deployVersion('a1', 'two', 'optimization', 'opt_1');
    await manager.deployVersion('a2', 'other', 'manual');

    expect(second).toMatchObject({
      version: 2,
      source: 'optimization',
      sourceId: 'opt_1',
      parentVersionId: first.id,
      metrics: { runCount: 0, totalCost: 0 },
    });
    expect(await current()).toEqual([2, 'two']);
    expect(await current('a2')).toEqual([1, 'other']);
    expect((await manager.getVersion(first.id))?.retiredAt).toBeInstanceOf(Date);
    expect((await manager.getVersion(second.id))?.retiredAt).toBeUndefined();
  });

  it('goes back to a version by deploying its instructions again', async () => {
    const first = await manager.deployVersion('a1', 'one', 'manual');
    await manager.deployVersion('a1', 'two', 'manual');
    await manager.deployVersion('a1', 'three', 'manual');

    const result = await manager.rollbackTo('a1', first.id);

    expect(result).toMatchObject({
      success: true,
      previousVersion: { version: 3 },
      newVersion: { version: 4, instructions: 'one', source: 'rollback', sourceId: first.id },
    });
    expect(await current()).toEqual([4, 'one']);
  });

  it('goes back one version', async () => {
    await manager.deployVersion('a1', 'one', 'manual');
    await manager.deployVersion('a1', 'two', 'manual');
    await manager.deployVersion('a1', 'three', 'manual');

    expect((await manager.rollbackToPrevious('a1')).success).toBe(true);

    expect(await current()).toEqual([4, 'two']);
  });

  it('goes further back each time, whatever was rolled back before', async () => {
    for (const text of ['one', 'two', 'three']) await manager.deployVersion('a1', text, 'manual');

    await manager.rollbackToPrevious('a1');
    await manager.rollbackToPrevious('a1');
    expect(await current()).toEqual([5, 'one']);
    expect((await manager.rollbackToPrevious('a1')).success).toBe(false);
    expect(await current()).toEqual([5, 'one']);

    await manager.deployVersion('a1', 'new', 'manual');
    await manager.rollbackToPrevious('a1');
    expect(await current()).toEqual([7, 'one']);
  });

  it('keeps the current version when the new one cannot be saved', async () => {
    await manager.deployVersion('a1', 'one', 'manual');
    store.save = async () => {
      throw new Error('disk full');
    };

    await expect(manager.deployVersion('a1', 'two', 'manual')).rejects.toThrow('disk full');

    expect(await current()).toEqual([1, 'one']);
  });

  it('counts runs that end together, and goes on after one it could not count', async () => {
    const version = await manager.deployVersion('a1', 'one', 'manual');
    const update = store.updateMetrics.bind(store);
    let failing = true;
    store.updateMetrics = async (id, metrics) => {
      if (!failing) return update(id, metrics);
      failing = false;
      throw new Error('disk full');
    };

    const counted = await Promise.allSettled(
      [1, 0.5, 0.5, 1].map((score) => manager.recordMetrics('a1', score, 1, 2, true))
    );

    expect(counted.map((each) => each.status)).toEqual([
      'rejected',
      'fulfilled',
      'fulfilled',
      'fulfilled',
    ]);
    expect((await manager.getVersion(version.id))?.metrics).toMatchObject({
      runCount: 3,
      totalCost: 6,
      avgScore: expect.closeTo(2 / 3),
    });
  });

  it('refuses a version that is unknown or of another agent and stays where it is', async () => {
    const foreign = await manager.deployVersion('a2', 'other', 'manual');
    expect(await manager.rollbackTo('a1', foreign.id)).toMatchObject({
      success: false,
      message: 'No current version found',
    });
    await manager.deployVersion('a1', 'one', 'manual');

    expect(await manager.rollbackTo('a1', 'gone')).toMatchObject({
      success: false,
      newVersion: null,
      message: 'Target version gone not found',
    });
    expect(await manager.rollbackTo('a1', foreign.id)).toMatchObject({
      success: false,
      newVersion: null,
      message: 'Target version belongs to a different agent',
    });
    expect(await manager.rollbackToPrevious('a1')).toMatchObject({
      success: false,
      previousVersion: { instructions: 'one' },
    });
    expect((await manager.rollbackToPrevious('a3')).previousVersion).toBeNull();
    expect(await current()).toEqual([1, 'one']);
  });

  it('averages the runs of the current version only', async () => {
    const first = await manager.deployVersion('a1', 'one', 'manual');
    await manager.recordMetrics('a1', 0.9, 100, 0.01, true);
    await manager.recordMetrics('a1', 0.6, 200, 0.02, false);
    await manager.recordMetrics('a1', 0.6, 300, 0.03, true);
    const second = await manager.deployVersion('a1', 'two', 'manual');
    await manager.recordMetrics('a1', 0.1, 1, 1, false);
    await manager.recordMetrics('a3', 1, 1, 1, true);

    expect((await manager.getVersion(first.id))?.metrics).toEqual({
      runCount: 3,
      avgScore: expect.closeTo(0.7),
      successRate: expect.closeTo(2 / 3),
      avgLatency: expect.closeTo(200),
      totalCost: expect.closeTo(0.06),
    });
    expect((await manager.getVersion(second.id))?.metrics).toMatchObject({
      runCount: 1,
      avgScore: 0.1,
      successRate: 0,
    });
  });

  it('shows the latest versions, as many as it is set to', async () => {
    for (const text of ['one', 'two', 'three', 'four']) {
      await manager.deployVersion('a1', text, 'manual');
    }
    const versions = async (limit?: number) =>
      (await manager.getVersionHistory('a1', limit)).map((version) => version.instructions);

    expect(await versions()).toEqual(['four', 'three', 'two']);
    expect(await versions(10)).toEqual(['four', 'three', 'two', 'one']);
  });

  const same = { avgScore: 0.8, successRate: 0.9, avgLatency: 200 };
  it.each<[string, Partial<InstructionVersionMetrics>, Partial<InstructionVersionMetrics>, string]>(
    [
      ['a better one', same, { ...same, avgScore: 0.9 }, 'v2 performs better with 10.0% higher'],
      ['a worse one', same, { ...same, avgScore: 0.7 }, 'v1 performs better with 10.0% higher'],
      [
        'a better one that fails more',
        same,
        { ...same, avgScore: 0.9, successRate: 0.8 },
        'comparable',
      ],
      ['a slightly better one', same, { ...same, avgScore: 0.84 }, 'comparable'],
      ['a faster one', same, { ...same, avgLatency: 100 }, 'v2 is faster'],
      ['a slower one', same, { ...same, avgLatency: 300 }, 'v1 is faster'],
      ['one with too few runs', same, { ...same, avgScore: 1, runCount: 9 }, 'Insufficient data'],
    ]
  )('compares a version with %s', async (_, first, second, recommendation) => {
    const [v1, v2] = [await measured('one', first), await measured('two', second)];

    const compared = await manager.compareVersions(v1.id, v2.id);

    expect(compared?.comparison.recommendation).toContain(recommendation);
    expect(compared?.comparison.scoreDiff).toBeCloseTo(
      (second.avgScore ?? 0) - (first.avgScore ?? 0)
    );
    expect(await manager.compareVersions(v1.id, 'gone')).toBeNull();
  });

  it('finds the best version by score and success among those with enough runs', async () => {
    expect(await manager.findBestVersion('a1')).toBeNull();
    await measured('unproven', { runCount: 9, avgScore: 1, successRate: 1 });
    await measured('young', { runCount: 1, avgScore: 0.1, successRate: 0.1 });
    expect((await manager.findBestVersion('a1'))?.instructions).toBe('young');

    await measured('fails often', { avgScore: 0.9, successRate: 0.5 });
    await measured('steady', { avgScore: 0.7, successRate: 0.9 });
    await measured('weak', { avgScore: 0.5, successRate: 1 });
    expect((await manager.findBestVersion('a1'))?.instructions).toBe('steady');
  });
});
