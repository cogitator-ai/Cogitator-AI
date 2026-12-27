import type {
  CausalGraph,
  CausalNode,
  CounterfactualQuery,
  CounterfactualResult,
  StructuralEquation,
} from '@cogitator-ai/types';
import { compileExpression, type CompiledExpression } from './expression';

type Values = Record<string, number | string | boolean>;

/** How close to 0 and 1 a probability counts, so that what was certain has a finite noise */
const CERTAINTY = 1e-9;

const logit = (probability: number): number => {
  const p = Math.min(1 - CERTAINTY, Math.max(CERTAINTY, probability));
  return Math.log(p / (1 - p));
};

export interface CounterfactualReasonerOptions {
  defaultNoiseMean?: number;
  defaultNoiseStd?: number;
  maxIterations?: number;
  convergenceThreshold?: number;
}

export class CounterfactualReasoner {
  private options: Required<CounterfactualReasonerOptions>;
  private expressions = new Map<string, CompiledExpression>();

  constructor(options: CounterfactualReasonerOptions = {}) {
    this.options = {
      defaultNoiseMean: options.defaultNoiseMean ?? 0,
      defaultNoiseStd: options.defaultNoiseStd ?? 1,
      maxIterations: options.maxIterations ?? 100,
      convergenceThreshold: options.convergenceThreshold ?? 0.001,
    };
  }

  evaluate(graph: CausalGraph, query: CounterfactualQuery): CounterfactualResult {
    const abductionResult = this.abduction(graph, query.factual);

    const actionResult = this.action(graph, query.intervention, abductionResult, query.factual);

    const predictionResult = this.prediction(graph, query.target, actionResult, query.intervention);

    const factualValue =
      query.factual[query.target] ??
      this.computeValue(graph, query.target, query.factual, abductionResult);

    return {
      query,
      factualValue,
      counterfactualValue: predictionResult.value,
      probability: predictionResult.probability,
      explanation: this.generateExplanation(query, factualValue, predictionResult.value),
      reasoning: {
        abduction: abductionResult,
        action: actionResult,
        prediction: predictionResult.values,
      },
    };
  }

  /**
   * The noise that explains what was observed. A variable nobody observed takes the value its
   * equation gives with a noise of its own, and what depends on it is explained by that value
   */
  private abduction(graph: CausalGraph, factual: Values): Record<string, number> {
    const noiseTerms: Record<string, number> = {};
    const values: Values = { ...factual };

    for (const nodeId of graph.topologicalSort()) {
      const node = graph.getNode(nodeId);
      if (!node) continue;

      const observed = factual[nodeId];
      if (observed !== undefined && node.equation) {
        noiseTerms[nodeId] = this.noiseOf(
          node.equation,
          this.toNumber(observed),
          this.parentValues(graph, nodeId, values)
        );
        continue;
      }

      noiseTerms[nodeId] = this.sampleNoise(node);
      if (observed === undefined) {
        values[nodeId] = node.equation
          ? this.evaluateEquation(
              node.equation,
              this.parentValues(graph, nodeId, values),
              noiseTerms[nodeId]
            )
          : noiseTerms[nodeId];
      }
    }

    return noiseTerms;
  }

  /** The state before the prediction: the noise of what has an equation, the value of the rest */
  private action(
    graph: CausalGraph,
    intervention: Values,
    noiseTerms: Record<string, number>,
    factual: Values
  ): Values {
    const result: Values = { ...noiseTerms };

    for (const [variable, value] of Object.entries(factual)) {
      if (!graph.getNode(variable)?.equation) {
        result[variable] = value;
      }
    }

    return { ...result, ...intervention };
  }

  /** An intervention replaces the equation of its variable, so its value stays as it was set */
  private prediction(
    graph: CausalGraph,
    target: string,
    state: Values,
    intervention: Values
  ): { value: number | string | boolean; probability: number; values: Values } {
    const values: Values = { ...state };

    for (const nodeId of graph.topologicalSort()) {
      const equation = graph.getNode(nodeId)?.equation;
      if (!equation || Object.hasOwn(intervention, nodeId)) continue;

      values[nodeId] = this.evaluateEquation(
        equation,
        this.parentValues(graph, nodeId, values),
        this.toNumber(state[nodeId] ?? 0)
      );
    }

    return { value: values[target] ?? 0, probability: 1.0, values };
  }

  private parentValues(graph: CausalGraph, nodeId: string, values: Values): Values {
    const parentValues: Values = {};
    for (const parent of graph.getParents(nodeId)) {
      if (values[parent.id] !== undefined) {
        parentValues[parent.id] = values[parent.id];
      }
    }
    return parentValues;
  }

  /** The noise with which an equation gives `observed` */
  private noiseOf(equation: StructuralEquation, observed: number, parentValues: Values): number {
    const predicted = this.evaluateEquation(equation, parentValues, 0);
    return equation.type === 'logistic' ? logit(observed) - logit(predicted) : observed - predicted;
  }

  private evaluateEquation(
    equation: StructuralEquation,
    parentValues: Values,
    noise: number
  ): number {
    switch (equation.type) {
      case 'linear': {
        let result = equation.intercept ?? 0;
        if (equation.coefficients) {
          for (const [variable, coefficient] of Object.entries(equation.coefficients)) {
            const value = this.toNumber(parentValues[variable] ?? 0);
            result += coefficient * value;
          }
        }
        return result + noise;
      }

      case 'logistic': {
        let linearPart = equation.intercept ?? 0;
        if (equation.coefficients) {
          for (const [variable, coefficient] of Object.entries(equation.coefficients)) {
            const value = this.toNumber(parentValues[variable] ?? 0);
            linearPart += coefficient * value;
          }
        }
        linearPart += noise;
        return 1 / (1 + Math.exp(-linearPart));
      }

      case 'polynomial': {
        let result = equation.intercept ?? 0;
        if (equation.coefficients) {
          for (const [variable, coefficient] of Object.entries(equation.coefficients)) {
            const [varName, powerStr] = variable.split('^');
            const power = powerStr ? parseInt(powerStr, 10) : 1;
            const value = this.toNumber(parentValues[varName] ?? 0);
            result += coefficient * Math.pow(value, power);
          }
        }
        return result + noise;
      }

      case 'custom': {
        if (!equation.customFn) return noise;
        const variables: Record<string, number> = {};
        for (const [variable, value] of Object.entries(parentValues)) {
          variables[variable] = this.toNumber(value);
        }
        return this.compile(equation.customFn)(variables) + noise;
      }

      default:
        return noise;
    }
  }

  private computeValue(
    graph: CausalGraph,
    target: string,
    observed: Values,
    noiseTerms: Record<string, number>
  ): number | string | boolean {
    const node = graph.getNode(target);
    if (!node?.equation) {
      return observed[target] ?? 0;
    }

    return this.evaluateEquation(
      node.equation,
      this.parentValues(graph, target, observed),
      noiseTerms[target] ?? 0
    );
  }

  private sampleNoise(node: CausalNode): number {
    const params = node.equation?.noiseParams ?? {};
    const distribution = node.equation?.noiseDistribution ?? 'gaussian';

    switch (distribution) {
      case 'gaussian': {
        const mean = params.mean ?? this.options.defaultNoiseMean;
        const std = params.std ?? this.options.defaultNoiseStd;
        return this.sampleGaussian(mean, std);
      }
      case 'uniform': {
        const min = params.min ?? -1;
        const max = params.max ?? 1;
        return min + Math.random() * (max - min);
      }
      case 'bernoulli': {
        const p = params.p ?? 0.5;
        return Math.random() < p ? 1 : 0;
      }
      default:
        return 0;
    }
  }

  private sampleGaussian(mean: number, std: number): number {
    const u1 = Math.random() || Number.MIN_VALUE;
    const u2 = Math.random();
    const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
    return mean + std * z;
  }

  private compile(source: string): CompiledExpression {
    let compiled = this.expressions.get(source);
    if (!compiled) {
      compiled = compileExpression(source);
      this.expressions.set(source, compiled);
    }
    return compiled;
  }

  private toNumber(value: number | string | boolean): number {
    if (typeof value === 'number') return value;
    if (typeof value === 'boolean') return value ? 1 : 0;
    const parsed = parseFloat(value);
    return isNaN(parsed) ? 0 : parsed;
  }

  private generateExplanation(
    query: CounterfactualQuery,
    factualValue: number | string | boolean,
    counterfactualValue: number | string | boolean
  ): string {
    const interventionDesc = Object.entries(query.intervention)
      .map(([k, v]) => `${k}=${v}`)
      .join(', ');

    return (
      `Given the factual observation where ${query.target}=${factualValue}, ` +
      `if we had intervened to set ${interventionDesc}, ` +
      `then ${query.target} would have been ${counterfactualValue}.`
    );
  }
}

export function evaluateCounterfactual(
  graph: CausalGraph,
  query: CounterfactualQuery,
  options?: CounterfactualReasonerOptions
): CounterfactualResult {
  const reasoner = new CounterfactualReasoner(options);
  return reasoner.evaluate(graph, query);
}
