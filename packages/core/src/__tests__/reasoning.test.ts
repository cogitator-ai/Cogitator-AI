import { describe, expect, it } from 'vitest';
import type { AgentContext, ThoughtBranch, ThoughtNode } from '@cogitator-ai/types';
import {
  BranchEvaluator,
  BranchGenerator,
  buildSynthesisPrompt,
  parseBranchResponse,
  parseEvaluationResponse,
} from '../reasoning';
import { InMemoryInsightStore } from '../reflection/insight-store';
import { ReflectionEngine } from '../reflection/reflection-engine';
import { answer, scriptedBackend, userTexts, type ScriptedTurn } from './helpers/scripted-backend';

const json = (value: unknown) => answer(JSON.stringify(value));
const down: ScriptedTurn = async () => {
  throw new Error('model is down');
};

const context: AgentContext = {
  agentId: 'a1',
  agentName: 'Test',
  runId: 'r1',
  threadId: 't1',
  goal: 'goal',
  iterationIndex: 0,
  previousActions: [],
  availableTools: ['search', 'calc'],
};

const branch = (
  thought: string,
  proposedAction: ThoughtBranch['proposedAction'] = { type: 'response', content: 'x' }
): ThoughtBranch => ({
  id: thought,
  parentId: null,
  thought,
  proposedAction,
  messagesSnapshot: [],
});
const call = (toolName: string): ThoughtBranch['proposedAction'] => ({
  type: 'tool_call',
  toolName,
  arguments: {},
});
const node = (thought: string, result: ThoughtNode['result']): ThoughtNode => ({
  id: `node of ${thought}`,
  parentId: null,
  depth: 2,
  branch: branch(thought),
  messages: [{ role: 'user', content: 'before' }],
  status: 'completed',
  cumulativeScore: 0,
  children: [],
  createdAt: 0,
  result,
});

describe('parseBranchResponse', () => {
  it.each([
    ['a tool call', { type: 'tool_call', toolName: 'calc', arguments: { expr: '2+2' } }],
    ['an answer', { type: 'response', content: '' }],
    ['a smaller goal', { type: 'sub_goal', goal: 'first part' }],
  ])('takes %s', (_, action) => {
    const branches = [{ thought: 'try it', action }];

    expect(parseBranchResponse(JSON.stringify({ branches }))).toEqual({ branches });
  });

  it.each([
    ['no thought', { action: { type: 'response', content: 'x' } }],
    ['an empty thought', { thought: '', action: { type: 'response', content: 'x' } }],
    ['a thought that is not text', { thought: 1, action: { type: 'response', content: 'x' } }],
    ['no action', { thought: 't' }],
    ['an action that is text', { thought: 't', action: 'response' }],
    ['an unknown action', { thought: 't', action: { type: 'shell', content: 'x' } }],
    ['a call of no tool', { thought: 't', action: { type: 'tool_call', arguments: {} } }],
    [
      'a call of an unnamed tool',
      { thought: 't', action: { type: 'tool_call', toolName: '', arguments: {} } },
    ],
    ['a call without arguments', { thought: 't', action: { type: 'tool_call', toolName: 'calc' } }],
    [
      'a call with text arguments',
      { thought: 't', action: { type: 'tool_call', toolName: 'calc', arguments: '2+2' } },
    ],
    [
      'a call with a list of arguments',
      { thought: 't', action: { type: 'tool_call', toolName: 'calc', arguments: [] } },
    ],
    ['an answer without text', { thought: 't', action: { type: 'response' } }],
    ['a smaller goal without text', { thought: 't', action: { type: 'sub_goal' } }],
    ['an empty smaller goal', { thought: 't', action: { type: 'sub_goal', goal: '' } }],
    ['nothing', null],
    ['text', 'just try'],
  ])('leaves out a branch with %s', (_, broken) => {
    const good = { thought: 'good', action: { type: 'response', content: 'x' } };

    expect(parseBranchResponse(JSON.stringify({ branches: [broken, good] }))?.branches).toEqual([
      good,
    ]);
  });

  it.each(['```json\n{"branches":[]}\n```', '```\n{"branches":[]}\n```', ' {"branches":[]} '])(
    'reads %j',
    (text) => {
      expect(parseBranchResponse(text)).toEqual({ branches: [] });
    }
  );

  it.each(['Let me think', '{"data":[]}', '{"branches":{}}', 'null'])(
    'finds no branches in %s',
    (text) => {
      expect(parseBranchResponse(text)).toBeNull();
    }
  );
});

describe('parseEvaluationResponse', () => {
  it.each([
    [
      'all its fields',
      { confidence: 0.85, progress: 0.4, novelty: 0.7, reasoning: 'good' },
      { confidence: 0.85, progress: 0.4, novelty: 0.7, reasoning: 'good' },
    ],
    [
      'numbers out of range',
      { confidence: 1.5, progress: -0.3, novelty: 2 },
      { confidence: 1, progress: 0, novelty: 1, reasoning: '' },
    ],
    [
      'numbers as text',
      { confidence: '0.9', progress: '1', novelty: null, reasoning: 5 },
      { confidence: 0.5, progress: 0.3, novelty: 0.5, reasoning: '' },
    ],
  ])('reads an evaluation with %s', (_, response, parsed) => {
    expect(parseEvaluationResponse(JSON.stringify(response))).toEqual(parsed);
  });

  it.each([
    '```json\n{"confidence":0.9}\n```',
    '```\n{"confidence":0.9}\n```',
    ' {"confidence":0.9} ',
  ])('reads %j', (text) => {
    expect(parseEvaluationResponse(text)?.confidence).toBe(0.9);
  });

  it.each(['great idea', 'null'])('finds no evaluation in %s', (text) => {
    expect(parseEvaluationResponse(text)).toBeNull();
  });
});

describe('BranchGenerator', () => {
  const generating = (turn: ScriptedTurn) => {
    const { backend, requests } = scriptedBackend([turn]);
    return { generator: new BranchGenerator(backend, 'm'), requests };
  };
  const answers = (...thoughts: string[]) =>
    json({
      branches: thoughts.map((thought) => ({ thought, action: { type: 'response', content: '' } })),
    });

  it('goes on from a node with as many branches as asked for', async () => {
    const { generator, requests } = generating(answers('a', 'b', 'c'));
    const parent = node('parent', { response: 'half of it' });

    const branches = await generator.generate(parent, 'the goal', 2, context, ['tried before']);

    expect(branches.map((each) => [each.thought, each.parentId])).toEqual([
      ['a', parent.id],
      ['b', parent.id],
    ]);
    expect(new Set(branches.map((each) => each.id)).size).toBe(2);
    branches[0].messagesSnapshot.pop();
    expect(branches[1].messagesSnapshot).toEqual(parent.messages);
    const [prompt] = userTexts(requests[0]);
    for (const part of ['the goal', 'parent', 'half of it', 'tried before', 'search, calc']) {
      expect(prompt).toContain(part);
    }
  });

  it('starts from the goal alone, or from a node that was not run yet', async () => {
    const { generator, requests } = generating(answers('a'));

    expect(await generator.generate(null, 'the goal', 1, context)).toMatchObject([
      { parentId: null, messagesSnapshot: [] },
    ]);
    await generator.generate(node('parent', undefined), 'the goal', 1, context);
    expect(userTexts(requests[1])[0]).toContain('Result: pending');
  });

  it.each([
    ['is not JSON', answer('let me think')],
    ['has no usable branch', json({ branches: [{ thought: 'x' }] })],
  ])('has one generic branch when the answer %s', async (_, turn) => {
    const { generator } = generating(turn);
    const parent = node('parent', { error: 'boom' });

    const branches = await generator.generate(parent, 'the goal', 3, context);

    expect(branches).toMatchObject([
      {
        parentId: parent.id,
        messagesSnapshot: parent.messages,
        proposedAction: { type: 'sub_goal', goal: 'the goal' },
      },
    ]);
    expect(branches[0].thought).toContain('the goal');
    expect(await generator.generate(null, 'the goal', 3, context)).toMatchObject([
      { parentId: null, messagesSnapshot: [] },
    ]);
  });
});

describe('BranchEvaluator', () => {
  const scoring = (turns: ScriptedTurn[], reflect = false, weights = {}) => {
    const { backend, requests } = scriptedBackend(turns);
    const insightStore = new InMemoryInsightStore();
    const reflectionEngine = new ReflectionEngine({
      llm: backend,
      insightStore,
      config: { enabled: true, reflectionModel: 'm' },
    });
    const evaluator = new BranchEvaluator({
      llm: backend,
      model: 'm',
      ...(reflect && { reflectionEngine }),
      ...weights,
    });
    return { evaluator, requests };
  };
  const judged = { confidence: 0.8, progress: 0.5, novelty: 0.1, reasoning: 'fine' };

  it.each([
    ['its own weights', {}, 0.5 * 0.8 + 0.3 * 0.5 + 0.2 * 0.1],
    ['given weights', { confidenceWeight: 0, progressWeight: 1, noveltyWeight: 2 }, 0.7],
  ])('puts the marks together by %s', async (_, weights, composite) => {
    const { evaluator, requests } = scoring([json(judged)], false, weights);

    const score = await evaluator.evaluate(branch('main'), 'the goal', context, [branch('other')]);

    expect(score).toEqual({ ...judged, composite: expect.closeTo(composite) });
    expect(userTexts(requests[0])[0]).toContain('OTHER APPROACHES BEING CONSIDERED:\n- other');
  });

  const searchWeb = branch('search the whole internet', call('search'));
  it.each<[string, ThoughtBranch[], number]>([
    ['nothing else is tried', [], 1],
    ['another tool is used for another reason', [branch('compute numbers', call('calc'))], 1],
    ['the same tool is used for another reason', [branch('look around', call('search'))], 0.5],
    [
      'another tool is used for the same reason',
      [branch('search whole internet', call('calc'))],
      0.5,
    ],
    ['the same is tried twice', [searchWeb, searchWeb], 0],
    ['one of two is the same', [searchWeb, branch('compute numbers', call('calc'))], 0.5],
    ['only half of the words are shared', [branch('search numbers', call('calc'))], 1],
    ['only short words are shared', [branch('the a of', call('calc'))], 1],
  ])('without a judge counts how new a branch is when %s', async (_, siblings, novelty) => {
    const { evaluator } = scoring([down]);

    const score = await evaluator.evaluate(searchWeb, 'goal', context, siblings);

    expect(score).toMatchObject({ confidence: 0.5, progress: 0.3, novelty });
    expect(score.composite).toBeCloseTo(0.5 * 0.5 + 0.3 * 0.3 + 0.2 * novelty);
  });

  it('scores every branch of a batch against the others', async () => {
    const { evaluator, requests } = scoring([
      json({ ...judged, confidence: 0.1 }),
      answer('no idea'),
      json({ ...judged, confidence: 0.3 }),
    ]);

    const scores = await evaluator.evaluateBatch(
      [branch('a'), branch('b'), branch('c')],
      'goal',
      context
    );

    expect([...scores].map(([id, score]) => [id, score.confidence])).toEqual([
      ['a', 0.1],
      ['b', 0.5],
      ['c', 0.3],
    ]);
    expect(userTexts(requests[1])[0]).toContain('CONSIDERED:\n- a\n- c\n');
  });

  it('lets reflection judge a tool call and the model anything else', async () => {
    const { evaluator, requests } = scoring(
      [json({ wasSuccessful: true, confidence: 0.9, reasoning: 'worked before' })],
      true
    );

    const score = await evaluator.evaluate(searchWeb, 'the goal', context);

    expect(score).toMatchObject({
      confidence: 0.9,
      progress: 0.5,
      novelty: 1,
      reasoning: 'worked before',
      composite: expect.closeTo(0.45 + 0.15 + 0.2),
    });
    expect(userTexts(requests[0])[0]).toContain('Tool: search');
    expect(userTexts(requests[0])[0]).toContain('is a good approach for: the goal');

    await evaluator.evaluate(branch('answer'), 'the goal', context);
    expect(userTexts(requests[1])[0]).toContain('PROPOSED APPROACH');
  });
});

it('asks for a final answer from what each step of a path gave', () => {
  const prompt = buildSynthesisPrompt('the goal', [
    node('first', { response: 'ten' }),
    node('second', { error: 'boom' }),
    node('third', undefined),
  ]);

  expect(prompt).toContain('ORIGINAL GOAL: the goal');
  expect(prompt.match(/Step \d|Thought: .*|Result: .*/g)).toEqual([
    'Step 1',
    'Thought: first',
    'Result: ten',
    'Step 2',
    'Thought: second',
    'Result: boom',
    'Step 3',
    'Thought: third',
    'Result: no result',
  ]);
});
