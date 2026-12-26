import { describe, it, expect, vi, afterEach } from 'vitest';
import { z } from 'zod';
import type { CapabilityGap, Tool } from '@cogitator-ai/types';
import { GapAnalyzer, parseGapAnalysisResponse, type GapAnalysisContext } from '../tool-generation';
import { backend, promptOf, toolConfig } from './fixtures';

const gap = (name: string, over: Partial<CapabilityGap> = {}): CapabilityGap => ({
  id: name,
  description: `Missing ${name}`,
  requiredCapability: name,
  suggestedToolName: name,
  complexity: 'moderate',
  confidence: 0.6,
  ...over,
});

const tool = (name: string, description: string): Tool => ({
  name,
  description,
  parameters: z.object({}),
  execute: async () => null,
  toJSON: () => ({ name, description, parameters: { type: 'object', properties: {} } }),
});

function analyzerOf(gaps: CapabilityGap[], over = {}, answer = {}) {
  const llm = backend(() =>
    JSON.stringify({ hasGap: gaps.length > 0, gaps, canProceed: true, ...answer })
  );
  return {
    llm,
    analyzer: new GapAnalyzer({
      llm,
      model: 'm',
      maxTokens: 700,
      config: { ...toolConfig, ...over },
    }),
  };
}

const namesOf = async (
  gaps: CapabilityGap[],
  over = {},
  tools: Tool[] = [],
  context?: GapAnalysisContext
) => {
  const result = await analyzerOf(gaps, over).analyzer.analyze('do it', tools, context);
  return result.gaps.map(({ suggestedToolName }) => suggestedToolName);
};

afterEach(() => {
  vi.useRealTimers();
});

describe('GapAnalyzer', () => {
  it('drops gaps that are covered, unsure or too complex', async () => {
    const gaps = [
      gap('calc'),
      gap('sure', { confidence: 0.5 }),
      gap('unsure', { confidence: 0.49 }),
      gap('hard', { complexity: 'complex', confidence: 0.8 }),
    ];
    const calc = [tool('CALC', 'Calculates')];
    expect(await namesOf(gaps, {}, calc)).toEqual(['sure']);
    expect(await namesOf(gaps, { maxComplexity: 'complex' }, calc)).toEqual(['hard', 'sure']);
    expect(await namesOf(gaps, { maxComplexity: 'simple' })).toEqual([]);
  });

  it('puts simple, sure and repeated gaps first, up to the session limit', async () => {
    const gaps = [
      gap('late'),
      gap('simple', { complexity: 'simple' }),
      gap('sure', { confidence: 0.9 }),
      gap('again'),
    ];
    const context = { previousGaps: [gap('again')] };
    expect(await namesOf(gaps, {}, [], context)).toEqual(['sure', 'again', 'simple']);
    expect(await namesOf(gaps, { maxToolsPerSession: 1 })).toEqual(['sure']);
  });

  it('says whether the agent can go on with the tools it has', async () => {
    const calm = analyzerOf([]);
    expect((await calm.analyzer.analyze('do it', [])).analysis).toMatchObject({
      canProceedWithExisting: true,
      intentCoverage: 1,
      reasoning: 'All required capabilities are available with existing tools.',
    });
    const stuck = analyzerOf([gap('csv')]);
    const { analysis } = await stuck.analyzer.analyze('parse the numbers now', [
      tool('n', 'Adds numbers'),
      tool('x', 'the now'),
    ]);
    expect(analysis.canProceedWithExisting).toBe(false);
    expect(analysis.intentCoverage).toBeCloseTo(1 / 4 - 0.12);
    expect(analysis.reasoning).toBe(
      'Identified 1 capability gap(s):\n- Missing csv (confidence: 60%)'
    );
    const other = analyzerOf([], {}, { canProceed: false, alternativeApproach: 'Ask the user' });
    expect((await other.analyzer.analyze('x', [])).analysis).toMatchObject({
      canProceedWithExisting: false,
      reasoning: 'Ask the user',
    });
  });

  it('suggests tools that work together', async () => {
    const tools = [
      tool('csv', 'Parse CSV'),
      tool('json_format', 'JSON'),
      tool('units', 'Convert units'),
      tool('dates', 'convert dates'),
      tool('weather', 'Weather'),
    ];
    const suggest = async (intent: string, available = tools) =>
      (await analyzerOf([]).analyzer.analyze(intent, available)).analysis.suggestedCompositions;
    expect(await suggest('Transform this file')).toEqual([
      {
        tools: ['csv', 'json_format', 'units'],
        description: 'Combine csv + json_format + units + dates for transform',
      },
    ]);
    expect(await suggest('Read this file')).toEqual([]);
    expect(await suggest('Transform this file', tools.slice(0, 1))).toEqual([]);
  });

  it('shows the analyzer the tools, the instructions and the failures', async () => {
    const { analyzer, llm } = analyzerOf([]);
    await analyzer.analyze('CRC-32 of "abc"', [tool('crc32', 'Computes a CRC-32')], {
      instructions: ' Always call a tool. ',
      failedAttempts: ['crc failed'],
    });
    const [request] = llm.chat.mock.calls[0];
    expect(request).toMatchObject({ model: 'm', maxTokens: 700 });
    for (const part of [
      'CRC-32 of "abc"',
      '- crc32: Computes a CRC-32',
      '\nAlways call a tool.\n',
      '- crc failed',
    ]) {
      expect(promptOf(request)).toContain(part);
    }
  });

  it('asks again only when the question changed, a minute passed or the cache was cleared', async () => {
    vi.useFakeTimers();
    const { analyzer, llm } = analyzerOf([]);
    const calls = async (intent: string, tools: Tool[] = [], context?: GapAnalysisContext) => {
      await analyzer.analyze(intent, tools, context);
      return llm.chat.mock.calls.length;
    };
    const [a, b] = [tool('a', 'A'), tool('b', 'B')];
    expect(await calls('x', [a, b])).toBe(1);
    expect(await calls('x', [b, a])).toBe(1);
    expect(await calls('y', [a, b])).toBe(2);
    expect(await calls('x', [a])).toBe(3);
    expect(await calls('x', [a], { failedAttempts: ['a failed'] })).toBe(4);
    expect(await calls('x', [a], { instructions: 'one' })).toBe(5);
    expect(await calls('x', [a], { instructions: 'two' })).toBe(6);
    expect(await calls('x', [a], { previousGaps: [gap('g')] })).toBe(7);
    vi.advanceTimersByTime(59_999);
    expect(await calls('x', [a])).toBe(7);
    vi.advanceTimersByTime(1);
    expect(await calls('x', [a])).toBe(8);
    analyzer.clearCache();
    expect(await calls('x', [a])).toBe(9);
  });

  it('forgets the oldest answers when it holds too many', async () => {
    vi.useFakeTimers();
    const { analyzer, llm } = analyzerOf([]);
    for (let i = 0; i <= 100; i++) {
      await analyzer.analyze(`q${i}`, []);
      vi.advanceTimersByTime(1);
    }
    await analyzer.analyze('q20', []);
    expect(llm.chat).toHaveBeenCalledTimes(101);
    await analyzer.analyze('q19', []);
    expect(llm.chat).toHaveBeenCalledTimes(102);
  });
});

describe('parseGapAnalysisResponse', () => {
  it('fills in what the model left out and clamps the rest', () => {
    expect(
      parseGapAnalysisResponse(
        `Analysis: ${JSON.stringify({
          hasGap: true,
          gaps: [
            {
              id: 'g',
              requiredCapability: 'Split rows',
              suggestedToolName: 'CSV Parser',
              complexity: 'simple',
              confidence: 7,
              reasoning: 'Nothing reads CSV',
            },
            { complexity: 'huge', confidence: 'high' },
            { confidence: -1 },
          ],
          canProceed: false,
          alternativeApproach: 'Ask',
        })}`
      )
    ).toEqual({
      hasGap: true,
      gaps: [
        expect.objectContaining({
          id: 'g',
          requiredCapability: 'Split rows',
          suggestedToolName: 'csv_parser',
          reasoning: 'Nothing reads CSV',
          complexity: 'simple',
          confidence: 1,
        }),
        expect.objectContaining({
          id: 'gap_1',
          suggestedToolName: 'generated_tool_1',
          complexity: 'moderate',
          confidence: 0.5,
        }),
        expect.objectContaining({
          id: 'gap_2',
          confidence: 0,
          description: '',
          requiredCapability: '',
          reasoning: '',
        }),
      ],
      canProceed: false,
      alternativeApproach: 'Ask',
    });
  });

  it.each(['no json', '{broken}', '{"gaps": "none", "canProceed": 1}'])(
    'sees no gap in %j',
    (response) => {
      expect(parseGapAnalysisResponse(response)).toEqual({
        hasGap: false,
        gaps: [],
        canProceed: true,
      });
    }
  );
});
