import { nanoid } from 'nanoid';
import type {
  MetaReasoningConfig,
  MetaObservation,
  MetaAssessment,
  MetaAdaptation,
  MetaRecommendation,
  MetaTrigger,
  ReasoningMode,
  ReasoningModeConfig,
  Insight,
  LLMBackend,
} from '@cogitator-ai/types';
import { DEFAULT_META_REASONING_CONFIG } from '@cogitator-ai/types';
import {
  ObservationCollector,
  type ActionRecord,
  type ObservationContext,
} from './observation-collector';
import { StrategySelector } from './strategy-selector';
import { mergeModeProfiles, type MetaReasoningOverrides } from './config';
import {
  buildMetaAssessmentPrompt,
  parseMetaAssessmentResponse,
  META_REASONING_SYSTEM_PROMPT,
} from './prompts';

export { DEFAULT_META_REASONING_CONFIG };

const TRIGGER_ALIASES: Partial<Record<MetaTrigger, MetaTrigger>> = {
  confidence_drop: 'on_low_confidence',
  progress_stall: 'on_stagnation',
  tool_call_failed: 'on_failure',
  explicit_request: 'on_request',
};

function canonicalTrigger(trigger: MetaTrigger): MetaTrigger {
  return TRIGGER_ALIASES[trigger] ?? trigger;
}

export interface MetaReasonerOptions {
  llm: LLMBackend;
  model: string;
  config?: MetaReasoningOverrides;
}

export class MetaReasoner {
  private llm: LLMBackend;
  private model: string;
  private config: MetaReasoningConfig;
  private collector: ObservationCollector;
  private selector: StrategySelector;

  private assessments = new Map<string, MetaAssessment[]>();
  private adaptations = new Map<string, MetaAdaptation[]>();
  private currentMode = new Map<string, ReasoningMode>();
  private parameterOverrides = new Map<string, Partial<ReasoningModeConfig>>();
  private overridesBefore = new Map<string, Partial<ReasoningModeConfig>>();

  private lastAssessmentTime = new Map<string, number>();
  private lastAdaptationTime = new Map<string, number>();

  constructor(options: MetaReasonerOptions) {
    this.llm = options.llm;
    this.model = options.model;
    this.config = {
      ...DEFAULT_META_REASONING_CONFIG,
      ...options.config,
      modeProfiles: mergeModeProfiles(
        DEFAULT_META_REASONING_CONFIG.modeProfiles,
        options.config?.modeProfiles
      ),
    };

    this.collector = new ObservationCollector();
    this.selector = new StrategySelector({
      allowedModes: this.config.allowedModes,
      modeProfiles: this.config.modeProfiles,
    });
  }

  initializeRun(runId: string): ReasoningModeConfig {
    this.collector.initializeRun(runId);
    this.assessments.set(runId, []);
    this.adaptations.set(runId, []);
    this.currentMode.set(runId, this.config.defaultMode);
    this.parameterOverrides.delete(runId);

    return this.getModeConfig(this.config.defaultMode);
  }

  isTriggerEnabled(trigger: MetaTrigger): boolean {
    const canonical = canonicalTrigger(trigger);
    if (canonical === 'on_request') return true;
    return this.config.triggers.some((t) => canonicalTrigger(t) === canonical);
  }

  recordAction(runId: string, action: ActionRecord): void {
    this.collector.recordAction(runId, action);
  }

  recordConfidence(runId: string, confidence: number): void {
    this.collector.recordConfidence(runId, confidence);
  }

  shouldTrigger(
    runId: string,
    trigger: MetaTrigger,
    context: {
      iteration: number;
      confidence: number;
      progressDelta: number;
      stagnationCount: number;
    }
  ): boolean {
    if (!this.config.enabled) return false;
    if (!this.isTriggerEnabled(trigger)) return false;

    const lastAssessment = this.lastAssessmentTime.get(runId) ?? 0;
    if (Date.now() - lastAssessment < this.config.metaAssessmentCooldown) {
      return false;
    }

    const assessmentCount = this.assessments.get(runId)?.length ?? 0;
    if (assessmentCount >= this.config.maxMetaAssessments) {
      return false;
    }

    switch (trigger) {
      case 'iteration_complete':
        return (
          context.iteration > 0 && context.iteration % this.config.triggerAfterIterations === 0
        );

      case 'confidence_drop':
      case 'on_low_confidence':
        return context.confidence < this.config.triggerOnConfidenceDrop;

      case 'progress_stall':
      case 'on_stagnation':
        return context.stagnationCount >= this.config.triggerOnProgressStall;

      case 'periodic': {
        const elapsed = Date.now() - lastAssessment;
        return elapsed >= this.config.metaAssessmentCooldown * this.config.triggerAfterIterations;
      }

      case 'on_failure':
      case 'tool_call_failed':
        return true;

      case 'on_request':
      case 'explicit_request':
        return true;

      default:
        return false;
    }
  }

  observe(context: ObservationContext, insights: Insight[]): MetaObservation {
    return this.collector.collect(context, insights);
  }

  async assess(observation: MetaObservation): Promise<MetaAssessment> {
    const startTime = Date.now();
    const currentModeConfig = this.getModeConfig(observation.currentMode);

    const prompt = buildMetaAssessmentPrompt(observation, {
      allowedModes: this.config.allowedModes,
      currentModeConfig,
    });

    const response = await this.llm.chat({
      model: this.config.metaModel ?? this.model,
      messages: [
        { role: 'system', content: META_REASONING_SYSTEM_PROMPT },
        { role: 'user', content: prompt },
      ],
      temperature: 0.3,
      maxTokens: this.config.maxMetaTokens,
    });

    const parsed = parseMetaAssessmentResponse(response.content);
    const recommendation = this.buildRecommendation(parsed, observation);

    const assessment: MetaAssessment = {
      id: `meta_${nanoid(10)}`,
      observationId: `obs_${observation.runId}_${observation.iteration}`,
      timestamp: Date.now(),

      onTrack: parsed?.onTrack ?? observation.currentConfidence > 0.5,
      confidence: parsed?.confidence ?? 0.5,
      reasoning: parsed?.reasoning ?? 'Assessment unavailable',

      issues: parsed?.issues ?? [],
      opportunities: (parsed?.opportunities ?? []).map((o) => ({
        type: o.type,
        confidence: o.expectedImprovement,
        description: o.description,
      })),

      recommendation,

      requiresAdaptation: recommendation.action !== 'continue',

      assessmentDuration: Date.now() - startTime,
      assessmentCost: (response.usage?.outputTokens ?? 0) * 0.00001,
    };

    const runAssessments = this.assessments.get(observation.runId) ?? [];
    runAssessments.push(assessment);
    this.assessments.set(observation.runId, runAssessments);
    this.lastAssessmentTime.set(observation.runId, Date.now());

    return assessment;
  }

  private buildRecommendation(
    parsed: ReturnType<typeof parseMetaAssessmentResponse>,
    observation: MetaObservation
  ): MetaRecommendation {
    if (!parsed?.recommendation) {
      const suggestedMode = this.selector.suggestSwitch(observation);
      if (suggestedMode) {
        return {
          action: 'switch_mode',
          newMode: suggestedMode,
          confidence: 0.6,
          reasoning: 'Heuristic-based mode switch suggestion',
        };
      }
      return {
        action: 'continue',
        confidence: 0.5,
        reasoning: 'Default: continue current approach',
      };
    }

    return { ...parsed.recommendation };
  }

  async adapt(runId: string, assessment: MetaAssessment): Promise<MetaAdaptation | null> {
    const recommendation = assessment.recommendation;

    if (!recommendation || recommendation.action === 'continue') {
      return null;
    }

    if (recommendation.confidence < this.config.minConfidenceToAdapt) {
      return null;
    }

    const lastAdaptation = this.lastAdaptationTime.get(runId) ?? 0;
    if (Date.now() - lastAdaptation < this.config.adaptationCooldown) {
      return null;
    }

    const adaptationCount = (this.adaptations.get(runId) ?? []).filter(
      (a) => a.type !== 'rollback'
    ).length;
    if (adaptationCount >= this.config.maxAdaptations) {
      return null;
    }

    const currentMode = this.currentMode.get(runId) ?? this.config.defaultMode;
    const currentConfig = this.getCurrentConfig(runId);

    let newConfig: Partial<ReasoningModeConfig>;
    let adaptationType: MetaAdaptation['type'];
    let newMode = currentMode;
    const previousOverrides = this.parameterOverrides.get(runId);

    switch (recommendation.action) {
      case 'switch_mode': {
        const target = recommendation.newMode;
        if (!target || target === currentMode || !this.config.allowedModes.includes(target)) {
          return null;
        }
        newConfig = this.getModeConfig(target);
        adaptationType = 'mode_switch';
        newMode = target;
        this.currentMode.set(runId, target);
        this.parameterOverrides.delete(runId);
        break;
      }

      case 'adjust_parameters': {
        const changes = recommendation.parameterChanges;
        if (!changes) return null;
        const effective: Partial<ReasoningModeConfig> = {};
        if (
          changes.temperature !== undefined &&
          changes.temperature !== currentConfig.temperature
        ) {
          effective.temperature = changes.temperature;
        }
        if (changes.depth !== undefined && changes.depth !== currentConfig.depth) {
          effective.depth = changes.depth;
        }
        if (Object.keys(effective).length === 0) return null;
        newConfig = { ...currentConfig, ...effective };
        adaptationType = 'parameter_change';
        this.parameterOverrides.set(runId, { ...previousOverrides, ...effective });
        break;
      }

      case 'inject_context':
        if (!recommendation.contextAddition) return null;
        newConfig = { ...currentConfig };
        adaptationType = 'context_injection';
        break;

      default:
        return null;
    }

    const adaptation: MetaAdaptation = {
      id: `adapt_${nanoid(10)}`,
      assessmentId: assessment.id,
      timestamp: Date.now(),

      type: adaptationType,
      before: currentConfig,
      after: newConfig,
      previousMode: currentMode,
      newMode,
      reason: recommendation.reasoning || undefined,

      rollbackable: this.config.enableRollback,
      rollbackDeadline: this.config.enableRollback
        ? Date.now() + this.config.rollbackWindow
        : undefined,
    };

    if (previousOverrides) {
      this.overridesBefore.set(adaptation.id, previousOverrides);
    }

    const runAdaptations = this.adaptations.get(runId) ?? [];
    runAdaptations.push(adaptation);
    this.adaptations.set(runId, runAdaptations);
    this.lastAdaptationTime.set(runId, Date.now());

    return adaptation;
  }

  rollback(runId: string, adaptationId?: string): MetaAdaptation | null {
    const runAdaptations = this.adaptations.get(runId) ?? [];
    const target = adaptationId
      ? runAdaptations.find((a) => a.id === adaptationId)
      : [...runAdaptations].reverse().find((a) => a.type !== 'rollback');

    if (!target?.rollbackable) {
      return null;
    }

    if (target.rollbackDeadline && Date.now() > target.rollbackDeadline) {
      return null;
    }

    const rollback: MetaAdaptation = {
      id: `rollback_${nanoid(10)}`,
      assessmentId: target.assessmentId,
      timestamp: Date.now(),

      type: 'rollback',
      before: target.after,
      after: target.before,
      previousMode: target.newMode,
      newMode: target.previousMode,
      reason: `Rollback of ${target.id}`,
      isRollback: true,

      rollbackable: false,
    };

    if (target.type === 'mode_switch' || target.type === 'parameter_change') {
      const restoredMode = target.previousMode ?? target.before.mode;
      if (restoredMode) {
        this.currentMode.set(runId, restoredMode);
      }
      const restoredOverrides = this.overridesBefore.get(target.id);
      if (restoredOverrides) {
        this.parameterOverrides.set(runId, restoredOverrides);
      } else {
        this.parameterOverrides.delete(runId);
      }
    }

    target.rollbackable = false;
    this.overridesBefore.delete(target.id);
    runAdaptations.push(rollback);
    return rollback;
  }

  /** Notes how an adaptation went and returns the rollback, when it did not help and was undone. */
  recordOutcome(
    runId: string,
    adaptationId: string,
    outcome: { improved: boolean; progressDelta: number; confidenceDelta: number }
  ): MetaAdaptation | null {
    const runAdaptations = this.adaptations.get(runId) ?? [];
    const adaptation = runAdaptations.find((a) => a.id === adaptationId);

    if (adaptation) {
      adaptation.outcome = outcome;

      if (this.config.rollbackOnDecline && !outcome.improved && adaptation.rollbackable) {
        return this.rollback(runId, adaptationId);
      }
    }
    return null;
  }

  getCurrentConfig(runId: string): ReasoningModeConfig {
    const mode = this.currentMode.get(runId) ?? this.config.defaultMode;
    return { ...this.getModeConfig(mode), ...this.parameterOverrides.get(runId) };
  }

  getCurrentMode(runId: string): ReasoningMode {
    return this.currentMode.get(runId) ?? this.config.defaultMode;
  }

  getModeConfig(mode: ReasoningMode): ReasoningModeConfig {
    return this.config.modeProfiles[mode] ?? this.config.modeProfiles[this.config.defaultMode];
  }

  getRunStats(runId: string): {
    observations: number;
    assessments: number;
    adaptations: number;
    currentMode: ReasoningMode;
    successfulAdaptations: number;
  } {
    const runAdaptations = this.adaptations.get(runId) ?? [];

    return {
      observations: this.collector.getObservations(runId).length,
      assessments: this.assessments.get(runId)?.length ?? 0,
      adaptations: runAdaptations.length,
      currentMode: this.currentMode.get(runId) ?? this.config.defaultMode,
      successfulAdaptations: runAdaptations.filter((a) => a.outcome?.improved).length,
    };
  }

  cleanupRun(runId: string): void {
    this.collector.cleanupRun(runId);
    this.selector.cleanupRun(runId);
    this.assessments.delete(runId);
    this.currentMode.delete(runId);
    this.parameterOverrides.delete(runId);
    this.lastAssessmentTime.delete(runId);
    this.lastAdaptationTime.delete(runId);
    for (const adaptation of this.adaptations.get(runId) ?? []) {
      this.overridesBefore.delete(adaptation.id);
    }
    this.adaptations.delete(runId);
  }
}
