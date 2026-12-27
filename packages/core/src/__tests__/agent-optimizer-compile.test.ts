import { describe, it, expect, vi } from 'vitest';
import type { LLMBackend, RunResult } from '@cogitator-ai/types';
import { Agent } from '../agent';
import { AgentOptimizer, InMemoryTraceStore } from '../learning/index';
import type { TrainsetRunner } from '../learning/index';
import { traceOf } from './helpers/causal';

const llm: LLMBackend = {
  provider: 'openai',
  chat: vi.fn(),
  chatStream: vi.fn(),
};

function result(agent: Agent, input: string, output: string): RunResult {
  return {
    output,
    runId: `run_${input}`,
    agentId: agent.id,
    threadId: 't',
    usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10, cost: 0, duration: 1 },
    toolCalls: [],
    messages: [{ role: 'user', content: input }],
    trace: { traceId: `trace_${agent.instructions.length}_${input}`, spans: [] },
  };
}

/** Answers correctly only once the instructions ask for exact answers. */
function runner(): TrainsetRunner & { run: ReturnType<typeof vi.fn> } {
  return {
    run: vi.fn(async (agent: Agent, { input }: { input: string }) =>
      result(agent, input, agent.instructions.includes('exact') ? 'correct' : 'vague')
    ),
  };
}

function optimizerWith(cogitator?: TrainsetRunner, traceStore = new InMemoryTraceStore()) {
  const optimizer = new AgentOptimizer({
    llm,
    model: 'm',
    traceStore,
    ...(cogitator && { cogitator }),
  });
  vi.spyOn(optimizer.getMetricEvaluator(), 'evaluate').mockImplementation(async (trace) => ({
    score: trace.output === 'correct' ? 1 : 0.2,
    results: [],
    passed: trace.output === 'correct',
  }));
  vi.spyOn(optimizer.getInstructionOptimizer(), 'optimize').mockImplementation(
    async (_agentId, current) => ({
      originalInstructions: current,
      optimizedInstructions: `${current} Give exact answers.`,
      improvement: 0.3,
      gapsAddressed: [],
      candidatesEvaluated: 1,
      reasoning: 'answers were vague',
    })
  );
  return optimizer;
}

const trainset = [
  { input: 'q1', expected: 'correct' },
  { input: 'q2', expected: 'correct' },
];

describe('AgentOptimizer.compile', () => {
  it('runs the trainset before and after optimizing and reports the measured change', async () => {
    const cogitator = runner();
    const optimizer = optimizerWith(cogitator);
    const agent = new Agent({ name: 'qa', model: 'm', instructions: 'Answer.' });

    const outcome = await optimizer.compile(agent, trainset, { maxRounds: 1 });

    expect(outcome.errors).toEqual([]);
    expect(outcome.scoreBefore).toBeCloseTo(0.2);
    expect(outcome.scoreAfter).toBe(1);
    expect(outcome.improvement).toBeCloseTo(0.8);
    expect(outcome.instructionsAfter).toBe('Answer. Give exact answers.');
    expect(cogitator.run).toHaveBeenCalledTimes(4);
    expect(outcome.tracesEvaluated).toBe(4);
    expect(outcome.tokensUsed).toBe(40);
  });

  it('leaves examples whose run fails out of the score and reports them', async () => {
    const cogitator = runner();
    cogitator.run.mockImplementation(async (agent: Agent, options: { input: string }) => {
      if (options.input === 'q2') throw new Error('no answer');
      return result(agent, options.input, 'vague');
    });
    const optimizer = optimizerWith(cogitator);
    vi.mocked(optimizer.getInstructionOptimizer().optimize).mockRejectedValue(new Error('no idea'));
    const agent = new Agent({ name: 'qa', model: 'm', instructions: 'Answer.' });

    const outcome = await optimizer.compile(agent, trainset, { maxRounds: 1 });

    expect(outcome).toMatchObject({
      success: false,
      scoreBefore: 0.2,
      scoreAfter: 0.2,
      improvement: 0,
      instructionsAfter: 'Answer.',
      tracesEvaluated: 1,
      tokensUsed: 10,
      errors: [
        'Trainset run failed for "q2": no answer',
        'Instruction optimization failed: no idea',
      ],
    });
    expect(cogitator.run).toHaveBeenCalledTimes(2);
  });

  it('does not take instructions that are no improvement', async () => {
    const cogitator = runner();
    const optimizer = optimizerWith(cogitator);
    vi.mocked(optimizer.getInstructionOptimizer().optimize).mockResolvedValue({
      originalInstructions: 'Answer.',
      optimizedInstructions: 'Something else.',
      improvement: 0,
      gapsAddressed: [],
      candidatesEvaluated: 1,
      reasoning: '',
    });
    const agent = new Agent({ name: 'qa', model: 'm', instructions: 'Answer.' });

    const outcome = await optimizer.compile(agent, trainset, { maxRounds: 1 });

    expect(outcome).toMatchObject({ instructionsAfter: 'Answer.', improvement: 0 });
    expect(cogitator.run).toHaveBeenCalledTimes(2);
  });

  it('makes its best traces demos, some every round, and leaves the instructions alone', async () => {
    const traceStore = new InMemoryTraceStore();
    const agent = new Agent({ name: 'qa', model: 'm', instructions: 'Answer.' });
    for (const [id, score] of Object.entries({ weak: 0.79, good: 0.8, best: 1, better: 0.9 })) {
      await traceStore.store(traceOf([], { id, runId: id, agentId: agent.id, score }));
    }
    await traceStore.store(
      traceOf([], { id: 'demo', runId: 'demo', agentId: agent.id, score: 1, isDemo: true })
    );
    const optimizer = optimizerWith(undefined, traceStore);
    const compile = (maxRounds: number) =>
      optimizer.compile(agent, [], {
        maxRounds,
        maxBootstrappedDemos: 2,
        optimizeInstructions: false,
      });

    const first = await compile(1);
    const second = await compile(2);

    expect(first.demosAdded.map((demo) => demo.traceId)).toEqual(['best', 'better']);
    expect(second.demosAdded.map((demo) => demo.traceId)).toEqual(['good']);
    expect(first).toMatchObject({ success: true, instructionsAfter: 'Answer.', improvement: 0 });
    expect(first.scoreBefore).toBeCloseTo((0.79 + 0.8 + 1 + 0.9 + 1) / 5);
    expect(optimizer.getInstructionOptimizer().optimize).not.toHaveBeenCalled();
  });

  it('hands the stored traces to the instruction optimizer each round', async () => {
    const optimizer = optimizerWith(runner());
    const agent = new Agent({ name: 'qa', model: 'm', instructions: 'Answer.' });

    await optimizer.compile(agent, trainset, { maxRounds: 2 });

    const calls = vi.mocked(optimizer.getInstructionOptimizer().optimize).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[0][2]?.traces?.map((t) => t.input).sort()).toEqual(['q1', 'q2']);
  });

  it('says why a trainset cannot run and falls back to the estimate', async () => {
    const optimizer = optimizerWith();
    const agent = new Agent({ name: 'qa', model: 'm', instructions: 'Answer.' });

    const outcome = await optimizer.compile(agent, trainset, { maxRounds: 1 });

    expect(outcome.errors[0]).toContain('cogitator');
    expect(outcome.success).toBe(false);
  });

  it('estimates the score after from stored traces when there is no trainset', async () => {
    const optimizer = optimizerWith();
    const agent = new Agent({ name: 'qa', model: 'm', instructions: 'Answer.' });
    await optimizer.captureTrace(result(agent, 'q1', 'vague'), 'q1');

    const outcome = await optimizer.compile(agent, [], { maxRounds: 1 });

    expect(outcome.errors).toEqual([]);
    expect(outcome.scoreBefore).toBeCloseTo(0.2);
    expect(outcome.scoreAfter).toBeCloseTo(0.5);
    expect(outcome.improvement).toBeCloseTo(0.3);
    await optimizer.compile(agent, [], { maxRounds: 2 });
    expect((await optimizer.getStats(agent.id)).optimization).toMatchObject({
      runsOptimized: 2,
      averageImprovement: expect.closeTo((0.3 + 0.6) / 2),
    });
  });
});
