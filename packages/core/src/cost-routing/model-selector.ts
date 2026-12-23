import type { TaskRequirements, ModelRecommendation, CostRoutingConfig } from '@cogitator-ai/types';
import { getModelRegistry, modelTraits, type ModelInfo } from '@cogitator-ai/models';

type TaskComplexity = TaskRequirements['complexity'];

/** Tokens a run of a task of each complexity is expected to use, for cost estimates. */
export const TASK_TOKEN_ESTIMATES: Record<
  TaskComplexity,
  { inputTokens: number; outputTokens: number }
> = {
  simple: { inputTokens: 500, outputTokens: 200 },
  moderate: { inputTokens: 2000, outputTokens: 1000 },
  complex: { inputTokens: 8000, outputTokens: 4000 },
};

interface ScoredModel {
  model: ModelInfo;
  score: number;
  reasons: string[];
}

export class ModelSelector {
  private config: CostRoutingConfig;

  constructor(config: CostRoutingConfig) {
    this.config = config;
  }

  async selectModel(requirements: TaskRequirements): Promise<ModelRecommendation> {
    return (await this.rank(requirements)) ?? this.fallbackRecommendation();
  }

  /**
   * The best model for the task among the providers `isProviderAvailable`
   * accepts; undefined when none of them has a fitting model.
   */
  async selectAvailableModel(
    requirements: TaskRequirements,
    isProviderAvailable: (provider: string) => boolean
  ): Promise<ModelRecommendation | undefined> {
    return this.rank(requirements, isProviderAvailable);
  }

  private async rank(
    requirements: TaskRequirements,
    isProviderAvailable?: (provider: string) => boolean
  ): Promise<ModelRecommendation | undefined> {
    const registry = getModelRegistry();
    await registry.initialize();

    const candidates = registry
      .listModels({
        supportsTools: requirements.needsToolCalling ? true : undefined,
        supportsVision: requirements.needsVision ? true : undefined,
        minContextWindow: requirements.needsLongContext ? 32000 : undefined,
        excludeDeprecated: true,
      })
      .filter((model) => !isProviderAvailable || isProviderAvailable(model.provider))
      .filter((model) => !model.priceUnknown || this.isLocalModel(model));

    const scored = candidates
      .map((m) => this.scoreModel(m, requirements))
      .filter((s) => s.score >= (this.config.minCapabilityMatch ?? 0.3) * 100)
      .sort((a, b) => b.score - a.score);

    if (scored.length === 0) return undefined;

    if (this.config.preferLocal) {
      const local = scored.find((s) => this.isLocalModel(s.model));
      if (local && local.score >= scored[0].score * 0.8) {
        return this.toRecommendation(local, scored, requirements);
      }
    }

    return this.toRecommendation(scored[0], scored, requirements);
  }

  private scoreModel(model: ModelInfo, requirements: TaskRequirements): ScoredModel {
    let score = 100;
    const reasons: string[] = [];

    if (requirements.needsVision && !model.capabilities?.supportsVision) {
      return { model, score: 0, reasons: ['Does not support vision (required)'] };
    }

    if (requirements.needsToolCalling && !model.capabilities?.supportsTools) {
      return { model, score: 0, reasons: ['Does not support tool calling (required)'] };
    }

    if (requirements.needsLongContext && model.contextWindow < 32000) {
      score -= 30;
      reasons.push(`Limited context window (${model.contextWindow} tokens)`);
    } else if (model.contextWindow >= 100000) {
      score += 5;
      reasons.push('Large context window');
    }

    const isLocal = this.isLocalModel(model);
    if (isLocal) {
      score += 15;
      reasons.push('Local model (no API cost)');
    }

    if (!isLocal) {
      const avgCost = (model.pricing.input + model.pricing.output) / 2;
      if (requirements.costSensitivity === 'high') {
        if (avgCost > 10) {
          score -= 25;
          reasons.push('High cost model');
        } else if (avgCost < 1) {
          score += 10;
          reasons.push('Cost-effective');
        }
      } else if (requirements.costSensitivity === 'low' && avgCost > 10) {
        score += 5;
        reasons.push('Premium model (quality prioritized)');
      }
    }

    const { advanced: isAdvanced, fast: isFast, code: isCode } = modelTraits(model.id);
    if (requirements.needsReasoning === 'advanced') {
      if (isAdvanced) {
        score += 15;
        reasons.push('Strong reasoning capability');
      } else {
        score -= 20;
        reasons.push('May lack advanced reasoning');
      }
    } else if (requirements.needsReasoning === 'basic' && !isAdvanced) {
      score += 5;
      reasons.push('Appropriate for basic tasks');
    }

    if (requirements.needsSpeed === 'fast') {
      if (isFast || isLocal) {
        score += 10;
        reasons.push('Fast response time');
      } else {
        score -= 10;
        reasons.push('May be slower');
      }
    } else if (requirements.needsSpeed === 'slow-ok' && isAdvanced) {
      score += 5;
      reasons.push('Quality over speed');
    }

    if (requirements.domains?.includes('code')) {
      if (isCode) {
        score += 10;
        reasons.push('Strong coding capability');
      }
    }

    if (requirements.complexity === 'complex' && isAdvanced) {
      score += 10;
      reasons.push('Suitable for complex tasks');
    } else if (requirements.complexity === 'simple' && isFast) {
      score += 5;
      reasons.push('Efficient for simple tasks');
    }

    return {
      model,
      score: Math.max(0, score),
      reasons,
    };
  }

  private toRecommendation(
    scored: ScoredModel,
    allScored: ScoredModel[],
    requirements: TaskRequirements
  ): ModelRecommendation {
    const fallbacks = allScored
      .filter((s) => s.model.id !== scored.model.id)
      .slice(0, 3)
      .map((s) => s.model.id);

    return {
      modelId: scored.model.id,
      provider: scored.model.provider,
      score: scored.score,
      reasons: scored.reasons,
      estimatedCost: this.estimateCost(scored.model, requirements.complexity ?? 'moderate'),
      fallbacks,
    };
  }

  private estimateCost(model: ModelInfo, complexity: TaskComplexity): number {
    const estimate = TASK_TOKEN_ESTIMATES[complexity];
    const inputCost = (model.pricing.input * estimate.inputTokens) / 1_000_000;
    const outputCost = (model.pricing.output * estimate.outputTokens) / 1_000_000;

    return inputCost + outputCost;
  }

  private fallbackRecommendation(): ModelRecommendation {
    return {
      modelId: 'gpt-6-luna',
      provider: 'openai',
      score: 50,
      reasons: ['Fallback model - no suitable candidates found'],
      estimatedCost: 0.0005,
      fallbacks: ['claude-haiku-5-5', 'gemini-3.5-flash-lite'],
    };
  }

  private isLocalModel(model: ModelInfo): boolean {
    return model.provider === 'ollama' || model.provider === 'vllm';
  }
}
