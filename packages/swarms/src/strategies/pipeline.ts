/**
 * Pipeline strategy - Sequential stages with optional gates
 */

import type {
  SwarmRunOptions,
  StrategyResult,
  PipelineConfig,
  PipelineStage,
  PipelineContext,
  RunResult,
  SwarmCoordinatorInterface,
  SwarmConfig,
} from '@cogitator-ai/types';
import { BaseStrategy } from './base.js';

/**
 * Pipeline configuration of a swarm. Stages come from `pipeline.stages` or the top-level
 * `stages`; the rest (`gates`, `stageInput`) from `pipeline`.
 */
export function resolvePipelineConfig(config: SwarmConfig): PipelineConfig {
  const nested = config.pipeline?.stages ?? [];
  const topLevel = config.stages ?? [];

  if (nested.length > 0 && topLevel.length > 0 && !sameStageNames(nested, topLevel)) {
    throw new Error(
      "Pipeline stages are configured twice with different stages: use either 'stages' or 'pipeline.stages'"
    );
  }

  return { ...config.pipeline, stages: nested.length > 0 ? nested : topLevel };
}

function sameStageNames(a: readonly PipelineStage[], b: readonly PipelineStage[]): boolean {
  return a.length === b.length && a.every((stage, index) => stage.name === b[index].name);
}

export class PipelineStrategy extends BaseStrategy {
  private config: PipelineConfig;
  private retryCounts = new Map<string, number>();

  constructor(coordinator: SwarmCoordinatorInterface, config: PipelineConfig) {
    super(coordinator);
    this.config = config;

    if (!config.stages || config.stages.length === 0) {
      throw new Error('Pipeline strategy requires at least one stage');
    }
  }

  async execute(options: SwarmRunOptions): Promise<StrategyResult> {
    const agentResults = new Map<string, RunResult>();
    const stageOutputs = new Map<string, unknown>();
    this.retryCounts.clear();

    this.coordinator.blackboard.write(
      'pipeline',
      {
        stages: this.config.stages.map((s) => s.name),
        currentStage: 0,
        completed: [],
        failed: [],
      },
      'system'
    );

    let currentInput: unknown = options.input;
    let stageIndex = 0;
    let gotoJumps = 0;
    const maxGotoJumps = this.config.stages.length * 3;

    while (stageIndex < this.config.stages.length) {
      const stage = this.config.stages[stageIndex];

      this.coordinator.events.emit('pipeline:stage', {
        index: stageIndex,
        name: stage.name,
        total: this.config.stages.length,
      });

      const pipelineState = this.coordinator.blackboard.read<{
        completed: string[];
        failed: string[];
      }>('pipeline');
      this.coordinator.blackboard.write(
        'pipeline',
        {
          ...pipelineState,
          currentStage: stageIndex,
          currentStageName: stage.name,
        },
        'system'
      );

      const pipelineContext: PipelineContext = {
        input: options.input,
        stageIndex,
        stageName: stage.name,
        previousOutputs: stageOutputs,
      };

      const stageInput = this.config.stageInput
        ? this.config.stageInput(currentInput, stage, pipelineContext)
        : this.buildDefaultStageInput(currentInput, stage, pipelineContext);

      const stageContext = {
        ...options.context,
        pipelineContext: {
          stageIndex,
          stageName: stage.name,
          totalStages: this.config.stages.length,
          isFirstStage: stageIndex === 0,
          isLastStage: stageIndex === this.config.stages.length - 1,
          previousOutputs: Object.fromEntries(stageOutputs),
        },
        stageInstructions: this.buildStageInstructions(stage, stageIndex),
      };

      const result = await this.coordinator.runAgent(
        stage.agent.name,
        String(stageInput),
        stageContext
      );
      agentResults.set(stage.name, result);
      stageOutputs.set(stage.name, result.output);
      currentInput = result.output;

      const updatedState = this.coordinator.blackboard.read<{
        completed: string[];
        failed: string[];
      }>('pipeline');
      this.coordinator.blackboard.write(
        'pipeline',
        { ...updatedState, completed: [...updatedState.completed, stage.name] },
        'system'
      );

      if (stage.gate) {
        const gateResult = await this.checkGate(stage, result, stageIndex, agentResults, options);

        if (gateResult.action === 'abort') {
          throw new Error(`Pipeline aborted at gate '${stage.name}': ${gateResult.reason}`);
        }

        if (gateResult.action === 'retry-previous') {
          const state = this.coordinator.blackboard.read<{
            completed: string[];
            failed: string[];
          }>('pipeline');
          this.coordinator.blackboard.write(
            'pipeline',
            {
              ...state,
              failed: [...state.failed, stage.name],
              completed: state.completed.filter((s) => s !== stage.name),
            },
            'system'
          );

          stageIndex = Math.max(0, stageIndex - 1);
          const inputStageIndex = stageIndex - 1;
          currentInput =
            inputStageIndex >= 0
              ? (stageOutputs.get(this.config.stages[inputStageIndex].name) ?? options.input)
              : options.input;
          continue;
        }

        if (gateResult.action === 'goto' && gateResult.targetStage !== undefined) {
          gotoJumps++;
          if (gotoJumps > maxGotoJumps) {
            throw new Error(
              `Pipeline aborted: exceeded max goto jumps (${maxGotoJumps}), possible cycle detected`
            );
          }
          stageIndex = gateResult.targetStage;
          continue;
        }
      }

      this.coordinator.events.emit('pipeline:stage:complete', {
        index: stageIndex,
        name: stage.name,
      });

      stageIndex++;
    }

    const lastStageName = this.config.stages[this.config.stages.length - 1].name;
    const finalOutput = String(stageOutputs.get(lastStageName) ?? '');

    return {
      output: finalOutput,
      agentResults,
      pipelineOutputs: stageOutputs,
    };
  }

  private buildDefaultStageInput(
    prevOutput: unknown,
    stage: PipelineStage,
    context: PipelineContext
  ): string {
    if (context.stageIndex === 0) {
      return prevOutput === context.input
        ? String(prevOutput)
        : `${context.input}\n\nThe pipeline came back to this stage with this output:\n${prevOutput}`;
    }

    return `Previous stage output:\n${prevOutput}\n\nYour task as the ${stage.name} stage: Process and transform this input according to your role.`;
  }

  private buildStageInstructions(stage: PipelineStage, stageIndex: number): string {
    const isGate = stage.gate
      ? '\nThis stage acts as a QUALITY GATE. Your output will be validated before proceeding.'
      : '';

    return `
You are the "${stage.name}" stage in a processing pipeline.
Stage ${stageIndex + 1} of ${this.config.stages.length}.
${isGate}

Process the input according to your configured role and pass your output to the next stage.
Ensure your output is well-structured and ready for the next stage to consume.
`.trim();
  }

  private async checkGate(
    stage: PipelineStage,
    result: RunResult,
    _stageIndex: number,
    _agentResults: Map<string, RunResult>,
    _options: SwarmRunOptions
  ): Promise<{
    action: 'pass' | 'retry-previous' | 'abort' | 'skip' | 'goto';
    targetStage?: number;
    reason?: string;
  }> {
    const gateConfig = this.config.gates?.[stage.name];

    if (!gateConfig) {
      this.coordinator.events.emit('pipeline:gate:pass', { stage: stage.name });
      return { action: 'pass' };
    }

    let passed: boolean;
    try {
      passed = gateConfig.condition(result.output);
    } catch {
      passed = false;
    }

    if (passed) {
      this.coordinator.events.emit('pipeline:gate:pass', { stage: stage.name });
      return { action: 'pass' };
    }

    this.coordinator.events.emit('pipeline:gate:fail', {
      stage: stage.name,
      reason: 'Gate condition failed',
    });

    const onFail = gateConfig.onFail;

    if (onFail === 'abort') {
      return { action: 'abort', reason: 'Gate condition failed' };
    }

    if (onFail === 'skip') {
      return { action: 'skip', reason: 'Gate condition failed, skipping' };
    }

    if (onFail === 'retry-previous') {
      const retryCount = this.getRetryCount(stage.name);
      if (retryCount >= gateConfig.maxRetries) {
        return { action: 'abort', reason: `Max retries (${gateConfig.maxRetries}) exceeded` };
      }
      this.incrementRetryCount(stage.name);
      return { action: 'retry-previous' };
    }

    if (onFail.startsWith('goto:')) {
      const targetStageName = onFail.slice(5);
      const targetIndex = this.config.stages.findIndex((s) => s.name === targetStageName);
      if (targetIndex >= 0) {
        return { action: 'goto', targetStage: targetIndex };
      }
      return { action: 'abort', reason: `Target stage '${targetStageName}' not found` };
    }

    return { action: 'pass' };
  }

  private getRetryCount(stageName: string): number {
    return this.retryCounts.get(stageName) ?? 0;
  }

  private incrementRetryCount(stageName: string): void {
    this.retryCounts.set(stageName, this.getRetryCount(stageName) + 1);
  }
}
