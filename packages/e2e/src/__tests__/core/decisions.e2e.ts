import { describe, expect, it } from 'vitest';
import { Cogitator } from '@cogitator-ai/core';

const apiKey = process.env.OPENROUTER_API_KEY;
const JEV = 'openrouter/typesafe/jev-1.13';

const questions = {
  team: {
    type: 'choice',
    instructions: 'Which support team should answer this message?',
    criteria: {
      billing: 'Payments, invoices, charges and refunds',
      technical: 'Bugs, crashes, errors and how the product works',
      sales: 'Plans, pricing and buying more seats',
    },
  },
  spam: {
    type: 'noul',
    instructions: 'Is this message spam rather than a customer writing in?',
    criteria: {
      true: 'Advertising, scams or nonsense',
      false: 'A real customer with a real question',
    },
  },
  urgency: {
    type: 'score',
    instructions: 'How urgently should the team answer it?',
    criteria: ['can wait', 'this week', 'today'],
  },
} as const;

describe.skipIf(!apiKey)('decision models on OpenRouter', () => {
  const cog = new Cogitator({ llm: { providers: { openrouter: { apiKey: apiKey ?? '' } } } });

  it('answers every type of question with probabilities and a cost', async () => {
    const result = await cog.decide({
      model: JEV,
      state:
        'I was charged twice for my subscription this month, please refund one of the payments.',
      questions,
    });
    expect(result.answers.team.choice).toBe('billing');
    expect(result.answers.spam.probability).toBeLessThan(0.5);
    expect(result.answers.spam.value).toBe(false);
    expect(typeof result.answers.urgency.score).toBe('number');
    expect(result.usage.inputTokens).toBeGreaterThan(0);
    expect(result.usage.cost).toBeGreaterThanOrEqual(0);
    expect(result.usage.priced).toBe(true);
  }, 60_000);

  it('tells spam apart', async () => {
    const result = await cog.decide({
      model: JEV,
      state: 'BUY CHEAP WATCHES NOW!!! click http://cheap-watches.example',
      questions: { spam: questions.spam },
    });
    expect(result.answers.spam.value).toBe(true);
  }, 60_000);
});
