import { modelTraits } from '@cogitator-ai/models';
import type { DiscoveredModel, RoleRequirements } from '@cogitator-ai/types';

export interface ScoredModel {
  model: DiscoveredModel;
  score: number;
  reasons: string[];
}

export class ModelScorer {
  score(model: DiscoveredModel, requirements: RoleRequirements): ScoredModel {
    let score = 100;
    const reasons: string[] = [];

    if (requirements.needsVision && !model.capabilities.supportsVision) {
      return { model, score: 0, reasons: ['Does not support vision (required)'] };
    }

    if (requirements.needsToolCalling && !model.capabilities.supportsTools) {
      return { model, score: 0, reasons: ['Does not support tool calling (required)'] };
    }

    if (requirements.needsLongContext && model.contextWindow < 32000) {
      score -= 30;
      reasons.push(`Limited context window (${model.contextWindow} tokens)`);
    } else if (model.contextWindow >= 100000) {
      score += 5;
      reasons.push('Large context window');
    }

    if (model.isLocal) {
      score += 15;
      reasons.push('Local model (no API cost)');
    }

    if (!model.isLocal) {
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
      if (isFast || model.isLocal) {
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

    if (requirements.role === 'supervisor' && isAdvanced) {
      score += 10;
      reasons.push('Good for supervisory role');
    } else if (requirements.role === 'worker' && model.isLocal) {
      score += 5;
      reasons.push('Cost-effective for worker role');
    }

    return {
      model,
      score: Math.min(100, Math.max(0, score)),
      reasons,
    };
  }

  scoreAll(models: DiscoveredModel[], requirements: RoleRequirements): ScoredModel[] {
    return models
      .map((model) => this.score(model, requirements))
      .filter((s) => s.score > 0)
      .sort((a, b) => b.score - a.score);
  }
}
