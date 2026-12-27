import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StructuralEquation } from '@cogitator-ai/types';
import { CausalInferenceEngine, CounterfactualReasoner, evaluateCounterfactual } from '../causal';
import { compileExpression } from '../causal/inference/expression';
import { graphOf } from './helpers/causal';

afterEach(() => {
  vi.restoreAllMocks();
});

/** Rows of 0 and 1 as columns, `count` times each */
function table(rows: Array<{ count: number; values: Record<string, number> }>) {
  const data: Record<string, number[]> = {};
  for (const { count, values } of rows) {
    for (const [name, value] of Object.entries(values)) {
      data[name] = [...(data[name] ?? []), ...Array<number>(count).fill(value)];
    }
  }
  return data;
}

describe('expressions of custom equations', () => {
  it.each<[string, number]>([
    ['1 + 2 * 3', 7],
    ['(1 + 2) * 3', 9],
    ['10 - 4 - 3', 3],
    ['-2 ^ 2', -4],
    ['2 ^ -1', 0.5],
    ['2 ^ 3 ^ 2', 512],
    ['+a - -a', 2],
    ['10 / 4 - 1', 1.5],
    ['sigmoid(0) + min(3, a, 2) + pow(a, 2)', 2.5],
    ['1.5e1 + .5 + missing', 15.5],
    ['constructor + toString', 0],
  ])('computes %s', (source, value) => {
    expect(compileExpression(source)({ a: 1 })).toBe(value);
  });

  it.each([
    'process.exit(1)',
    'fetch(X)',
    'constructor(1)',
    'X; Z',
    'X[0]',
    'X +',
    'X Z',
    '(X',
    'max(X, 1',
    ')',
    '',
  ])('refuses %j, which is not arithmetic', (source) => {
    expect(() => compileExpression(source)).toThrow('Invalid expression');
  });
});

describe('counterfactuals', () => {
  const homework = () =>
    graphOf('X->H X->Y H->Y', {
      H: { equation: { type: 'linear', coefficients: { X: 0.5 } } },
      Y: { equation: { type: 'linear', coefficients: { X: 0.7, H: 0.4 } } },
    });

  it('keeps what was special about a case while it changes the treatment', () => {
    const result = evaluateCounterfactual(homework(), {
      target: 'Y',
      factual: { X: 0.5, H: 1, Y: 1.5 },
      intervention: { X: 1 },
      question: 'What if this student had been encouraged more?',
    });

    expect(result.reasoning.abduction.H).toBeCloseTo(0.75);
    expect(result.reasoning.abduction.Y).toBeCloseTo(0.75);
    expect(result.factualValue).toBe(1.5);
    expect(result.reasoning.prediction.H).toBeCloseTo(1.25);
    expect(result.counterfactualValue).toBeCloseTo(1.95);
  });

  it('holds a variable with an equation where the change puts it', () => {
    const result = evaluateCounterfactual(homework(), {
      target: 'Y',
      factual: { X: 0.5, H: 1, Y: 1.5 },
      intervention: { H: 2 },
      question: 'What if this student had done more homework?',
    });

    expect(result.reasoning.prediction).toMatchObject({ X: 0.5, H: 2 });
    expect(result.counterfactualValue).toBeCloseTo(1.9);
  });

  it.each<[string, string, Record<string, StructuralEquation>, number]>([
    [
      'a mediator nobody observed',
      'X->M M->Y',
      {
        M: { type: 'linear', coefficients: { X: 2 } },
        Y: { type: 'linear', coefficients: { M: 1 } },
      },
      2,
    ],
    ['a logistic equation', 'X->Y', { Y: { type: 'logistic', coefficients: { X: 1 } } }, 0.9],
    ['a certain outcome', 'X->Y', { Y: { type: 'logistic', coefficients: { X: 1 } } }, 1],
  ])('gives the outcome back when nothing changes, with %s', (_, edges, equations, outcome) => {
    const nodes = Object.fromEntries(
      Object.entries(equations).map(([id, equation]) => [id, { equation }])
    );

    const result = evaluateCounterfactual(graphOf(edges, nodes), {
      target: 'Y',
      factual: { X: 1, Y: outcome },
      intervention: { X: 1 },
      question: 'q',
    });

    expect(result.counterfactualValue).toBeCloseTo(outcome);
  });

  const oneCause = (equation: StructuralEquation) => graphOf('X->Y', { Y: { equation } });

  it.each<[string, StructuralEquation, number, number, number]>([
    ['linear', { type: 'linear', coefficients: { X: 0.5 }, intercept: 2 }, 2.5, 3, 3.5],
    [
      'polynomial',
      { type: 'polynomial', coefficients: { 'X^2': 3, X: 2 }, intercept: 1 },
      7,
      2,
      18,
    ],
    ['custom', { type: 'custom', customFn: 'X ^ 2 + 2 * max(X, 0)' }, 4, 3, 16],
  ])('evaluates a %s equation', (_, equation, observed, x, value) => {
    const result = evaluateCounterfactual(oneCause(equation), {
      target: 'Y',
      factual: { X: 1, Y: observed },
      intervention: { X: x },
      question: 'q',
    });

    expect(result.counterfactualValue).toBe(value);
  });

  it('evaluates a logistic equation', () => {
    const result = evaluateCounterfactual(
      oneCause({
        type: 'logistic',
        coefficients: { X: 2 },
        intercept: -1,
        noiseParams: { mean: 0, std: 0 },
      }),
      { target: 'Y', factual: { X: 0 }, intervention: { X: 1 }, question: 'q' }
    );

    expect(result.factualValue).toBeCloseTo(1 / (1 + Math.E));
    expect(result.counterfactualValue).toBeCloseTo(Math.E / (1 + Math.E));
  });

  it.each<[string | boolean, number]>([
    [true, 1],
    [false, 0],
    ['3.5', 3.5],
    ['high', 0],
  ])('counts a cause of %j as %d', (value, y) => {
    const result = evaluateCounterfactual(oneCause({ type: 'linear', coefficients: { X: 1 } }), {
      target: 'Y',
      factual: { X: 0, Y: 0 },
      intervention: { X: value },
      question: 'q',
    });

    expect(result.counterfactualValue).toBe(y);
  });

  it('keeps the observed value of a node without an equation', () => {
    const graph = graphOf('X->Y Z->Y', { Y: { equation: { type: 'custom', customFn: 'X + Z' } } });

    const result = evaluateCounterfactual(graph, {
      target: 'Y',
      factual: { X: 1, Z: 10, Y: 11 },
      intervention: { X: 5 },
      question: 'q',
    });

    expect(result.counterfactualValue).toBe(15);
  });

  it.each<[string, Partial<StructuralEquation>, number]>([
    ['gaussian', { noiseParams: { mean: 10, std: 2 } }, 10 - 2 * Math.sqrt(2 * Math.LN2)],
    ['uniform', { noiseDistribution: 'uniform', noiseParams: { min: 2, max: 8 } }, 5],
    ['a likely bernoulli', { noiseDistribution: 'bernoulli', noiseParams: { p: 0.6 } }, 1],
    ['an unlikely bernoulli', { noiseDistribution: 'bernoulli', noiseParams: { p: 0.4 } }, 0],
  ])('draws %s noise for a variable nobody observed', (_, noise, value) => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);

    const result = evaluateCounterfactual(
      oneCause({ type: 'linear', coefficients: { X: 1 }, ...noise }),
      { target: 'Y', factual: { X: 0 }, intervention: { X: 100 }, question: 'q' }
    );

    expect(result.counterfactualValue).toBeCloseTo(100 + value);
  });

  it('draws a finite number even when the random source gives 0', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);

    const result = new CounterfactualReasoner().evaluate(
      oneCause({ type: 'linear', coefficients: { X: 1 } }),
      { target: 'Y', factual: { X: 0 }, intervention: { X: 1 }, question: 'q' }
    );

    expect(Number.isFinite(result.counterfactualValue)).toBe(true);
  });

  it('refuses a graph in which a variable causes itself', () => {
    expect(() =>
      evaluateCounterfactual(graphOf('X->Y Y->X'), {
        target: 'Y',
        factual: {},
        intervention: { X: 1 },
        question: 'q',
      })
    ).toThrow('Graph contains a cycle');
  });

  it('can be switched off in the engine', () => {
    const query = {
      target: 'Y',
      factual: { X: 0.5, H: 1, Y: 1.5 },
      intervention: { X: 1 },
      question: 'q',
    };

    expect(
      new CausalInferenceEngine(homework()).computeCounterfactual(query).counterfactualValue
    ).toBeCloseTo(1.95);
    expect(() =>
      new CausalInferenceEngine(homework(), {
        config: { enableCounterfactual: false },
      }).computeCounterfactual(query)
    ).toThrow('disabled');
  });
});

describe('effects from data', () => {
  const kidneyStones = table([
    { count: 81, values: { size: 0, treated: 1, cured: 1 } },
    { count: 6, values: { size: 0, treated: 1, cured: 0 } },
    { count: 234, values: { size: 0, treated: 0, cured: 1 } },
    { count: 36, values: { size: 0, treated: 0, cured: 0 } },
    { count: 192, values: { size: 1, treated: 1, cured: 1 } },
    { count: 71, values: { size: 1, treated: 1, cured: 0 } },
    { count: 55, values: { size: 1, treated: 0, cured: 1 } },
    { count: 25, values: { size: 1, treated: 0, cured: 0 } },
  ]);

  it('sees through the paradox of the kidney stones', () => {
    const naive = new CausalInferenceEngine(graphOf('treated->cured'));
    const adjusted = new CausalInferenceEngine(graphOf('size->treated size->cured treated->cured'));

    expect(naive.estimateATE('treated', 'cured', kidneyStones).effect).toBeCloseTo(
      273 / 350 - 289 / 350
    );
    const effect = adjusted.estimateATE('treated', 'cured', kidneyStones);
    expect(effect.effect).toBeCloseTo(
      (81 / 87 - 234 / 270) * (357 / 700) + (192 / 263 - 55 / 80) * (343 / 700)
    );
    expect(effect.adjustmentSet.variables).toEqual(['size']);
    expect(adjusted.estimateATT('treated', 'cured', kidneyStones).effect).toBeCloseTo(
      (81 / 87 - 234 / 270) * (87 / 350) + (192 / 263 - 55 / 80) * (263 / 350)
    );
  });

  it('gives the difference of the means with its standard error and interval', () => {
    const engine = new CausalInferenceEngine(graphOf('X->Y'));
    const data = { X: [1, 1, 1, 1, 0, 0], Y: [4, 6, 8, 10, 1, 3] };

    const ate = engine.estimateATE('X', 'Y', data);

    const standardError = Math.sqrt(20 / 3 / 4 + 2 / 2);
    expect(ate.effect).toBe(5);
    expect(ate.standardError).toBeCloseTo(standardError);
    expect(ate.confidenceInterval?.[0]).toBeCloseTo(5 - 1.96 * standardError);
    expect(ate.confidenceInterval?.[1]).toBeCloseTo(5 + 1.96 * standardError);
    expect(engine.estimateATT('X', 'Y', data)).toMatchObject({ effect: 5 });
  });

  it('leaves out a stratum in which everyone or no one was treated', () => {
    const engine = new CausalInferenceEngine(graphOf('Z->X Z->Y X->Y'));
    const data = table([
      { count: 2, values: { Z: 0, X: 1, Y: 5 } },
      { count: 2, values: { Z: 0, X: 0, Y: 2 } },
      { count: 6, values: { Z: 1, X: 1, Y: 100 } },
      { count: 4, values: { Z: 2, X: 0, Y: 50 } },
    ]);

    expect(engine.estimateATE('X', 'Y', data).effect).toBeCloseTo(3);
    expect(engine.estimateATT('X', 'Y', data).effect).toBeCloseTo(3);
  });

  it('compares the asked value of the treatment with all others', () => {
    const engine = new CausalInferenceEngine(graphOf('dose->Y'));
    const data = { dose: [0, 1, 2, 2], Y: [1, 3, 10, 12] };

    const effectOf = (dose: number | boolean) =>
      engine.computeInterventionalEffect({ target: 'Y', interventions: { dose } }, data).effect;

    expect(effectOf(2)).toBe(9);
    expect(effectOf(true)).toBeCloseTo(3 - 23 / 3);
    expect(effectOf(false)).toBeCloseTo(1 - 25 / 3);
  });

  it('compares the means of both arms over the rows both columns have', () => {
    const engine = new CausalInferenceEngine(graphOf('T->Y'));
    const data = { T: [1, 1, 0, 0, 0, 1], Y: [5, 7, 1, 2, 6] };

    for (const estimate of [
      engine.estimateATE('T', 'Y', data),
      engine.estimateATT('T', 'Y', data),
    ]) {
      expect(estimate.effect).toBeCloseTo(3);
      expect(estimate.standardError).toBeCloseTo(Math.sqrt(2 / 2 + 7 / 3));
    }
  });

  it.each<[string, string, Record<string, number[]>]>([
    ['the treatment is not in the data', 'X->Y', { Y: [1, 2] }],
    ['the outcome is not in the data', 'X->Y', { X: [0, 1] }],
    ['there are no rows', 'X->Y', { X: [], Y: [] }],
    ['a confounder is not in the data', 'Z->X Z->Y X->Y', { X: [1, 1, 0, 0], Y: [5, 5, 1, 1] }],
    ['no one was treated', 'Z->X Z->Y X->Y', { X: [0, 0], Y: [1, 2], Z: [0, 0] }],
    ['everyone was treated', 'X->Y', { X: [1, 1], Y: [1, 2] }],
    ['the outcome causes the treatment', 'Y->X', { X: [0, 1], Y: [1, 2] }],
  ])('has no number when %s', (_, edges, data) => {
    const engine = new CausalInferenceEngine(graphOf(edges));

    expect(engine.estimateATE('X', 'Y', data).effect).toBeNaN();
    expect(engine.estimateATT('X', 'Y', data).effect).toBeNaN();
  });

  describe('through the front door', () => {
    const smoking = graphOf('gene->smoking gene->cancer smoking->tar tar->cancer', {
      gene: { variableType: 'latent' },
    });

    it('sees past a common cause nobody measured', () => {
      const share = (likely: boolean) => (likely ? 3 : 1);
      const rows = [0, 1].flatMap((smoking) =>
        [0, 1].flatMap((gene) =>
          [0, 1].map((tar) => ({
            count: share(gene === smoking) * share(tar === smoking),
            values: { smoking, tar, cancer: 2 * tar + 3 * gene + 4 * tar * gene },
          }))
        )
      );
      const engine = new CausalInferenceEngine(smoking);

      const everyone = engine.estimateATE('smoking', 'cancer', table(rows));
      expect(everyone.adjustmentSet).toMatchObject({ type: 'frontdoor', variables: ['tar'] });
      expect(everyone.effect).toBeCloseTo(0.5 * (2 + 4 * 0.5));
      expect(engine.estimateATT('smoking', 'cancer', table(rows)).effect).toBeCloseTo(
        0.5 * (2 + 4 * 0.75)
      );
    });

    it('has no number when the treatment alone decides the mediator', () => {
      const engine = new CausalInferenceEngine(smoking);
      const data = { smoking: [0, 0, 1, 1], tar: [0, 0, 1, 1], cancer: [0, 1, 1, 1] };

      expect(engine.estimateATE('smoking', 'cancer', data).effect).toBeNaN();
    });
  });

  it('says whether the graph identifies the effect, with or without data', () => {
    const engine = new CausalInferenceEngine(graphOf('Z->X Z->Y X->Y'));
    const query = { target: 'Y', interventions: { X: 1 } };

    expect(engine.isIdentifiable('X', 'Y')).toMatchObject({
      identifiable: true,
      adjustmentSet: { type: 'backdoor', variables: ['Z'] },
    });
    expect(engine.computeInterventionalEffect(query)).toMatchObject({
      effect: NaN,
      isIdentifiable: true,
      adjustmentSet: { variables: ['Z'] },
    });

    engine.updateGraph(graphOf('Y->X'));
    expect(engine.isIdentifiable('X', 'Y').identifiable).toBe(false);
    expect(engine.computeInterventionalEffect(query)).toMatchObject({
      effect: NaN,
      isIdentifiable: false,
      adjustmentSet: { isValid: false },
    });
    expect(engine.estimateATT('X', 'Y', { X: [0, 1], Y: [0, 1] }).isIdentifiable).toBe(false);
  });
});

describe('questions about a graph', () => {
  it('counts the paths that make two variables dependent', () => {
    const engine = new CausalInferenceEngine(graphOf('X->M M->Y Z->X Z->Y'));

    expect(engine.checkConditionalIndependence('X', 'Y', ['Z'])).toEqual({
      independent: false,
      paths: 2,
      openPaths: 1,
    });
    expect(engine.checkConditionalIndependence('X', 'Y', ['Z', 'M'])).toEqual({
      independent: true,
      paths: 2,
      openPaths: 0,
    });
  });

  it.each<[string, string, string[]]>([
    ['moves the outcome through the treatment', 'I->X X->Y O->Y', ['I']],
    ['also acts on the outcome directly', 'I->X X->Y I->Y', []],
    ['also acts on the outcome another way', 'I->X X->Y I->Q Q->Y', []],
    ['has no effect on the treatment', 'X->Y X->I', []],
    ['helps where a common cause is hidden', 'I->X U->X U->Y X->Y', ['I']],
    ['shares a hidden cause with the outcome', 'I->X U->I U->Y X->Y', []],
  ])('looks for instruments among variables, one that %s', (_, edges, instruments) => {
    const engine = new CausalInferenceEngine(
      graphOf(edges, edges.includes('U') ? { U: { variableType: 'latent' } } : undefined)
    );

    expect(engine.findInstrumentalVariables('X', 'Y')).toEqual(instruments);
  });
});
