import type {
  InstructionVersion,
  InstructionVersionStore,
  InstructionSource,
} from '@cogitator-ai/types';

export interface RollbackManagerConfig {
  store: InstructionVersionStore;
  maxVersionsToKeep?: number;
}

export interface RollbackResult {
  success: boolean;
  previousVersion: InstructionVersion | null;
  newVersion: InstructionVersion | null;
  message: string;
}

export class RollbackManager {
  private store: InstructionVersionStore;
  private maxVersionsToKeep: number;
  private recording = new Map<string, Promise<void>>();

  constructor(config: RollbackManagerConfig) {
    this.store = config.store;
    this.maxVersionsToKeep = config.maxVersionsToKeep ?? 20;
  }

  async getCurrentVersion(agentId: string): Promise<InstructionVersion | null> {
    return this.store.getCurrent(agentId);
  }

  async getVersionHistory(agentId: string, limit?: number): Promise<InstructionVersion[]> {
    return this.store.getHistory(agentId, limit ?? this.maxVersionsToKeep);
  }

  async getVersion(versionId: string): Promise<InstructionVersion | null> {
    return this.store.get(versionId);
  }

  async deployVersion(
    agentId: string,
    instructions: string,
    source: InstructionSource,
    sourceId?: string
  ): Promise<InstructionVersion> {
    const current = await this.store.getCurrent(agentId);

    const nextVersion = current ? current.version + 1 : 1;

    const newVersion = await this.store.save({
      agentId,
      version: nextVersion,
      instructions,
      source,
      sourceId,
      deployedAt: new Date(),
      metrics: {
        runCount: 0,
        avgScore: 0,
        successRate: 0,
        avgLatency: 0,
        totalCost: 0,
      },
      parentVersionId: current?.id,
    });

    if (current) {
      await this.store.retire(current.id);
    }

    await this.pruneOldVersions(agentId);

    return newVersion;
  }

  async rollbackTo(agentId: string, targetVersionId: string): Promise<RollbackResult> {
    const current = await this.store.getCurrent(agentId);
    const targetVersion = await this.store.get(targetVersionId);

    if (!current) {
      return {
        success: false,
        previousVersion: null,
        newVersion: null,
        message: 'No current version found',
      };
    }

    if (!targetVersion) {
      return {
        success: false,
        previousVersion: current,
        newVersion: null,
        message: `Target version ${targetVersionId} not found`,
      };
    }

    if (targetVersion.agentId !== agentId) {
      return {
        success: false,
        previousVersion: current,
        newVersion: null,
        message: 'Target version belongs to a different agent',
      };
    }

    const newVersion = await this.deployVersion(
      agentId,
      targetVersion.instructions,
      'rollback',
      targetVersion.id
    );

    return {
      success: true,
      previousVersion: current,
      newVersion,
      message: `Successfully rolled back from v${current.version} to v${newVersion.version} (based on v${targetVersion.version})`,
    };
  }

  /**
   * Goes back to the instructions deployed before the current ones. A rollback stands for the
   * version it brought back, so rolling back again goes one version further into the past
   */
  async rollbackToPrevious(agentId: string): Promise<RollbackResult> {
    const history = await this.store.getHistory(agentId, this.maxVersionsToKeep);
    const current = history[0];
    const deployed = current && (await this.broughtBack(current));
    const previous =
      deployed && (await this.versionBefore(deployed, history.slice(history.indexOf(current) + 1)));

    if (!previous) {
      return {
        success: false,
        previousVersion: current ?? null,
        newVersion: null,
        message: 'No previous version available for rollback',
      };
    }

    return this.rollbackTo(agentId, previous.id);
  }

  /** The version whose instructions `version` runs: its own, or the one it rolled back to */
  private async broughtBack(version: InstructionVersion): Promise<InstructionVersion> {
    let found = version;
    while (found.source === 'rollback' && found.sourceId) {
      const target = await this.store.get(found.sourceId);
      if (!target || target.version >= found.version) break;
      found = target;
    }
    return found;
  }

  private async versionBefore(
    version: InstructionVersion,
    history: InstructionVersion[]
  ): Promise<InstructionVersion | undefined> {
    const parent = version.parentVersionId
      ? await this.store.get(version.parentVersionId)
      : undefined;
    return parent ?? history.find((older) => older.version < version.version);
  }

  /** Counts a run of the current version. Runs that end together are counted one after another */
  recordMetrics(
    agentId: string,
    score: number,
    latency: number,
    cost: number,
    success: boolean
  ): Promise<void> {
    const before = this.recording.get(agentId) ?? Promise.resolve();
    const recorded = before.then(() => this.addRun(agentId, score, latency, cost, success));
    const settled = recorded
      .catch(() => undefined)
      .then(() => {
        if (this.recording.get(agentId) === settled) this.recording.delete(agentId);
      });
    this.recording.set(agentId, settled);
    return recorded;
  }

  private async addRun(
    agentId: string,
    score: number,
    latency: number,
    cost: number,
    success: boolean
  ): Promise<void> {
    const current = await this.store.getCurrent(agentId);
    if (!current) return;

    const runCount = current.metrics.runCount + 1;
    const successCount = current.metrics.successRate * current.metrics.runCount + (success ? 1 : 0);
    const newSuccessRate = successCount / runCount;

    const totalScore = current.metrics.avgScore * current.metrics.runCount + score;
    const newAvgScore = totalScore / runCount;

    const totalLatency = current.metrics.avgLatency * current.metrics.runCount + latency;
    const newAvgLatency = totalLatency / runCount;

    const newTotalCost = current.metrics.totalCost + cost;

    await this.store.updateMetrics(current.id, {
      runCount,
      avgScore: newAvgScore,
      successRate: newSuccessRate,
      avgLatency: newAvgLatency,
      totalCost: newTotalCost,
    });
  }

  async compareVersions(
    versionId1: string,
    versionId2: string
  ): Promise<{
    v1: InstructionVersion;
    v2: InstructionVersion;
    comparison: {
      scoreDiff: number;
      latencyDiff: number;
      successRateDiff: number;
      recommendation: string;
    };
  } | null> {
    const v1 = await this.store.get(versionId1);
    const v2 = await this.store.get(versionId2);

    if (!v1 || !v2) {
      return null;
    }

    const scoreDiff = v2.metrics.avgScore - v1.metrics.avgScore;
    const latencyDiff = v2.metrics.avgLatency - v1.metrics.avgLatency;
    const successRateDiff = v2.metrics.successRate - v1.metrics.successRate;

    let recommendation: string;

    if (v1.metrics.runCount < 10 || v2.metrics.runCount < 10) {
      recommendation = 'Insufficient data for meaningful comparison';
    } else if (scoreDiff > 0.05 && successRateDiff >= 0) {
      recommendation = `v${v2.version} performs better with ${(scoreDiff * 100).toFixed(1)}% higher score`;
    } else if (scoreDiff < -0.05 && successRateDiff <= 0) {
      recommendation = `v${v1.version} performs better with ${(-scoreDiff * 100).toFixed(1)}% higher score`;
    } else if (latencyDiff < 0 && Math.abs(scoreDiff) < 0.02) {
      recommendation = `v${v2.version} is faster with similar quality`;
    } else if (latencyDiff > 0 && Math.abs(scoreDiff) < 0.02) {
      recommendation = `v${v1.version} is faster with similar quality`;
    } else {
      recommendation = 'Performance is comparable between versions';
    }

    return {
      v1,
      v2,
      comparison: {
        scoreDiff,
        latencyDiff,
        successRateDiff,
        recommendation,
      },
    };
  }

  async findBestVersion(agentId: string): Promise<InstructionVersion | null> {
    const history = await this.store.getHistory(agentId, this.maxVersionsToKeep);

    if (history.length === 0) {
      return null;
    }

    const versionsWithEnoughData = history.filter((v) => v.metrics.runCount >= 10);

    if (versionsWithEnoughData.length === 0) {
      return history[0];
    }

    return versionsWithEnoughData.reduce((best, current) => {
      const currentWeightedScore = current.metrics.avgScore * current.metrics.successRate;
      const bestWeightedScore = best.metrics.avgScore * best.metrics.successRate;
      return currentWeightedScore > bestWeightedScore ? current : best;
    });
  }

  private async pruneOldVersions(agentId: string): Promise<void> {
    const history = await this.store.getHistory(agentId, this.maxVersionsToKeep + 10);

    if (history.length <= this.maxVersionsToKeep) {
      return;
    }

    const toRetire = history.slice(this.maxVersionsToKeep);
    for (const version of toRetire) {
      if (!version.retiredAt) {
        await this.store.retire(version.id);
      }
    }
  }
}
