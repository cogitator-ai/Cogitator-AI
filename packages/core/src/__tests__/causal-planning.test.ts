import { describe, expect, it } from 'vitest';
import type { ThoughtBranch } from '@cogitator-ai/types';
import { CausalEffectPredictor, CausalExplainer, CausalPlanner } from '../causal';
import { causalContext, graphOf, toolStep, traceOf } from './helpers/causal';
import { answer, scriptedBackend, userTexts, type ScriptedTurn } from './helpers/scripted-backend';

const sure = answer('{"confidence": 0.9, "reasoning": "seen before"}');
const broken: ScriptedTurn = async () => {
  throw new Error('model is down');
};

describe('CausalEffectPredictor', () => {
  const predictor = (turn: ScriptedTurn = sure) => {
    const { backend, requests } = scriptedBackend([turn]);
    return { requests, predictor: new CausalEffectPredictor({ llmBackend: backend, model: 'm' }) };
  };

  it('follows the graph from what the action names to direct and side effects', async () => {
    const graph = graphOf(
      'deploy->release:causes:0.8:0.5 deploy->bugs:prevents:0.5 deploy->load:moderates:0.4 ' +
        'release->traffic:causes:0.75 release->slack:causes:0.5 weather->mood'
    );
    const { predictor: predict } = predictor();

    const effect = await predict.predictEffect('Deploy now', graph, causalContext());

    expect(effect).toMatchObject({ confidence: 0.9, reasoning: 'seen before' });
    expect(effect.effects).toEqual([
      {
        variable: 'release',
        expectedValue: true,
        probability: 0.4,
        mechanism: 'deploy causes release',
      },
      { variable: 'bugs', expectedValue: false, probability: 0.5, mechanism: expect.any(String) },
      { variable: 'load', expectedValue: 0.4, probability: 0.4, mechanism: expect.any(String) },
    ]);
    expect(effect.sideEffects.map((e) => [e.variable, e.expectedValue, e.unintended])).toEqual([
      ['traffic', true, true],
      ['slack', false, true],
    ]);
    expect(effect.sideEffects[0].probability).toBeCloseTo(0.8 * 0.75 * 0.8);
  });

  it.each<[string, string[]]>([
    ['send a letter', []],
    ['set the flag', []],
    ['deploys the app', ['release']],
    ['run_deploy({"env":"prod"})', ['release']],
    ['send data', ['report']],
    ['raise x', ['y']],
    ['raise xy', []],
    ['runDeploy now', ['release']],
  ])('finds what %j touches by whole words', async (action, variables) => {
    const graph = graphOf('deploy->release data_loss->report x->y');

    const { effects } = await predictor().predictor.predictEffect(action, graph, causalContext());

    expect(effects.map((effect) => effect.variable)).toEqual(variables);
  });

  it.each<[string, ScriptedTurn]>([
    ['is not JSON', answer('sounds fine')],
    ['is broken JSON', answer('{"confidence": ')],
    ['never comes', broken],
  ])('stays with the graph when the answer of the model %s', async (_, turn) => {
    const { predictor: predict } = predictor(turn);

    const effect = await predict.predictEffect('deploy', graphOf('deploy->up'), causalContext());

    expect(effect.confidence).toBe(0.5);
    expect(effect.effects.map((e) => e.variable)).toEqual(['up']);
  });

  it.each<[string, string, string, boolean]>([
    ['no effect on anything bad', 'deploy->up', 'low', true],
    ['a small chance of an error', 'deploy->error_rate:causes:0.3', 'low', true],
    ['a fair chance of an error', 'deploy->error_rate:causes:0.6', 'medium', true],
    ['a certain error', 'deploy->error_rate', 'high', true],
    ['an error it prevents', 'deploy->error_rate:prevents', 'low', true],
    ['two bad outcomes', 'deploy->error_rate deploy->data_loss', 'critical', false],
    ['an error and a likely side effect', 'deploy->crash deploy->up up->cost', 'critical', false],
    ['an unlikely side effect', 'deploy->up up->cost:causes:0.6', 'low', true],
    ['much of an influence on an error', 'deploy->error_rate:moderates:0.6', 'medium', true],
    ['little influence on an error', 'deploy->error_rate:moderates:0.4', 'low', true],
  ])('rates an action with %s', async (_, edges, riskLevel, isSafe) => {
    const { predictor: predict } = predictor();

    const safety = await predict.evaluateSafety('deploy', graphOf(edges), causalContext());

    expect(safety).toMatchObject({ riskLevel, isSafe });
    expect(safety.blockedReasons !== undefined).toBe(riskLevel === 'critical');
  });

  it('does not call an action safe when it is not sure of its effects', async () => {
    const { predictor: predict } = predictor(answer('{"confidence": 0.29}'));

    const safety = await predict.evaluateSafety('deploy', graphOf('deploy->up'), causalContext());

    expect(safety).toMatchObject({
      isSafe: false,
      riskLevel: 'low',
      recommendations: ['Gather more information before proceeding'],
    });
  });

  it('judges a side effect by the strongest way to it and warns of likely ones', async () => {
    const { predictor: predict } = predictor();
    const graph = graphOf(
      'deploy->a:causes:0.5 deploy->b:causes:0.9 a->cost b->cost b->noise a->noise ' +
        'b->heat:causes:0.6'
    );

    const safety = await predict.evaluateSafety('deploy', graph, causalContext());

    expect(
      Object.fromEntries(
        safety.predictedEffects.sideEffects.map((e) => [e.variable, e.probability])
      )
    ).toEqual({
      cost: expect.closeTo(0.9 * 0.8),
      noise: expect.closeTo(0.9 * 0.8),
      heat: expect.closeTo(0.9 * 0.6 * 0.8),
    });
    expect(safety.warnings).toEqual([
      expect.stringContaining('cost (72% probability)'),
      expect.stringContaining('noise (72% probability)'),
    ]);
  });

  it('goes by its own limits of risk and confidence', async () => {
    const { backend } = scriptedBackend([sure]);
    const strict = (maxRisk: number, minConfidence: number) =>
      new CausalEffectPredictor({
        llmBackend: backend,
        safetyThresholds: { maxRisk, minConfidence },
      }).evaluateSafety('deploy', graphOf('deploy->error_rate:causes:0.6'), causalContext());

    expect((await strict(0.31, 0.9)).isSafe).toBe(true);
    expect((await strict(0.3, 0.9)).isSafe).toBe(false);
    expect((await strict(0.31, 0.91)).isSafe).toBe(false);
  });

  it('predicts every branch of a tree under the id of the branch', async () => {
    const { predictor: predict } = predictor();
    const branch = (id: string, thought: string): ThoughtBranch => ({
      id,
      parentId: null,
      thought,
      proposedAction: { type: 'response', content: '' },
      messagesSnapshot: [],
    });

    const effects = await predict.predictEffectsBatch(
      [branch('b1', 'deploy'), branch('b2', 'rollback')],
      graphOf('deploy->up rollback->down'),
      causalContext()
    );

    expect([...effects].map(([id, e]) => [id, e.effects[0].variable])).toEqual([
      ['b1', 'up'],
      ['b2', 'down'],
    ]);
  });

  it('plays a scenario through and then up to three other treatments', async () => {
    const treatment = { variableType: 'treatment' as const };
    const { predictor: predict, requests } = predictor();

    const effects = await predict.whatIf(
      { action: 'deploy', conditions: { load: 5, tags: ['x', 'y'] } },
      graphOf('deploy->up', {
        deploy: treatment,
        scale: treatment,
        cache: treatment,
        patch: treatment,
        index: treatment,
      }),
      causalContext({ load: 1, region: 'eu' })
    );

    expect(effects.map((e) => e.action)).toEqual([
      'deploy',
      'Apply scale',
      'Apply cache',
      'Apply patch',
    ]);
    expect(userTexts(requests[0])[0]).toContain('{"load":5,"region":"eu","tags":"x,y"}');
  });
});

describe('CausalPlanner', () => {
  const planner = (
    turn: ScriptedTurn = sure,
    options: { maxPlanSteps?: number; maxAlternatives?: number } = {}
  ) => new CausalPlanner({ llmBackend: scriptedBackend([turn]).backend, ...options });

  it('ranks what acts on the goal and turns preventing causes off', () => {
    const graph = graphOf(
      'ci->deploy:causes:0.5 weak->deploy:causes:0.3 deploy->release:causes:0.9:0.9 ' +
        'tests->release:enables:0.8 outage->release:prevents:0.5:0.8 mood->release:moderates:0.2'
    );

    const byBoolean = planner().findInterventions('release', true, graph, causalContext());
    const byNumber = planner().findInterventions('release', 10, graph, causalContext());

    expect(byBoolean.map((i) => i.variable)).toEqual(['deploy', 'tests', 'outage', 'ci', 'mood']);
    expect(byBoolean.map((i) => i.effectiveness)).toEqual(
      [0.81, 0.8, 0.4, 0.36, 0.2].map((value) => expect.closeTo(value))
    );
    const values = (list: typeof byNumber) =>
      Object.fromEntries(list.map((i) => [i.variable, i.value]));
    expect(values(byBoolean)).toMatchObject({ deploy: true, tests: true, outage: false });
    expect(values(byNumber)).toMatchObject({ deploy: 1, tests: 1, outage: 0, mood: 1 });
    expect(
      planner()
        .findInterventions('release', false, graph, causalContext())
        .find((i) => i.variable === 'outage')?.value
    ).toBe(true);
  });

  it('rates a far cause by its strongest way to the goal', () => {
    const graph = graphOf(
      'far->a:causes:0.5 far->b:causes:0.9 away->b:causes:0.9 away->a:causes:0.5 ' +
        'a->release b->release'
    );

    const found = planner().findInterventions('release', true, graph, causalContext());

    expect(found.filter((i) => ['far', 'away'].includes(i.variable))).toEqual([
      { variable: 'far', value: true, effectiveness: expect.closeTo(0.72) },
      { variable: 'away', value: true, effectiveness: expect.closeTo(0.72) },
    ]);
  });

  it.each<[string, number | boolean, number | boolean]>([
    ['freeze->deploy:prevents deploy->release', true, false],
    ['freeze->deploy:prevents deploy->release', 1, 0],
    ['freeze->deploy:prevents deploy->release', false, true],
    ['freeze->guard:prevents guard->release:prevents', true, true],
    ['freeze->deploy deploy->release', false, false],
  ])('sets a far cause by what it does to the goal: %s = %j', (edges, goal, value) => {
    const found = planner().findInterventions('release', goal, graphOf(edges), causalContext());

    expect(found.find((i) => i.variable === 'freeze')?.value).toBe(value);
  });

  it('asks its own model for the effects of its steps', async () => {
    const { backend, requests } = scriptedBackend([sure]);

    await new CausalPlanner({ llmBackend: backend, model: 'mine' }).planForGoal(
      'release',
      true,
      graphOf('deploy->release'),
      causalContext()
    );

    expect(requests.map((request) => request.model)).toEqual(['mine', 'mine']);
  });

  it('counts neither the goal nor its own steps as unintended', async () => {
    const plan = await planner().planForGoal(
      'release',
      true,
      graphOf('build->pack pack->deploy deploy->release'),
      causalContext()
    );

    expect(plan.steps.map((step) => step.target)).toEqual(['build', 'pack', 'deploy']);
    expect(plan.robustness.vulnerabilities).toEqual([]);
    expect(plan.estimatedCost).toBe(3);
  });

  it('does not count a confounder it acts on, nor unlikely side effects, as risks', async () => {
    const graph = graphOf('season->deploy deploy->release release->traffic:causes:0.3', {
      season: { variableType: 'confounder' },
    });

    const plan = await planner().planForGoal('release', true, graph, causalContext());

    expect(plan.steps.map((step) => step.target)).toEqual(['season', 'deploy']);
    expect(plan.robustness.vulnerabilities.join()).not.toMatch(/confounder|traffic/);
  });

  it('has two backups at most, each with one step replaced', async () => {
    const treatment = { variableType: 'treatment' as const };
    const graph = graphOf(
      'x->one:causes:0.2 y->two:causes:0.2 z->three:causes:0.2 ' +
        'one->release:causes:0.9 two->release:causes:0.8 three->release:causes:0.7',
      { x: treatment, y: treatment, z: treatment }
    );

    const { robustness } = await planner().planForGoal('release', true, graph, causalContext());

    expect(robustness.backupPlans.map((plan) => plan.steps.map((step) => step.target))).toEqual([
      ['x', 'two', 'three'],
      ['one', 'y', 'three'],
    ]);
  });

  it('plans causes before what they act on, without forbidden and with required ones', async () => {
    const graph = graphOf('ci->build build->release:causes:0.9 hotfix->release docs->site');

    const plan = await planner().planForGoal('release', true, graph, causalContext(), {
      forbidden: ['hotfix'],
      required: ['docs', 'ci'],
    });

    expect(plan.steps.map((step) => [step.order, step.target])).toEqual([
      [1, 'ci'],
      [2, 'build'],
      [3, 'docs'],
    ]);
    expect(plan).toMatchObject({ goal: 'release', goalValue: true });
    expect(plan.reasoning).toBe('{"confidence": 0.9, "reasoning": "seen before"}');
  });

  it('adds up cost, chance and risks of a plan', async () => {
    const graph = graphOf(
      'gate->deploy:enables season->deploy deploy->release:causes:0.8:0.5 ' +
        'release->traffic:causes:0.625',
      { season: { variableType: 'confounder' } }
    );

    const plan = await planner().planForGoal('release', true, graph, causalContext(), {
      forbidden: ['gate', 'season'],
    });

    expect(plan.steps).toHaveLength(1);
    expect(plan.steps[0].preconditions).toEqual(['gate must be active']);
    expect(plan.expectedOutcome.probability).toBeCloseTo(0.4);
    expect(plan.expectedOutcome.confidence).toBeCloseTo(0.9);
    expect(plan.estimatedCost).toBeCloseTo(1 + 0.5 + 2 * 0.4);
    expect(plan.robustness.score).toBeCloseTo((1 - 0.4 * 0.3) * 0.9);
    expect(plan.robustness.vulnerabilities).toEqual([
      'Step 1: Risk of unintended traffic',
      'Uncontrolled confounder: season affects deploy',
    ]);
  });

  it('counts a step it is unsure of against the plan', async () => {
    const plan = await planner(answer('{"confidence": 0.5}')).planForGoal(
      'release',
      true,
      graphOf('deploy->release'),
      causalContext()
    );

    expect(plan.robustness).toMatchObject({
      score: 0.5,
      vulnerabilities: ['Step 1: Low confidence (50%)'],
    });
  });

  it('has a backup with the treatment behind a step in its place', async () => {
    const graph = graphOf('switch->deploy:causes:0.2 deploy->release', {
      switch: { variableType: 'treatment' },
    });

    const plan = await planner().planForGoal('release', true, graph, causalContext());

    expect(plan.steps.map((step) => step.target)).toEqual(['deploy']);
    expect(plan.steps[0].alternatives?.map((step) => step.target)).toEqual(['switch']);
    expect(
      plan.robustness.backupPlans.map((backup) => backup.steps.map((step) => step.target))
    ).toEqual([['switch']]);
    expect(
      (
        await planner(sure, { maxAlternatives: 0 }).planForGoal(
          'release',
          true,
          graph,
          causalContext()
        )
      ).robustness.backupPlans
    ).toEqual([]);
    const forbidding = await planner().planForGoal('release', true, graph, causalContext(), {
      forbidden: ['switch'],
    });
    expect(forbidding.robustness.backupPlans).toEqual([]);
  });

  it('keeps to its number of steps', async () => {
    const plan = await planner(sure, { maxPlanSteps: 2 }).planForGoal(
      'release',
      true,
      graphOf('one->release two->release three->release'),
      causalContext()
    );

    expect(plan.steps).toHaveLength(2);
  });

  it('has no chance for a goal that nothing acts on, and plans without a model', async () => {
    const plan = await planner(broken).planForGoal(
      'release',
      true,
      graphOf('release->traffic'),
      causalContext()
    );

    expect(plan).toMatchObject({
      steps: [],
      expectedOutcome: { probability: 0, confidence: 0 },
      estimatedCost: 0,
    });
    expect(plan.reasoning).toContain('release=true');
  });

  it('plans for several outcomes, the likeliest first', async () => {
    const plans = await planner().reverseEngineer(
      { sales: true, uptime: true },
      graphOf('promo->sales:causes:0.4 backup->uptime:causes:0.9'),
      causalContext()
    );

    expect(plans.map((plan) => plan.goal)).toEqual(['uptime', 'sales']);
  });
});

describe('CausalExplainer', () => {
  const explainer = (turn: ScriptedTurn = sure, maxRootCauses?: number) =>
    new CausalExplainer({ llmBackend: scriptedBackend([turn]).backend, maxRootCauses });

  const outage = () =>
    graphOf(
      'overload->queue:causes:0.8 queue->outage:causes:0.5:0.7 bug->outage:causes:0.3 ' +
        'season->outage:moderates:0.2 guard->outage:prevents:0.1:0.6',
      {
        overload: { variableType: 'treatment' },
        season: { variableType: 'confounder' },
        outage: { equation: { type: 'linear', coefficients: { queue: 1 } } },
      }
    );

  it('traces an outcome to where its causes start, the strongest first', async () => {
    const explanation = await explainer().explainCause(
      'outage',
      1,
      outage(),
      causalContext({ overload: 5, guard: 0 })
    );

    expect(
      explanation.rootCauses.map((c) => [c.variable, c.contribution, c.confidence, c.actionable])
    ).toEqual([
      ['overload', expect.closeTo(0.4), 0.9, true],
      ['bug', 0.3, 0.6, true],
      ['season', 0.2, 0.6, false],
      ['guard', 0.1, 0.9, true],
    ]);
    expect(explanation.rootCauses[0].path.nodes).toEqual(['overload', 'queue', 'outage']);
    expect(explanation.rootCauses.map((c) => c.suggestedIntervention)).toEqual([
      'Modify overload to change the outcome',
      'Adjust bug to modify the causal pathway',
      'Control for season to eliminate confounding',
      'Enable guard to prevent the effect',
    ]);
    expect(explanation.contributingFactors).toEqual([
      { variable: 'queue', contribution: 0.5, direction: 'positive' },
      { variable: 'bug', contribution: 0.3, direction: 'positive' },
      { variable: 'season', contribution: 0.2, direction: 'positive' },
      { variable: 'guard', contribution: 0.1, direction: 'negative' },
    ]);
    expect(explanation.confidence).toBeCloseTo(((2 * 0.9 + 2 * 0.6) / 4) * 0.7 + 0.3);
    expect(explanation.summary).toContain('primary cause of outage = 1 is overload (40%');
  });

  it('asks what would have happened without each direct cause', async () => {
    const { counterfactuals } = await explainer().explainCause(
      'outage',
      1,
      outage(),
      causalContext({ overload: 1, queue: 1, bug: 1, season: 1, guard: 0, outage: 1 })
    );

    expect(counterfactuals).toEqual([
      { change: 'If queue was 0 instead of 1', wouldPrevent: true, confidence: 0.7 },
      { change: 'If bug was 0 instead of 1', wouldPrevent: false, confidence: 1 },
      { change: 'If season was 0 instead of 1', wouldPrevent: false, confidence: 1 },
    ]);
  });

  it.each<[string, boolean, Record<string, boolean>, string[]]>([
    ['is there', true, {}, ['bug']],
    ['is there without what prevents it', true, { guard: false, bug: true }, ['guard', 'bug']],
    ['is absent', false, { guard: true, bug: true }, ['guard']],
    ['is absent and nobody looked why', false, {}, ['guard', 'bug']],
  ])('blames what pushed an effect to where it is, when it %s', async (_, value, seen, causes) => {
    const { rootCauses } = await explainer().explainCause(
      'outage',
      value,
      graphOf('guard->outage:prevents:0.9 bug->outage:causes:0.5'),
      causalContext(seen)
    );

    expect(rootCauses.map((cause) => cause.variable)).toEqual(causes);
  });

  it('goes by the strength of an edge when the effect has no equation', async () => {
    const { counterfactuals } = await explainer().explainCause(
      'outage',
      true,
      graphOf('lunch->outage:causes:0.1 bug->outage:causes:0.9 guard->outage:prevents:0.9'),
      causalContext({ lunch: true, bug: true, guard: true })
    );

    expect(counterfactuals.map((c) => c.wouldPrevent)).toEqual([false, true, false]);
  });

  it('compares a yes or no effect with what its equation gives', async () => {
    const graph = graphOf('bug->outage lunch->outage', {
      outage: { equation: { type: 'linear', coefficients: { bug: 1, lunch: 0.1 } } },
    });

    const { counterfactuals } = await explainer().explainCause(
      'outage',
      true,
      graph,
      causalContext({ bug: true, lunch: true })
    );

    expect(counterfactuals.map((c) => c.wouldPrevent)).toEqual([true, false]);
  });

  it('names no more root causes than asked for', async () => {
    const { rootCauses } = await explainer(sure, 2).explainCause(
      'outage',
      1,
      outage(),
      causalContext()
    );

    expect(rootCauses.map((c) => c.variable)).toEqual(['overload', 'bug']);
  });

  it.each([
    ['the graph does not know', 'fire'],
    ['nothing acts on', 'bug'],
  ])('admits that it cannot explain what %s', async (_, effect) => {
    const explanation = await explainer().explainCause(effect, true, outage(), causalContext());

    expect(explanation).toMatchObject({ rootCauses: [], counterfactuals: [], confidence: 0.1 });
    expect(explanation.summary).toContain('Unable to determine');
  });

  const failedRun = traceOf([toolStep('login'), toolStep('fetch', null, 'timed out')]);

  it('explains an error by what the model found in the trace', async () => {
    const found = answer(
      JSON.stringify({
        rootCauses: [
          { variable: 'network', description: 'no route', contribution: 0.8 },
          { variable: 'config', description: 'old host', actionable: false },
        ],
        causalChain: [{ from: 'network', to: 'fetch', mechanism: 'timeout' }],
        preventiveInterventions: [{ target: 'network', action: 'retry', expectedEffect: 'ok' }],
        reasoning: 'The host was gone',
      })
    );

    const explanation = await explainer(found).analyzeError(
      { message: 'boom' },
      failedRun,
      graphOf(''),
      causalContext()
    );

    expect(explanation).toMatchObject({ effectValue: 'boom', summary: 'The host was gone' });
    expect(
      explanation.rootCauses.map((c) => [
        c.variable,
        c.contribution,
        c.actionable,
        c.suggestedIntervention,
      ])
    ).toEqual([
      ['network', 0.8, true, 'retry'],
      ['config', 0.5, false, undefined],
    ]);
    expect(explanation.contributingFactors.map((f) => f.variable)).toEqual(['network']);
    expect(explanation.counterfactuals.map((c) => c.change)).toEqual(['network: retry']);
  });

  it('points at the failed step when the model gives no usable answer', async () => {
    const explain = (trace: typeof failedRun) =>
      explainer(answer('no idea')).analyzeError(
        { message: 'boom' },
        trace,
        graphOf(''),
        causalContext()
      );

    const explanation = await explain(failedRun);
    expect(explanation.rootCauses.map((c) => c.mechanism)).toEqual(['Step "fetch({})" failed']);
    expect(explanation.confidence).toBe(0.3);
    expect((await explain(traceOf([toolStep('login')]))).rootCauses).toEqual([]);
  });

  it('credits a success to the steps that lead to it in the graph', async () => {
    const graph = graphOf(
      'login->access:causes:0.5 access->report search->report:causes:0.9 fetch->report mail->inbox'
    );

    const explanation = await explainer().analyzeSuccess(
      'report',
      traceOf([
        toolStep('login'),
        toolStep('search'),
        toolStep('mail'),
        toolStep('fetch', null, 'timed out'),
      ]),
      graph
    );

    expect(explanation.rootCauses.map((c) => [c.variable, c.contribution])).toEqual([
      ['search', 0.9],
      ['login', 0.5],
    ]);
  });
});
