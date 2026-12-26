import { describe, expect, it } from 'vitest';
import { StreamWriter } from '../streaming/stream-writer.js';

const approval = {
  toolCallId: 'c1',
  toolName: 'refund',
  arguments: { id: 'A-1' },
  description: 'Refunds an order',
};
const interrupt = { id: 'i1', kind: 'input' as const, reason: 'pick', message: 'Which size?' };

async function written(drive: (writer: StreamWriter) => Promise<void>): Promise<string> {
  const { readable, writable } = new TransformStream<Uint8Array>();
  const text = new Response(readable).text();
  const writer = new StreamWriter(writable.getWriter());
  await drive(writer);
  await writer.close();
  return text;
}

describe('StreamWriter', () => {
  it('writes every event as one SSE data frame, the finish followed by [DONE]', async () => {
    const usage = { inputTokens: 5, outputTokens: 10, totalTokens: 15 };
    const text = await written(async (writer) => {
      await writer.start('m1', 't1');
      await writer.reasoningStart('r1');
      await writer.reasoningDelta('r1', 'Think');
      await writer.reasoningEnd('r1');
      await writer.textStart('x1');
      await writer.textDelta('x1', 'Hello');
      await writer.textEnd('x1');
      await writer.toolCallStart('c1', 'search');
      await writer.toolCallDelta('c1', '{"q":1}');
      await writer.toolCallEnd('c1');
      await writer.toolResult('tr1', 'c1', { found: true });
      await writer.approvalRequired('t1', [approval]);
      await writer.interruptRequired('t1', [interrupt]);
      await writer.error('broke', 'E1');
      await writer.finish('m1', usage, 't1');
    });

    expect(text.split('\n\n')).toEqual([
      ...[
        { type: 'start', messageId: 'm1', threadId: 't1' },
        { type: 'reasoning-start', id: 'r1' },
        { type: 'reasoning-delta', id: 'r1', delta: 'Think' },
        { type: 'reasoning-end', id: 'r1' },
        { type: 'text-start', id: 'x1' },
        { type: 'text-delta', id: 'x1', delta: 'Hello' },
        { type: 'text-end', id: 'x1' },
        { type: 'tool-call-start', id: 'c1', toolName: 'search' },
        { type: 'tool-call-delta', id: 'c1', argsTextDelta: '{"q":1}' },
        { type: 'tool-call-end', id: 'c1' },
        { type: 'tool-result', id: 'tr1', toolCallId: 'c1', result: { found: true } },
        { type: 'approval-required', threadId: 't1', approvals: [approval] },
        { type: 'interrupt-required', threadId: 't1', interrupts: [interrupt] },
        { type: 'error', message: 'broke', code: 'E1' },
        { type: 'finish', messageId: 'm1', usage, threadId: 't1' },
      ].map((event) => `data: ${JSON.stringify(event)}`),
      'data: [DONE]',
      '',
    ]);
  });

  it('leaves out empty deltas', async () => {
    const text = await written(async (writer) => {
      await writer.textDelta('x1', '');
      await writer.reasoningDelta('r1', '');
    });
    expect(text).toBe('');
  });

  it('writes nothing once closed, and closes twice without failing', async () => {
    const text = await written(async (writer) => {
      await writer.close();
      expect(writer.isClosed).toBe(true);
      await writer.start('late');
    });
    expect(text).toBe('');
  });

  it('counts as closed once a write fails', async () => {
    const { readable, writable } = new TransformStream<Uint8Array>();
    const writer = new StreamWriter(writable.getWriter());
    await readable.cancel(new Error('client gone'));

    await expect(writer.start('m')).rejects.toThrow('client gone');
    expect(writer.isClosed).toBe(true);
    await expect(writer.textDelta('t', 'ignored')).resolves.toBeUndefined();
  });
});
