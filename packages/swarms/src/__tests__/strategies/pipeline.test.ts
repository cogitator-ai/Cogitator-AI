import { describe, it, expect, beforeEach } from 'vitest';
import type { PipelineConfig, PipelineGateConfig, SwarmEvent } from '@cogitator-ai/types';
import { PipelineStrategy, resolvePipelineConfig } from '../../strategies/pipeline';
import { MockCoordinator } from './__mocks__/mock-coordinator';
import { createMockAgent, createMockSwarmAgent } from './__mocks__/mock-helpers';

describe('PipelineStrategy', () => {
  let coordinator: MockCoordinator;

  beforeEach(() => {
    coordinator = new MockCoordinator();
  });

  /**
   * Runs a pipeline whose stages answer with the given outputs in order, the last one again
   * and again. A stage named in `gates` is a gate.
   */
  function pipeline(outputs: Record<string, string[]>, config: Partial<PipelineConfig> = {}) {
    const stages = Object.entries(outputs).map(([name, answers]) => {
      let call = 0;
      coordinator.addAgent(createMockSwarmAgent(`${name}-agent`));
      coordinator.setAgentResponse(
        `${name}-agent`,
        () => answers[Math.min(call++, answers.length - 1)]
      );
      return {
        name,
        agent: createMockAgent(`${name}-agent`),
        ...(config.gates?.[name] && { gate: true }),
      };
    });
    return new PipelineStrategy(coordinator, { stages, ...config }).execute({
      input: 'start',
      context: { tenant: 'acme' },
    });
  }

  const stagesRun = () => coordinator.getCalls().map((c) => c.agent.replace('-agent', ''));

  const gate = (
    onFail: PipelineGateConfig['onFail'],
    condition: PipelineGateConfig['condition'] = (output) => String(output).startsWith('good'),
    maxRetries = 2
  ): PipelineGateConfig => ({ condition, onFail, maxRetries });

  it('should throw when no stages are provided', () => {
    expect(() => new PipelineStrategy(coordinator, { stages: [] })).toThrow(
      'Pipeline strategy requires at least one stage'
    );
  });

  it('should run the stages in order, each on the output of the one before', async () => {
    const result = await pipeline({ draft: ['a draft'], edit: ['an edit'], print: ['a book'] });

    expect(stagesRun()).toEqual(['draft', 'edit', 'print']);
    const [first, second, third] = coordinator.getCalls();
    expect(first.input).toBe('start');
    expect(second.input).toContain('Previous stage output:\na draft\n');
    expect(second.input).toContain('Your task as the edit stage');
    expect(third.input).toContain('Previous stage output:\nan edit\n');
    expect(result.output).toBe('a book');
    expect(result.pipelineOutputs).toEqual(
      new Map([
        ['draft', 'a draft'],
        ['edit', 'an edit'],
        ['print', 'a book'],
      ])
    );
    expect([...result.agentResults].map(([name, r]) => [name, r.output])).toEqual([
      ['draft', 'a draft'],
      ['edit', 'an edit'],
      ['print', 'a book'],
    ]);
  });

  it('should tell every stage where in the pipeline it is', async () => {
    await pipeline({ draft: ['a draft'], edit: ['good'] }, { gates: { edit: gate('abort') } });

    const [first, second] = coordinator.getCalls().map((c) => c.context);
    expect(first).toMatchObject({
      tenant: 'acme',
      pipelineContext: {
        stageIndex: 0,
        stageName: 'draft',
        totalStages: 2,
        isFirstStage: true,
        isLastStage: false,
        previousOutputs: {},
      },
      stageInstructions: expect.stringContaining('Stage 1 of 2'),
    });
    expect(first?.stageInstructions).not.toContain('QUALITY GATE');
    expect(second).toMatchObject({
      pipelineContext: {
        isFirstStage: false,
        isLastStage: true,
        previousOutputs: { draft: 'a draft' },
      },
      stageInstructions: expect.stringContaining('QUALITY GATE'),
    });
  });

  it('should build the input of every stage with stageInput', async () => {
    await pipeline(
      { draft: ['a draft'], edit: ['an edit'] },
      {
        stageInput: (previous, stage, context) =>
          `${context.stageIndex} ${stage.name}: ${String(previous)} of ${String(context.input)}`,
      }
    );

    expect(coordinator.getCalls().map((c) => c.input)).toEqual([
      '0 draft: start of start',
      '1 edit: a draft of start',
    ]);
  });

  it('should report stages and gates as events and on the blackboard', async () => {
    const events: SwarmEvent[] = [];
    coordinator.events.on('*', (e) => {
      events.push(e);
    });

    await pipeline(
      { draft: ['bad'], edit: ['good'] },
      {
        gates: { draft: gate('skip'), edit: gate('abort') },
      }
    );

    expect(events.map((e) => [e.type, e.data])).toEqual([
      ['pipeline:stage', { index: 0, name: 'draft', total: 2 }],
      ['pipeline:gate:fail', { stage: 'draft', reason: 'Gate condition failed' }],
      ['pipeline:stage:complete', { index: 0, name: 'draft' }],
      ['pipeline:stage', { index: 1, name: 'edit', total: 2 }],
      ['pipeline:gate:pass', { stage: 'edit' }],
      ['pipeline:stage:complete', { index: 1, name: 'edit' }],
    ]);
    expect(coordinator.blackboard.read('pipeline')).toEqual({
      stages: ['draft', 'edit'],
      currentStage: 1,
      currentStageName: 'edit',
      completed: ['draft', 'edit'],
      failed: [],
    });
  });

  describe('gates', () => {
    it('should abort the pipeline before the next stage', async () => {
      await expect(
        pipeline({ draft: ['bad'], edit: ['x'] }, { gates: { draft: gate('abort') } })
      ).rejects.toThrow("Pipeline aborted at gate 'draft': Gate condition failed");
      expect(stagesRun()).toEqual(['draft']);
    });

    it('should go on with the output of a failed gate on skip', async () => {
      const result = await pipeline(
        { draft: ['bad'], edit: ['done'] },
        { gates: { draft: gate('skip') } }
      );

      expect(result.output).toBe('done');
      expect(coordinator.getLastCall()?.input).toContain('bad');
    });

    it('should count a condition that throws as failed', async () => {
      const failing = gate('abort', () => {
        throw new Error('oops');
      });

      await expect(pipeline({ draft: ['good'] }, { gates: { draft: failing } })).rejects.toThrow(
        "Pipeline aborted at gate 'draft'"
      );
    });

    it('should check only stages marked as a gate, and pass a gate without a condition', async () => {
      const agent = createMockAgent('a');
      coordinator.addAgent(createMockSwarmAgent('a'));
      coordinator.setAgentResponse('a', 'An error occurred');

      const result = await new PipelineStrategy(coordinator, {
        stages: [
          { name: 'unmarked', agent },
          { name: 'marked', agent, gate: true },
        ],
        gates: { unmarked: gate('abort') },
      }).execute({ input: 'x' });
      const { output } = await new PipelineStrategy(coordinator, {
        stages: [{ name: 'marked', agent, gate: true }],
      }).execute({ input: 'x' });

      expect(result.output).toBe('An error occurred');
      expect(output).toBe('An error occurred');
    });

    describe('retry-previous', () => {
      it('should run the stage before again on its own input, then the gate', async () => {
        const result = await pipeline(
          { plan: ['a plan'], draft: ['draft 1', 'draft 2'], check: ['bad', 'good'] },
          { gates: { check: gate('retry-previous') } }
        );

        expect(result.output).toBe('good');
        expect(stagesRun()).toEqual(['plan', 'draft', 'check', 'draft', 'check']);
        const [, , , draftAgain, checkAgain] = coordinator.getCalls();
        expect(draftAgain.input).toContain('a plan');
        expect(checkAgain.input).toContain('draft 2');
        expect(coordinator.blackboard.read('pipeline')).toMatchObject({ failed: ['check'] });
      });

      it.each([
        ['the first stage itself when it is the gate', { draft: ['bad', 'good'] }, 'draft'],
        [
          'the first stage when the second is the gate',
          { draft: ['a draft'], check: ['bad', 'good'] },
          'check',
        ],
      ])('should give the original input to %s', async (_name, outputs, gated) => {
        const result = await pipeline(outputs, { gates: { [gated]: gate('retry-previous') } });

        expect(result.output).toBe('good');
        expect(coordinator.getCallsFor('draft-agent').map((c) => c.input)).toEqual([
          'start',
          'start',
        ]);
      });

      it('should abort after maxRetries, counting anew in every run', async () => {
        const gates = { check: gate('retry-previous') };
        const strategy = new PipelineStrategy(coordinator, {
          stages: [
            { name: 'draft', agent: createMockAgent('draft-agent') },
            { name: 'check', agent: createMockAgent('check-agent'), gate: true },
          ],
          gates,
        });
        coordinator.addAgent(createMockSwarmAgent('draft-agent'));
        coordinator.addAgent(createMockSwarmAgent('check-agent'));

        for (let run = 1; run <= 2; run++) {
          await expect(strategy.execute({ input: 'x' })).rejects.toThrow(
            "Pipeline aborted at gate 'check': Max retries (2) exceeded"
          );
          expect(coordinator.getCallsFor('check-agent')).toHaveLength(3 * run);
        }
      });
    });

    describe('goto', () => {
      it('should go on from the named stage, back or forward', async () => {
        const back = await pipeline(
          { plan: ['p'], draft: ['d'], check: ['bad', 'good'], print: ['done'] },
          { gates: { check: gate('goto:plan') } }
        );
        expect(back.output).toBe('done');
        expect(stagesRun()).toEqual(['plan', 'draft', 'check', 'plan', 'draft', 'check', 'print']);

        coordinator.reset();
        await pipeline(
          { check: ['bad'], fix: ['f'], print: ['done'] },
          { gates: { check: gate('goto:print') } }
        );
        expect(stagesRun()).toEqual(['check', 'print']);
        expect(coordinator.getLastCall()?.input).toContain('bad');
      });

      it('should give the first stage its task again, with the output that failed', async () => {
        await pipeline(
          { draft: ['d'], check: ['too long', 'good'] },
          { gates: { check: gate('goto:draft') } }
        );

        const [first, second] = coordinator.getCallsFor('draft-agent').map((c) => c.input);
        expect(first).toBe('start');
        expect(second).toMatch(/^start\n[^]*too long$/);
      });

      it('should abort a cycle after three jumps per stage', async () => {
        await expect(
          pipeline({ draft: ['d'], check: ['bad'] }, { gates: { check: gate('goto:draft') } })
        ).rejects.toThrow('exceeded max goto jumps (6), possible cycle detected');
        expect(coordinator.getCallsFor('check-agent')).toHaveLength(7);
      });

      it('should abort when there is no such stage', async () => {
        await expect(
          pipeline({ only: ['bad'] }, { gates: { only: gate('goto:nowhere') } })
        ).rejects.toThrow("Target stage 'nowhere' not found");
      });
    });
  });
});

describe('resolvePipelineConfig', () => {
  const stage = (name: string) => ({ name, agent: createMockAgent(name) });
  const gates = {
    a: { condition: () => true, onFail: 'abort', maxRetries: 0 },
  } satisfies PipelineConfig['gates'];

  it('should take the stages from either place and the gates from pipeline', () => {
    const stages = [stage('a')];
    const base = { name: 'p', strategy: 'pipeline' } as const;

    expect(resolvePipelineConfig({ ...base, stages })).toEqual({ stages });
    expect(resolvePipelineConfig({ ...base, pipeline: { stages, gates } })).toEqual({
      stages,
      gates,
    });
    expect(resolvePipelineConfig({ ...base, stages, pipeline: { stages: [], gates } })).toEqual({
      stages,
      gates,
    });
    expect(resolvePipelineConfig(base)).toEqual({ stages: [] });
  });

  it('should refuse two different lists of stages', () => {
    const both = (top: string[], nested: string[]) => () =>
      resolvePipelineConfig({
        name: 'p',
        strategy: 'pipeline',
        stages: top.map(stage),
        pipeline: { stages: nested.map(stage) },
      });

    expect(both(['a', 'b'], ['a', 'c'])).toThrow('Pipeline stages are configured twice');
    expect(both(['a'], ['a', 'b'])).toThrow('Pipeline stages are configured twice');
    expect(both(['a', 'b'], ['a', 'b'])().stages.map((s) => s.name)).toEqual(['a', 'b']);
  });
});
