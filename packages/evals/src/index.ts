import { createRequire } from 'node:module';

const packageJson = createRequire(import.meta.url)('../package.json') as { version: string };

export const VERSION: string = packageJson.version;

export { EvalSuite, isLLMMetric } from './eval-suite';
export type {
  EvalTarget,
  EvalTargetContext,
  EvalTurn,
  RetrievalToolResult,
  EvalProgress,
  EvalRunOptions,
  EvalSuiteOptions,
  EvalSuiteResult,
  EvalSuiteStats,
} from './eval-suite';
export { EvalComparison } from './eval-comparison';
export type {
  EvalComparisonOptions,
  EvalComparisonRunOptions,
  MetricComparison,
  ResourceComparison,
  ComparisonResult,
  ComparisonTest,
  ComparisonWinner,
} from './eval-comparison';
export type {
  PairwiseOptions,
  PairwiseResult,
  PairwiseCase,
  PairwiseVerdict,
  PairwiseSide,
  PairwiseOutcome,
} from './pairwise';
export { calibrateJudge } from './calibrate-judge';
export type {
  CalibrationExample,
  CalibrateJudgeOptions,
  CalibrationCase,
  JudgeCalibration,
} from './calibrate-judge';
export { EvalBuilder } from './eval-builder';

export { Dataset } from './datasets';
export { loadJsonl } from './datasets';
export { loadCsv } from './datasets';

export {
  exactMatch,
  contains,
  containsAll,
  containsAny,
  similarity,
  tokenF1,
  regex,
  jsonSchema,
} from './metrics/deterministic';
export {
  faithfulness,
  relevance,
  coherence,
  helpfulness,
  llmMetric,
  contextRelevance,
  bindJudgeContext,
} from './metrics/llm-judge';
export type {
  LLMMetricFn,
  LLMMetricOptions,
  PromptMetricOptions,
  RubricMetricOptions,
  RubricLevel,
  JudgeContext,
  JudgeMessage,
  JudgeRunOptions,
  JudgeFormat,
  JudgeVerdict,
  JudgeScore,
  JudgeSetup,
} from './metrics/llm-judge';
export { gEval } from './metrics/g-eval';
export type { GEvalOptions } from './metrics/g-eval';
export {
  latency,
  cost,
  tokenUsage,
  passAtK,
  passAtKEstimate,
  isPassAtKMetric,
} from './metrics/statistical';
export type { PassAtKOptions, PassAtKMetricFn } from './metrics/statistical';
export { runtimeInvariant } from './metrics/runtime';
export type {
  RuntimeEvidence,
  RuntimeExpectations,
  RuntimeInvariantOptions,
} from './metrics/runtime';
export { toolCalls, trajectory, toolCallMatches, trajectoryScore } from './metrics/tool-calls';
export type {
  ToolCallsOptions,
  TrajectoryOptions,
  ToolArgumentsMatch,
  ToolCallsScore,
  TrajectoryOrder,
} from './metrics/tool-calls';
export {
  retrievalRecall,
  retrievalPrecision,
  retrievalMRR,
  ragSearchPassages,
} from './metrics/retrieval';
export { passageMatches } from './metrics/matching';
export { metric } from './metrics/custom';
export type {
  MetricFn,
  MetricScore,
  MetricUsage,
  MetricOptions,
  EvalCaseResult,
  EvalPrompt,
  ScoredCaseResult,
  EvalToolCall,
  EvalToolResult,
  EvalTurnResult,
  Passage,
  StatisticalMetricFn,
  StatisticalScore,
} from './metrics/types';
export type { CustomMetricConfig, CustomMetricData } from './metrics/custom';

export { threshold } from './assertions';
export { noRegression } from './assertions';
export { assertion } from './assertions';
export { maxErrorRate } from './assertions';
export type { AssertionFn, AssertionResult, AggregatedMetric, EvalStats } from './assertions';

export { report } from './reporters';
export type { ReporterType, ReporterOptions, ReportedCase } from './reporters';
export { reportComparison, comparisonMarkdown, comparisonHtml } from './reporters/comparison';
export type { ReportableComparison, ComparisonReporterType } from './reporters/comparison';

export {
  loadRun,
  caseKey,
  RunStore,
  compareRuns,
  EvalRunSchema,
  EVAL_RUN_FORMAT,
  EVAL_RUN_VERSION,
} from './runs';
export type {
  EvalRun,
  EvalRunCase,
  EvalRunConfig,
  EvalRunSource,
  JsonMetadata,
  RunSummary,
  RunFilter,
  RunStoreOptions,
  SkippedRunFile,
  CompareRunsOptions,
  RunComparison,
  RunMetricComparison,
  RunCaseChange,
  RunCaseRef,
  RunRef,
  RunWinner,
} from './runs';

export { pairedTTest } from './stats/t-test';
export type { TTestResult } from './stats/t-test';
export { mcnemarsTest, mcnemarExact } from './stats/mcnemar';
export type { McNemarResult, McNemarExactResult } from './stats/mcnemar';
export { wilcoxonSignedRank } from './stats/wilcoxon';
export type { WilcoxonResult } from './stats/wilcoxon';
export { bootstrapCI } from './stats/bootstrap';
export type { BootstrapOptions, BootstrapInterval } from './stats/bootstrap';
export { wilsonCI } from './stats/proportion';
export type { ProportionOptions, ProportionInterval } from './stats/proportion';
export { cohensD } from './stats/effect-size';
export { holm } from './stats/holm';
export { pearson, spearman } from './stats/correlation';
export { mean, median, stdDev, percentile, aggregate } from './stats/percentiles';

export type {
  EvalCase,
  ExpectedToolCall,
  EvalSuiteConfig,
  JudgeConfig,
  JudgeConfigInput,
  JudgeCache,
  JudgeCogitator,
  EvalComparisonConfig,
} from './schema';

export { createRunEvalTool, evalTools } from './tools';

export { experimental_runPluginEvals, PluginEvalError } from './plugin-evals';
export type {
  PluginEvalAblation,
  PluginEvalAbort,
  PluginEvalArm,
  PluginEvalBaselineGrader,
  PluginEvalCaseAggregates,
  PluginEvalCaseResult,
  PluginEvalExpectation,
  PluginEvalExpectType,
  PluginEvalFileExistsGrader,
  PluginEvalGrader,
  PluginEvalGraderResult,
  PluginEvalLlmGrader,
  PluginEvalMockCall,
  PluginEvalOptions,
  PluginEvalOutcome,
  PluginEvalPartialReason,
  PluginEvalProgressEvent,
  PluginEvalRegexGrader,
  PluginEvalReport,
  PluginEvalResult,
  PluginEvalRunResult,
  PluginEvalTarget,
  PluginEvalToolCall,
  PluginEvalToolMatcher,
  PluginEvalToolOrderGrader,
  PluginEvalToolUsedGrader,
  PluginEvalVote,
} from './plugin-evals';
export type { EvalTool } from './tools';
