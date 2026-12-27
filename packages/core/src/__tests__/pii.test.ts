import { describe, it, expect, vi } from 'vitest';
import type {
  ChatRequest,
  ChatResponse,
  ChatStreamChunk,
  LLMBackend,
  Message,
} from '@cogitator-ai/types';
import { ErrorCode } from '@cogitator-ai/types';
import { z } from 'zod';
import { PiiMasker, PiiMaskingBackend, PiiVault } from '../security/pii';
import { Cogitator } from '../cogitator';
import { Agent } from '../agent';
import { tool } from '../tool';

const masker = new PiiMasker();
const types = (text: string) => masker.find(text).map((f) => f.type);

describe('PII detection', () => {
  it.each([
    ['Write to anna.smith+news@example.co.uk', ['email']],
    ['Call +1 415 555 0132 or (415) 555-0132', ['phone', 'phone']],
    ['Card 4111 1111 1111 1111, exp 12/29', ['credit_card']],
    ['Cards 5555-5555-5555-4444 and 378282246310005', ['credit_card', 'credit_card']],
    ['Old card 4222222222222', ['credit_card']],
    ['IBAN DE89 3704 0044 0532 0130 00', ['iban']],
    ['IBAN NO93 8601 1117 947', ['iban']],
    ['SSN 123-45-6789', ['ssn']],
    ['Server at 192.168.1.10', ['ip_address']],
    [
      'key sk-ant-api03-abcdefghijklmnopqrstuvwxyz and AKIAIOSFODNN7EXAMPLE',
      ['api_key', 'api_key'],
    ],
  ])('finds personal data in %j', (text, expected) => {
    expect(types(text)).toEqual(expected);
  });

  it.each([
    'Order 1234567890 shipped on 2026-10-03 for $1,299.00',
    'Card 4111 1111 1111 1112 fails the checksum',
    'Version 999.1.1.1 is not an address',
    'IBAN DE00 3704 0044 0532 0130 00 has a wrong checksum',
    'Tracking +12 3456 7890 1234 5678 has too many digits for a phone',
  ])('leaves %j alone', (text) => {
    expect(types(text)).toEqual([]);
  });

  it('finds custom kinds and only the built-in kinds asked for', () => {
    const custom = new PiiMasker({
      detect: ['email'],
      custom: [{ type: 'customer_id', pattern: /CUS-\d{6}/ }],
    });

    expect(
      custom.find('CUS-123456 at a@b.io, card 4111 1111 1111 1111').map((f) => f.type)
    ).toEqual(['customer_id', 'email']);
  });

  it('takes the longer of two findings that overlap, and both when they only touch', () => {
    const custom = new PiiMasker({
      detect: ['email'],
      custom: [
        { type: 'login', pattern: /ann/ },
        { type: 'badge', pattern: /B\d/ },
      ],
    });

    expect(custom.find('ann@example.com')).toEqual([{ type: 'email', value: 'ann@example.com' }]);
    expect(custom.find('B1B2').map((f) => f.value)).toEqual(['B1', 'B2']);
  });

  it('hides the whole of a value another one ends, and what no detector sees of either', () => {
    const vault = new PiiVault();
    const text = 'ann@corp.io, bob.ann@corp.io, _ann@corp.io_ and $1';

    const masked = masker.mask(text, vault);

    expect(masked).not.toMatch(/ann|bob/);
    expect(vault.restore(masked)).toBe(text);
  });

  it('does not mask a placeholder it has just put in', () => {
    const digits = new PiiMasker({
      detect: ['email'],
      custom: [{ type: 'pin', pattern: /\b1\b/ }],
    });
    const vault = new PiiVault();

    const masked = digits.mask('a@b.io has 1', vault);

    expect(masked).toBe('[EMAIL_1] has [PIN_1]');
    expect(vault.restore(masked)).toBe('a@b.io has 1');
  });

  it('gives a value the same placeholder every time and restores it', () => {
    const vault = new PiiVault();
    const masked = masker.mask('a@b.io wrote to c@d.io, then a@b.io again', vault);

    expect(masked).toBe('[EMAIL_1] wrote to [EMAIL_2], then [EMAIL_1] again');
    expect(vault.restore(masked)).toBe('a@b.io wrote to c@d.io, then a@b.io again');
    expect(vault.restore('[EMAIL_9] stays')).toBe('[EMAIL_9] stays');
  });

  it('restores more than nine values of a kind', () => {
    const vault = new PiiVault();
    const text = Array.from({ length: 11 }, (_, i) => `user${i + 10}@b.io`).join(' ');
    const masked = masker.mask(text, vault);

    expect(masked).toContain('[EMAIL_11]');
    expect(vault.restore(masked)).toBe(text);
  });
});

function scripted(
  respond: (request: ChatRequest) => ChatResponse,
  stream: Array<string | ChatStreamChunk['delta']> = []
) {
  const requests: ChatRequest[] = [];
  const backend: LLMBackend = {
    provider: 'openai',
    chat: vi.fn(async (request: ChatRequest) => {
      requests.push(request);
      return respond(request);
    }),
    chatStream: vi.fn(async function* (request: ChatRequest): AsyncGenerator<ChatStreamChunk> {
      requests.push(request);
      for (const piece of stream) {
        yield { id: 's', delta: typeof piece === 'string' ? { content: piece } : piece };
      }
      yield { id: 's', delta: {}, finishReason: 'stop' };
    }),
  };
  return { backend, requests };
}

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const user = (content: string): Message => ({ role: 'user', content });

describe('PiiMaskingBackend', () => {
  it('sends placeholders and returns the real values', async () => {
    const onDetect = vi.fn();
    const { backend, requests } = scripted(() => ({
      id: 'r',
      content: 'I will email [EMAIL_1].',
      toolCalls: [{ id: 'c', name: 'send', arguments: { to: '[EMAIL_1]', cc: ['[PHONE_1]'] } }],
      finishReason: 'tool_calls',
      usage,
    }));

    const response = await new PiiMaskingBackend(backend, { onDetect }).chat({
      model: 'm',
      messages: [user('Email ann@example.com, call +44 20 7946 0958')],
    });

    expect(requests[0].messages[0].content).toBe('Email [EMAIL_1], call [PHONE_1]');
    expect(response.content).toBe('I will email ann@example.com.');
    expect(response.toolCalls?.[0].arguments).toEqual({
      to: 'ann@example.com',
      cc: ['+44 20 7946 0958'],
    });
    expect(onDetect).toHaveBeenCalledWith({ email: 1, phone: 1 });
  });

  it('keeps placeholders in redact mode', async () => {
    const { backend } = scripted(() => ({
      id: 'r',
      content: 'Noted [EMAIL_1].',
      finishReason: 'stop',
      usage,
    }));

    const response = await new PiiMaskingBackend(backend, { mode: 'redact' }).chat({
      model: 'm',
      messages: [user('ann@example.com')],
    });

    expect(response.content).toBe('Noted [EMAIL_1].');
  });

  it('masks text parts, tool calls and nested arguments of the history, and leaves the rest', async () => {
    const { backend, requests } = scripted(() => ({
      id: 'r',
      content: 'ok',
      reasoning: 'They are [EMAIL_1].',
      finishReason: 'stop',
      usage,
    }));
    const image = { type: 'image_url' as const, image_url: { url: 'https://example.com/a.png' } };
    const call = (to: string) => ({
      id: 'c',
      name: 'send',
      arguments: { to: [to], count: 2, cc: null, meta: { from: to } },
    });
    const history = (to: string): Message[] => [
      { role: 'user', content: [{ type: 'text', text: `I am ${to}` }, image] },
      { role: 'assistant', content: '', toolCalls: [call(to)] } as Message,
    ];

    const response = await new PiiMaskingBackend(backend, {}).chat({
      model: 'm',
      messages: history('ann@example.com'),
    });

    expect(requests[0].messages).toEqual(history('[EMAIL_1]'));
    expect(response.reasoning).toBe('They are ann@example.com.');
  });

  it('reports nothing when there is nothing to hide', async () => {
    const onDetect = vi.fn();
    const { backend } = scripted(() => ({ id: 'r', content: '', finishReason: 'stop', usage }));

    await new PiiMaskingBackend(backend, { onDetect }).chat({
      model: 'm',
      messages: [user('Hello')],
    });

    expect(onDetect).not.toHaveBeenCalled();
  });
});

describe('PiiMaskingBackend streams', () => {
  const deltas = async (
    pieces: Array<string | ChatStreamChunk['delta']>,
    config: ConstructorParameters<typeof PiiMaskingBackend>[1] = {},
    said = 'ann@example.com'
  ) => {
    const { backend } = scripted(
      () => ({ id: 'r', content: '', finishReason: 'stop', usage }),
      pieces
    );
    const seen: Array<ChatStreamChunk['delta']> = [];
    for await (const chunk of new PiiMaskingBackend(backend, config).chatStream({
      model: 'm',
      messages: [user(said)],
    })) {
      seen.push(chunk.delta);
    }
    return seen;
  };
  const joined = (seen: Array<ChatStreamChunk['delta']>, field: 'content' | 'reasoning') =>
    seen.map((delta) => delta[field] ?? '').join('');

  it('restores placeholders split across chunks, of the text and of the reasoning', async () => {
    const seen = await deltas([
      'Mail sent to [EM',
      { reasoning: 'So [EMAIL' },
      'AIL_1',
      { reasoning: '_1] it is' },
      '] and [',
      'nothing else]',
    ]);

    expect(joined(seen, 'content')).toBe('Mail sent to ann@example.com and [nothing else]');
    expect(joined(seen, 'reasoning')).toBe('So ann@example.com it is');
  });

  it('gives out at the end what looked like a placeholder and never became one', async () => {
    const seen = await deltas(['See [EMAIL', { reasoning: 'or [EM' }]);

    expect(joined(seen, 'content')).toBe('See [EMAIL');
    expect(joined(seen, 'reasoning')).toBe('or [EM');
  });

  it('holds back only a bracket that may still become a placeholder', async () => {
    const long = `[${'word '.repeat(10)}`;

    expect(await deltas(['no bracket', 'closed [x] here', long])).toEqual([
      { content: 'no bracket' },
      { content: 'closed [x] here' },
      { content: long },
      {},
    ]);
  });

  it('restores the arguments of streamed tool calls', async () => {
    const [delta] = await deltas([
      { toolCalls: [{ id: 'c', name: 'send', arguments: { to: '[EMAIL_1]' } }, { id: 'd' }] },
    ]);

    expect(delta.toolCalls).toEqual([
      { id: 'c', name: 'send', arguments: { to: 'ann@example.com' } },
      { id: 'd' },
    ]);
  });

  it('passes the stream on as it is in redact mode, or when nothing was hidden', async () => {
    expect(joined(await deltas(['To [EMAIL_1]'], { mode: 'redact' }), 'content')).toBe(
      'To [EMAIL_1]'
    );
    expect(await deltas(['To [EMAIL', '_1]'], {}, 'Hello')).toEqual([
      { content: 'To [EMAIL' },
      { content: '_1]' },
      {},
    ]);
  });
});

describe('PII in agent runs', () => {
  const sent: string[] = [];
  const sendEmail = tool({
    name: 'send_email',
    description: 'Send an email',
    parameters: z.object({ to: z.string(), body: z.string() }),
    execute: async ({ to }) => {
      sent.push(to);
      return `sent to ${to}`;
    },
  });
  const agent = new Agent({
    name: 'mailer',
    model: 'mock/m',
    instructions: 'Send emails.',
    tools: [sendEmail],
  });

  function mailerBackend() {
    return scripted((request) =>
      request.messages.some((m) => m.role === 'tool')
        ? {
            id: 'r2',
            content: `Done: ${String(request.messages.at(-1)?.content)}`,
            finishReason: 'stop',
            usage,
          }
        : {
            id: 'r1',
            content: '',
            toolCalls: [
              { id: 'c1', name: 'send_email', arguments: { to: '[EMAIL_1]', body: 'Hi' } },
            ],
            finishReason: 'tool_calls',
            usage,
          }
    );
  }

  it('never shows the provider the values while tools and the user get them', async () => {
    sent.length = 0;
    const { backend, requests } = mailerBackend();
    const cog = new Cogitator({ llm: { backends: { mock: backend } }, security: { pii: {} } });

    const result = await cog.run(agent, { input: 'Email bob@corp.io a hello' });

    expect(sent).toEqual(['bob@corp.io']);
    expect(result.output).toBe('Done: "sent to bob@corp.io"');
    expect(JSON.stringify(requests)).not.toContain('bob@corp.io');
    expect(requests[1].messages.at(-1)?.content).toBe('"sent to [EMAIL_1]"');
    await cog.close();
  });

  it('refuses input with personal data in block mode', async () => {
    const { backend } = mailerBackend();
    const cog = new Cogitator({
      llm: { backends: { mock: backend } },
      security: { pii: { mode: 'block' } },
    });

    await expect(cog.run(agent, { input: 'Email bob@corp.io' })).rejects.toMatchObject({
      code: ErrorCode.PII_DETECTED,
      details: { types: ['email'] },
    });
    expect(backend.chat).not.toHaveBeenCalled();
    await cog.close();
  });
});
