import type {
  ExecutionTrace,
  TraceStore,
  InsightStore,
  Insight,
  InstructionGap,
  InstructionOptimizationResult,
  LLMBackend,
} from '@cogitator-ai/types';
import {
  buildFailureAnalysisPrompt,
  buildInstructionCandidatePrompt,
  buildInstructionEvaluationPrompt,
  buildInstructionRefinementPrompt,
  parseFailureAnalysisResponse,
  parseInstructionCandidatesResponse,
  parseInstructionEvaluationResponse,
  type InstructionEvaluation,
  parseInstructionRefinementResponse,
} from './prompts';

export interface InstructionOptimizerOptions {
  llm: LLMBackend;
  model: string;
  traceStore: TraceStore;
  insightStore?: InsightStore;
  candidateCount?: number;
  refinementRounds?: number;
}

type Evaluation = Pick<InstructionEvaluation, 'score' | 'weaknesses'>;

export class InstructionOptimizer {
  private llm: LLMBackend;
  private model: string;
  private traceStore: TraceStore;
  private insightStore?: InsightStore;
  private candidateCount: number;
  private refinementRounds: number;

  constructor(options: InstructionOptimizerOptions) {
    this.llm = options.llm;
    this.model = options.model;
    this.traceStore = options.traceStore;
    this.insightStore = options.insightStore;
    this.candidateCount = options.candidateCount ?? 3;
    this.refinementRounds = options.refinementRounds ?? 1;
  }

  async optimize(
    agentId: string,
    currentInstructions: string,
    options?: {
      traces?: ExecutionTrace[];
      maxTraces?: number;
      minScoreToConsider?: number;
    }
  ): Promise<InstructionOptimizationResult> {
    const traces = options?.traces ?? (await this.traceStore.getAll(agentId));
    const maxTraces = options?.maxTraces ?? 20;
    const relevantTraces = traces.slice(0, maxTraces);

    if (relevantTraces.length === 0) {
      return {
        originalInstructions: currentInstructions,
        optimizedInstructions: currentInstructions,
        improvement: 0,
        gapsAddressed: [],
        candidatesEvaluated: 0,
        reasoning: 'No traces available for optimization',
      };
    }

    const gaps = await this.analyzeFailures(relevantTraces, currentInstructions);

    if (gaps.length === 0) {
      return {
        originalInstructions: currentInstructions,
        optimizedInstructions: currentInstructions,
        improvement: 0,
        gapsAddressed: [],
        candidatesEvaluated: 0,
        reasoning: 'No instruction gaps identified',
      };
    }

    const insights = this.insightStore
      ? await this.insightStore.findRelevant(agentId, currentInstructions, 10)
      : [];

    const candidates = await this.generateCandidates(currentInstructions, gaps, insights);

    if (candidates.length === 0) {
      return {
        originalInstructions: currentInstructions,
        optimizedInstructions: currentInstructions,
        improvement: 0,
        gapsAddressed: gaps,
        candidatesEvaluated: 0,
        reasoning: 'Failed to generate instruction candidates',
      };
    }

    const evaluations = await this.evaluateCandidates(candidates, relevantTraces);

    let best: { instructions: string; evaluation: Evaluation } | undefined;
    for (const [instructions, evaluation] of evaluations) {
      if (!best || evaluation.score > best.evaluation.score) best = { instructions, evaluation };
    }
    const current = best && (await this.evaluate(currentInstructions, relevantTraces));

    if (!best || !current) {
      return {
        originalInstructions: currentInstructions,
        optimizedInstructions: currentInstructions,
        improvement: 0,
        gapsAddressed: gaps,
        candidatesEvaluated: candidates.length,
        reasoning: `Could not judge ${best ? 'the current instructions' : 'any candidate'}`,
      };
    }

    for (let round = 0; round < this.refinementRounds; round++) {
      if (best.evaluation.weaknesses.length === 0) break;

      const refined = await this.refineInstructions(best.instructions, best.evaluation.weaknesses);
      const evaluation = refined && (await this.evaluate(refined, relevantTraces));
      if (!evaluation || evaluation.score < best.evaluation.score) break;
      best = { instructions: refined, evaluation };
    }

    return {
      originalInstructions: currentInstructions,
      optimizedInstructions: best.instructions,
      improvement: best.evaluation.score - current.score,
      gapsAddressed: gaps,
      candidatesEvaluated: candidates.length,
      reasoning: `Identified ${gaps.length} gaps, evaluated ${candidates.length} candidates, best score: ${best.evaluation.score.toFixed(2)}, current: ${current.score.toFixed(2)}`,
    };
  }

  private async analyzeFailures(
    traces: ExecutionTrace[],
    currentInstructions: string
  ): Promise<InstructionGap[]> {
    const prompt = buildFailureAnalysisPrompt(traces, currentInstructions);

    try {
      const response = await this.llm.chat({
        model: this.model,
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.5,
        maxTokens: 1000,
      });

      const parsed = parseFailureAnalysisResponse(response.content);
      return parsed?.gaps ?? [];
    } catch {
      return [];
    }
  }

  private async generateCandidates(
    currentInstructions: string,
    gaps: InstructionGap[],
    insights: Insight[]
  ): Promise<string[]> {
    const prompt = buildInstructionCandidatePrompt(currentInstructions, gaps, insights);

    try {
      const response = await this.llm.chat({
        model: this.model,
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.7,
        maxTokens: 2000,
      });

      const parsed = parseInstructionCandidatesResponse(response.content);
      return parsed
        .map((c) => c.instructions)
        .filter((i) => i.length > 0)
        .slice(0, this.candidateCount);
    } catch {
      return [];
    }
  }

  /** The candidates the model could judge, in their order */
  private async evaluateCandidates(
    candidates: string[],
    traces: ExecutionTrace[]
  ): Promise<Map<string, Evaluation>> {
    const evaluations = new Map<string, Evaluation>();
    for (const candidate of candidates) {
      const evaluation = await this.evaluate(candidate, traces);
      if (evaluation) evaluations.set(candidate, evaluation);
    }
    return evaluations;
  }

  /** What the model thinks of the instructions, or null when it gave no score */
  private async evaluate(
    instructions: string,
    traces: ExecutionTrace[]
  ): Promise<Evaluation | null> {
    try {
      const response = await this.llm.chat({
        model: this.model,
        messages: [
          { role: 'user', content: buildInstructionEvaluationPrompt(instructions, traces) },
        ],
        temperature: 0.3,
        maxTokens: 500,
      });
      return parseInstructionEvaluationResponse(response.content);
    } catch {
      return null;
    }
  }

  private async refineInstructions(
    candidate: string,
    weaknesses: string[]
  ): Promise<string | null> {
    const prompt = buildInstructionRefinementPrompt(candidate, weaknesses);

    try {
      const response = await this.llm.chat({
        model: this.model,
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.5,
        maxTokens: 1500,
      });

      const parsed = parseInstructionRefinementResponse(response.content);
      return parsed?.instructions ?? null;
    } catch {
      return null;
    }
  }
}
