import { describe, it, expect, vi } from 'vitest';
import {
  faithfulness,
  relevance,
  coherence,
  helpfulness,
  contextRelevance,
  llmMetric,
  bindJudgeContext,
} from '../metrics/llm-judge';
import type { EvalCaseResult } from '../metrics/types';
import type { JudgeContext } from '../metrics/llm-judge';

function answered(output: string, evalCase: Partial<EvalCaseResult['case']> = {}): EvalCaseResult {
  return { case: { input: 'test input', ...evalCase }, output, duration: 100 };
}

function judgeAnswering(output: string, usage?: Record<string, number>): JudgeContext {
  return {
    cogitator: { run: vi.fn().mockResolvedValue({ output, ...(usage && { usage }) }) },
    judgeConfig: { model: 'openai/gpt-6-luna', temperature: 0 },
  };
}

function promptOf(judge: JudgeContext): string {
  return (judge.cogitator.run as ReturnType<typeof vi.fn>).mock.calls[0][0].input as string;
}

describe('LLM judge metrics', () => {
  it.each([
    { make: faithfulness, name: 'faithfulness' },
    { make: relevance, name: 'relevance' },
    { make: coherence, name: 'coherence' },
    { make: helpfulness, name: 'helpfulness' },
    { make: contextRelevance, name: 'contextRelevance', asks: 'how relevant they are' },
  ])('$name asks about its own quality, under its name or one given', async (one) => {
    const judge = judgeAnswering('{"score": 0.85, "reasoning": "Good"}');
    const result = answered('Paris', { context: { doc: 'text' } });

    expect(await bindJudgeContext(one.make(), judge)(result)).toEqual({
      name: one.name,
      score: 0.85,
      details: 'Good',
    });
    expect(promptOf(judge)).toContain(one.asks ?? `evaluating the ${one.name}`);

    const renamed = bindJudgeContext(one.make({ name: 'mine' }), judge);
    expect(renamed.metricName).toBe('mine');
    expect((await renamed(result)).name).toBe('mine');
  });

  it('asks with a prompt of your own', async () => {
    const judge = judgeAnswering('{"score": 0.8, "reasoning": "Professional tone"}');
    const tone = llmMetric({ name: 'tone', prompt: 'Rate the professionalism of the response' });

    expect(await bindJudgeContext(tone, judge)(answered('Dear user'))).toMatchObject({
      name: 'tone',
      score: 0.8,
    });
    expect(promptOf(judge)).toMatch(/^Rate the professionalism of the response\n/);
    expect(promptOf(judge)).toContain('<response>\nDear user\n</response>');
  });

  it('shows the judge the case, with its context and expected answer when it has them', async () => {
    const full = judgeAnswering('{"score": 0.2, "reasoning": "Invents a number"}');
    await bindJudgeContext(
      faithfulness(),
      full
    )(
      answered('The council voted 8 to 1.', {
        input: 'Write the lede',
        expected: 'A lede',
        context: { dossier: 'The council voted 7 to 2.', sources: ['minutes', 'report'] },
      })
    );

    const prompt = promptOf(full);
    expect(prompt).toContain('<input>\nWrite the lede\n</input>');
    expect(prompt).toContain('<context>\ndossier: The council voted 7 to 2.');
    expect(prompt).toContain('"minutes"');
    expect(prompt).toContain('<expected>\nA lede\n</expected>');
    expect(prompt.indexOf('<context>')).toBeLessThan(prompt.indexOf('<response>\nThe council'));

    const bare = judgeAnswering('{"score": 1, "reasoning": "ok"}');
    await bindJudgeContext(faithfulness(), bare)(answered('out'));
    expect(promptOf(bare)).not.toContain('</context>');
    expect(promptOf(bare)).not.toContain('</expected>');
  });

  it('reports what the judge used, and not a usage without a cost', async () => {
    const usage = { inputTokens: 3, outputTokens: 2, totalTokens: 5, cost: 0.001 };
    const scoreWith = (reported: Record<string, number>) =>
      bindJudgeContext(faithfulness(), judgeAnswering('{"score": 1}', reported))(answered('a'));

    expect((await scoreWith(usage)).usage).toEqual(usage);
    expect((await scoreWith({ inputTokens: 3, outputTokens: 2, totalTokens: 5 })).usage).toBe(
      undefined
    );
  });

  it('scores 0 with the error of a judge that throws', async () => {
    const judge: JudgeContext = {
      cogitator: { run: vi.fn().mockRejectedValue(new Error('rate limited')) },
      judgeConfig: { model: 'm', temperature: 0 },
    };

    expect(await bindJudgeContext(faithfulness(), judge)(answered('a'))).toEqual({
      name: 'faithfulness',
      score: 0,
      details: 'judge error: rate limited',
      error: 'rate limited',
    });
  });
});

describe('judge verdict parsing', () => {
  const scoreOf = (output: string) =>
    bindJudgeContext(faithfulness(), judgeAnswering(output))(answered('a'));

  it.each([
    ['a string score', '{"score": " 0.8 "}', 0.8],
    ['a fenced block', 'Sure:\n```json\n{"score": 0.8}\n```\nA score of 0.2 {harsh} is wrong', 0.8],
    ['a later fenced block', '```\nnotes\n```\n```{"score": 0.8}```\nNot {a} score of 0.2', 0.8],
    ['an object inside prose', 'My verdict is {"score": 0.8}, a score of 0.2 is harsh', 0.8],
    ['a score above the scale', '{"score": 1.5}', 1],
    ['a score below the scale', '{"score": -0.3}', 0],
    ['prose', 'The score is 0.75 because the answer was good', 0.75],
    ['a label after another number', 'There is 1 factual error. Score: 0.4', 0.4],
    ['the last label', 'A first score: 1 was too generous. Final score: 0.6', 0.6],
    ['a label repeated without a number', 'Score: 0.4. That score stands', 0.4],
    ['a fraction', 'Score: 4/5', 0.8],
    ['a spaced fraction', 'score = 4 / 5', 0.8],
    ['a score of N', 'I give it a score of 0.5', 0.5],
    ['a quoted label', 'It is "score": "0.5", roughly', 0.5],
    ['a whole number ending a sentence', 'Score: 1.', 1],
    ['a negative label', 'Score: -1', 0],
  ])('reads %s', async (_, output, expected) => {
    const score = await scoreOf(output);

    expect(score.score).toBe(expected);
    expect(score.error).toBeUndefined();
  });

  it.each([
    ['prose without a score', 'I think the answer has 1 problem.'],
    ['JSON without a score', '{"rating": 0.9, "reasoning": "Great"}'],
    ['a score in words', '{"score": "high", "reasoning": "Great"}'],
    ['an empty score', '{"score": ""}'],
    ['a fraction of nothing', 'Score: 4/0'],
  ])('counts %s as a failed judgement, not as a score', async (_, output) => {
    expect(await scoreOf(output)).toEqual({
      name: 'faithfulness',
      score: 0,
      details: 'could not parse judge response',
      error: 'could not parse judge response',
    });
  });
});

describe('retrieval-aware judge metrics', () => {
  const passages = [
    { id: 'c1', content: 'Paris is the capital of France.', source: 'facts.txt' },
    { content: 'France is in Europe.' },
  ];

  function withRetrieval(context?: Record<string, unknown>): EvalCaseResult {
    return {
      case: { input: 'capital of France?', ...(context && { context }) },
      output: 'Paris',
      duration: 1,
      retrieved: passages,
    };
  }

  it('contextRelevance judges the input against the retrieved passages', async () => {
    const judge = judgeAnswering('{"score": 0.8, "reasoning": "on topic"}');
    const bound = bindJudgeContext(contextRelevance(), judge);

    const score = await bound(withRetrieval({ notes: 'ignored' }));

    expect(score).toEqual({ name: 'contextRelevance', score: 0.8, details: 'on topic' });
    const prompt = promptOf(judge);
    expect(prompt).toContain(
      '<input>\ncapital of France?\n</input>\n<passages>\n<passage index="1" source="facts.txt">\nParis is the capital of France.\n</passage>\n<passage index="2">\nFrance is in Europe.\n</passage>\n</passages>'
    );
    expect(prompt).not.toContain('ignored');
    expect(prompt).not.toContain('</response>');
  });

  it('contextRelevance falls back to the case context, and skips a case with neither', async () => {
    const judge = judgeAnswering('{"score": 1, "reasoning": "ok"}');
    const bound = bindJudgeContext(contextRelevance(), judge);

    await bound({ case: { input: 'q', context: { doc: 'some text' } }, output: 'a', duration: 1 });
    expect(promptOf(judge)).toContain('<context>\ndoc: some text\n</context>');

    const skipped = await bound({ case: { input: 'q' }, output: 'a', duration: 1 });
    expect(skipped).toEqual({
      name: 'contextRelevance',
      score: 0,
      details: 'no retrieved passages or context to judge',
    });
    expect(judge.cogitator.run).toHaveBeenCalledTimes(1);
  });

  it('faithfulness reads the retrieved passages when there are some, the context otherwise', async () => {
    const withPassages = judgeAnswering('{"score": 1, "reasoning": "ok"}');
    await bindJudgeContext(faithfulness(), withPassages)(withRetrieval({ notes: 'case context' }));
    expect(promptOf(withPassages)).toContain('<passage index="1" source="facts.txt">\nParis');
    expect(promptOf(withPassages)).not.toContain('case context');
    expect(promptOf(withPassages)).toContain('<response>\nParis\n</response>');

    const withContext = judgeAnswering('{"score": 1, "reasoning": "ok"}');
    await bindJudgeContext(
      faithfulness(),
      withContext
    )({
      case: { input: 'q', context: { notes: 'case context' } },
      output: 'a',
      duration: 1,
    });
    expect(promptOf(withContext)).toContain('<context>\nnotes: case context\n</context>');
  });

  it('relevance keeps judging with the case context', async () => {
    const judge = judgeAnswering('{"score": 1, "reasoning": "ok"}');
    await bindJudgeContext(relevance(), judge)(withRetrieval({ notes: 'case context' }));
    expect(promptOf(judge)).toContain('<context>\nnotes: case context\n</context>');
    expect(promptOf(judge)).not.toContain('</passages>');
  });
});

describe('judging multi-turn cases', () => {
  const conversation: EvalCaseResult = {
    case: {
      input: 'My name is Ada.',
      turns: ['I live in Paris.', 'Where do I live?'],
      expected: 'Paris',
    },
    output: 'You live in Paris.',
    duration: 1,
    turns: [
      { input: 'My name is Ada.', output: 'Nice to meet you, Ada.' },
      { input: 'I live in Paris.', output: 'Paris is lovely.' },
      { input: 'Where do I live?', output: 'You live in Paris.' },
    ],
    retrieved: [{ content: 'Ada lives in Paris.' }],
  };

  it('shows the judge the conversation and marks the last user message', async () => {
    const judge = judgeAnswering('{"score": 1, "reasoning": "ok"}');
    await bindJudgeContext(relevance(), judge)(conversation);

    expect(promptOf(judge)).toContain(
      '<conversation>\n<turn role="user">\nMy name is Ada.\n</turn>\n<turn role="assistant">\nNice to meet you, Ada.\n</turn>\n<turn role="user">\nI live in Paris.\n</turn>\n<turn role="assistant">\nParis is lovely.\n</turn>\n</conversation>\n<input>\nWhere do I live?\n</input>\n<expected>\nParis\n</expected>\n<response>\nYou live in Paris.\n</response>'
    );
    expect(promptOf(judge)).toContain('which is the <input> the response answers');
    expect(promptOf(judge)).not.toContain('<input>\nMy name is Ada.');
  });

  it('gives contextRelevance the conversation with the passages', async () => {
    const judge = judgeAnswering('{"score": 1, "reasoning": "ok"}');
    await bindJudgeContext(contextRelevance(), judge)(conversation);

    expect(promptOf(judge)).toContain(
      '<input>\nWhere do I live?\n</input>\n<passages>\n<passage index="1">\nAda lives in Paris.\n</passage>\n</passages>'
    );
    expect(promptOf(judge)).toContain('<turn role="user">\nI live in Paris.\n</turn>');
  });
});
