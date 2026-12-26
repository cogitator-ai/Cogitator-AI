import type {
  Term,
  GraphAdapter,
  GraphQuery,
  GraphQueryResult,
  NaturalLanguageQueryResult,
  Plan,
  ActionSchema,
  PlanValidationResult,
  PlanRepairResult,
  InvariantCheckResult,
  SafetyProperty,
  ConstraintProblem,
  SolverResult,
  LogicQueryResult,
  NeuroSymbolicConfig,
  ResolvedNeuroSymbolicConfig,
  NeuroSymbolicResult,
} from '@cogitator-ai/types';

import {
  KnowledgeBase,
  createKnowledgeBase,
  SLDResolver,
  createResolver,
  parseQuery,
  formatSolutions,
  termFromValue,
} from './logic';

import {
  GraphQueryBuilder,
  executeQuery,
  executeNLQuery,
  ReasoningEngine,
  createReasoningEngine,
  type QueryExecutionContext,
  type NLQueryContext,
} from './knowledge-graph';

import { ConstraintBuilder, solve, isZ3Available } from './constraints';

import {
  ActionRegistry,
  validatePlan,
  InvariantChecker,
  createInvariantChecker,
  PlanRepairer,
  createPlanRepairer,
} from './planning';

export interface NeuroSymbolicOptions {
  config?: Partial<NeuroSymbolicConfig>;
  graphAdapter?: GraphAdapter;
  agentId?: string;
}

export class NeuroSymbolic {
  private config: ResolvedNeuroSymbolicConfig;
  private knowledgeBase: KnowledgeBase;
  private resolver: SLDResolver;
  private actionRegistry: ActionRegistry;
  private invariantChecker: InvariantChecker;
  private planRepairer: PlanRepairer;
  private graphAdapter?: GraphAdapter;
  private reasoningEngine?: ReasoningEngine;
  private agentId: string;

  constructor(options: NeuroSymbolicOptions = {}) {
    this.config = {
      knowledgeGraph: {
        enableNaturalLanguage: true,
        defaultQueryLimit: 100,
        ...options.config?.knowledgeGraph,
      },
      logic: {
        maxDepth: 50,
        maxSolutions: 10,
        timeout: 5000,
        enableCut: true,
        enableNegation: true,
        traceExecution: false,
        ...options.config?.logic,
      },
      constraints: {
        timeout: 10000,
        solver: 'z3',
        enableOptimization: true,
        randomSeed: 42,
        ...options.config?.constraints,
      },
      planning: {
        maxPlanLength: 100,
        enableRepair: true,
        verifyInvariants: true,
        ...options.config?.planning,
      },
    };

    this.agentId = options.agentId || 'default';
    this.graphAdapter = options.graphAdapter ?? options.config?.knowledgeGraph?.adapter;

    this.knowledgeBase = createKnowledgeBase();
    this.resolver = createResolver(this.knowledgeBase, this.config.logic);
    this.actionRegistry = new ActionRegistry();
    this.invariantChecker = createInvariantChecker(this.actionRegistry);
    this.planRepairer = this.newPlanRepairer();

    if (this.graphAdapter) {
      this.reasoningEngine = createReasoningEngine(this.graphAdapter, this.agentId, {
        maxHops: 3,
        minConfidence: 0.5,
      });
    }
  }

  loadLogicProgram(program: string): { success: boolean; errors: string[] } {
    return this.knowledgeBase.consult(program);
  }

  assertFact(predicate: string, ...args: unknown[]): void {
    const terms = args.map((arg): Term => {
      if (typeof arg === 'string') {
        return { type: 'atom', value: arg };
      }
      if (typeof arg === 'number' && !Number.isFinite(arg)) {
        throw new Error(`Cannot assert non-finite number ${arg} as a fact argument`);
      }
      return termFromValue(arg);
    });

    this.knowledgeBase.assertFact(predicate, terms);
  }

  queryLogic(
    queryString: string,
    options?: { maxSolutions?: number }
  ): NeuroSymbolicResult<LogicQueryResult> {
    const startTime = Date.now();

    const parseResult = parseQuery(queryString);
    if (!parseResult.success || !parseResult.value) {
      return {
        success: false,
        error: parseResult.error?.message || 'Parse error',
        duration: Date.now() - startTime,
      };
    }

    const resolver =
      options?.maxSolutions != null
        ? createResolver(this.knowledgeBase, {
            ...this.config.logic,
            maxSolutions: options.maxSolutions,
          })
        : this.resolver;

    const result = resolver.query(parseResult.value);

    return {
      success: result.success,
      data: result,
      error: result.success ? undefined : result.explanation,
      duration: Date.now() - startTime,
    };
  }

  proveLogic(queryString: string): NeuroSymbolicResult<boolean> {
    const startTime = Date.now();
    const result = this.queryLogic(queryString);

    return {
      success: result.success,
      data: result.success && (result.data?.success ?? false),
      error: result.error,
      duration: Date.now() - startTime,
    };
  }

  getLogicSolutions(queryString: string): string {
    const result = this.queryLogic(queryString);
    if (!result.data || result.error) {
      return 'Error: ' + (result.error || 'Unknown error');
    }
    const note = result.data.explanation;
    return formatSolutions(result.data) + (note ? `\n% ${note}` : '');
  }

  async queryGraph(query: GraphQuery): Promise<NeuroSymbolicResult<GraphQueryResult>> {
    const startTime = Date.now();

    if (!this.graphAdapter) {
      return {
        success: false,
        error: 'Graph adapter not configured',
        duration: Date.now() - startTime,
      };
    }

    const ctx: QueryExecutionContext = {
      adapter: this.graphAdapter,
      agentId: this.agentId,
      variables: new Map(),
    };

    const defaultLimit = this.config.knowledgeGraph?.defaultQueryLimit;
    const effectiveQuery =
      query.limit === undefined && defaultLimit !== undefined && defaultLimit > 0
        ? { ...query, limit: defaultLimit }
        : query;

    try {
      const result = await executeQuery(effectiveQuery, ctx);
      return { success: true, data: result, duration: Date.now() - startTime };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
        duration: Date.now() - startTime,
      };
    }
  }

  async askGraph(question: string): Promise<NeuroSymbolicResult<NaturalLanguageQueryResult>> {
    const startTime = Date.now();

    if (!this.graphAdapter) {
      return {
        success: false,
        error: 'Graph adapter not configured',
        duration: Date.now() - startTime,
      };
    }

    if (this.config.knowledgeGraph?.enableNaturalLanguage === false) {
      return {
        success: false,
        error: 'Natural language graph queries are disabled',
        duration: Date.now() - startTime,
      };
    }

    const ctx: NLQueryContext = {
      adapter: this.graphAdapter,
      agentId: this.agentId,
    };

    try {
      const result = await executeNLQuery(question, ctx);
      return { success: true, data: result, duration: Date.now() - startTime };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
        duration: Date.now() - startTime,
      };
    }
  }

  createGraphQuery(): GraphQueryBuilder {
    return GraphQueryBuilder.select();
  }

  async findPath(startNodeId: string, endNodeId: string): Promise<NeuroSymbolicResult<unknown>> {
    const startTime = Date.now();

    if (!this.reasoningEngine) {
      return {
        success: false,
        error: 'Reasoning engine not configured',
        duration: Date.now() - startTime,
      };
    }

    try {
      const result = await this.reasoningEngine.findPath(startNodeId, endNodeId);
      return {
        success: result.paths.length > 0,
        data: result,
        duration: Date.now() - startTime,
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
        duration: Date.now() - startTime,
      };
    }
  }

  createConstraintProblem(name?: string): ConstraintBuilder {
    return ConstraintBuilder.create(name);
  }

  async solve(problem: ConstraintProblem): Promise<NeuroSymbolicResult<SolverResult>> {
    const startTime = Date.now();

    const result = await solve(problem, this.config.constraints);

    return {
      success: result.status !== 'error',
      data: result,
      error: result.status === 'error' ? result.message : undefined,
      duration: Date.now() - startTime,
    };
  }

  async checkZ3Available(): Promise<boolean> {
    return isZ3Available();
  }

  registerAction(schema: ActionSchema): void {
    this.actionRegistry.register(schema);
  }

  registerActions(schemas: ActionSchema[]): void {
    for (const schema of schemas) {
      this.actionRegistry.register(schema);
    }
  }

  getRegisteredActions(): ActionSchema[] {
    return this.actionRegistry.getAll();
  }

  private newPlanRepairer(): PlanRepairer {
    return createPlanRepairer(this.actionRegistry, {
      maxPlanLength: this.config.planning?.maxPlanLength,
    });
  }

  private validationConfig(): { maxSteps: number } | undefined {
    const maxPlanLength = this.config.planning?.maxPlanLength;
    return maxPlanLength !== undefined ? { maxSteps: maxPlanLength } : undefined;
  }

  validatePlan(plan: Plan): NeuroSymbolicResult<PlanValidationResult> {
    const startTime = Date.now();

    const result = validatePlan(plan, this.actionRegistry, this.validationConfig());

    return {
      success: true,
      data: result,
      duration: Date.now() - startTime,
    };
  }

  addSafetyProperty(property: SafetyProperty): void {
    this.invariantChecker.addProperty(property);
  }

  checkInvariants(plan: Plan): NeuroSymbolicResult<InvariantCheckResult[]> {
    const startTime = Date.now();

    const results = this.invariantChecker.checkPlan(plan);
    const allSatisfied = results.every((r) => r.satisfied);

    return {
      success: allSatisfied,
      data: results,
      duration: Date.now() - startTime,
    };
  }

  repairPlan(plan: Plan): NeuroSymbolicResult<PlanRepairResult> {
    const startTime = Date.now();

    if (!this.config.planning?.enableRepair) {
      return {
        success: false,
        error: 'Plan repair is disabled',
        duration: Date.now() - startTime,
      };
    }

    const result = this.planRepairer.repair(plan);

    return {
      success: result.success,
      data: result,
      error: result.success ? undefined : result.explanation,
      duration: Date.now() - startTime,
    };
  }

  async validateAndRepair(plan: Plan): Promise<
    NeuroSymbolicResult<{
      validation: PlanValidationResult;
      invariants?: InvariantCheckResult[];
      repair?: PlanRepairResult;
      finalPlan: Plan;
    }>
  > {
    const startTime = Date.now();

    const validation = validatePlan(plan, this.actionRegistry, this.validationConfig());

    let repair: PlanRepairResult | undefined;
    let finalPlan = plan;

    if (!validation.valid && this.config.planning?.enableRepair) {
      repair = this.planRepairer.repair(plan);
      if (repair.success && repair.repairedPlan) {
        finalPlan = repair.repairedPlan;
      }
    }

    let invariants: InvariantCheckResult[] | undefined;
    if (this.config.planning?.verifyInvariants) {
      invariants = this.invariantChecker.checkPlan(finalPlan);
    }

    const planIsValid = validation.valid || (repair?.success ?? false);
    const invariantsHold = invariants?.every((r) => r.satisfied) ?? true;
    const success = planIsValid && invariantsHold;

    return {
      success,
      data: {
        validation,
        invariants,
        repair,
        finalPlan,
      },
      duration: Date.now() - startTime,
    };
  }

  getKnowledgeBase(): KnowledgeBase {
    return this.knowledgeBase;
  }

  getGraphAdapter(): GraphAdapter | undefined {
    return this.graphAdapter;
  }

  getAgentId(): string {
    return this.agentId;
  }

  getActionRegistry(): ActionRegistry {
    return this.actionRegistry;
  }

  /** A copy of the configuration with every section filled in. */
  getConfig(): ResolvedNeuroSymbolicConfig {
    return {
      logic: { ...this.config.logic },
      constraints: { ...this.config.constraints },
      planning: { ...this.config.planning },
      knowledgeGraph: { ...this.config.knowledgeGraph },
    };
  }

  updateConfig(config: Partial<NeuroSymbolicConfig>): void {
    if (config.logic) {
      this.config.logic = { ...this.config.logic, ...config.logic };
      this.resolver = createResolver(this.knowledgeBase, this.config.logic);
    }

    if (config.constraints) {
      this.config.constraints = { ...this.config.constraints, ...config.constraints };
    }

    if (config.planning) {
      this.config.planning = { ...this.config.planning, ...config.planning };
      this.planRepairer = this.newPlanRepairer();
    }

    if (config.knowledgeGraph) {
      this.config.knowledgeGraph = { ...this.config.knowledgeGraph, ...config.knowledgeGraph };
    }
  }

  clearKnowledgeBase(): void {
    this.knowledgeBase.clear();
    this.resolver = createResolver(this.knowledgeBase, this.config.logic);
  }

  reset(): void {
    this.knowledgeBase.clear();
    this.actionRegistry.clear();
    this.resolver = createResolver(this.knowledgeBase, this.config.logic);
    this.invariantChecker = createInvariantChecker(this.actionRegistry);
    this.planRepairer = this.newPlanRepairer();
  }
}

export function createNeuroSymbolic(options?: NeuroSymbolicOptions): NeuroSymbolic {
  return new NeuroSymbolic(options);
}
