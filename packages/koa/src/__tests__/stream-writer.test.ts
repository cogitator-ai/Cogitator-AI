import { describe, expect, it } from 'vitest';
import { parseSseFrames } from '@cogitator-ai/server-shared';
import Koa from 'koa';
import type { AddressInfo } from 'node:net';
import { KoaStreamWriter } from '../streaming/index.js';
import { serve } from './local-server.js';

const approval = {
  toolCallId: 'call-1',
  toolName: 'refund',
  description: 'Refunds an order',
  arguments: { id: 'A-1' },
};
const interrupt = { id: 'int-1', kind: 'input', reason: 'pick', message: 'Which one?' } as const;
const usage = { inputTokens: 5, outputTokens: 10, totalTokens: 15 };

async function written(drive: (writer: KoaStreamWriter) => void): Promise<Response> {
  const app = new Koa();
  app.use((ctx) => {
    ctx.respond = false;
    ctx.res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const writer = new KoaStreamWriter(ctx);
    drive(writer);
    writer.close();
  });
  const { port } = (await serve(app)).address() as AddressInfo;
  return fetch(`http://127.0.0.1:${port}/`);
}

describe('KoaStreamWriter', () => {
  it('writes each event as an SSE frame, skips empty deltas and ends with [DONE]', async () => {
    const res = await written((writer) => {
      void writer.start('msg-1', 'thread-1');
      void writer.reasoningStart('rsn-1');
      void writer.reasoningDelta('rsn-1', '');
      void writer.reasoningDelta('rsn-1', 'hmm');
      void writer.reasoningEnd('rsn-1');
      void writer.textStart('txt-1');
      void writer.textDelta('txt-1', '');
      void writer.textDelta('txt-1', 'line one\nline two');
      void writer.textEnd('txt-1');
      void writer.toolCallStart('call-1', 'refund');
      void writer.toolCallDelta('call-1', '{"id":');
      void writer.toolCallEnd('call-1');
      void writer.toolResult('res-1', 'call-1', { ok: true });
      void writer.approvalRequired('thread-1', [approval]);
      void writer.interruptRequired('thread-1', [interrupt]);
      void writer.workflowEvent('node_started', { node: 'a' });
      void writer.swarmEvent('agent_started', { agent: 'b' });
      void writer.error('Slow down', 'LLM_RATE_LIMITED');
      void writer.finish('msg-1', usage);
    });

    const body = await res.text();
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    expect(parseSseFrames(body).map((frame) => frame.event)).toEqual([
      { type: 'start', messageId: 'msg-1', threadId: 'thread-1' },
      { type: 'reasoning-start', id: 'rsn-1' },
      { type: 'reasoning-delta', id: 'rsn-1', delta: 'hmm' },
      { type: 'reasoning-end', id: 'rsn-1' },
      { type: 'text-start', id: 'txt-1' },
      { type: 'text-delta', id: 'txt-1', delta: 'line one\nline two' },
      { type: 'text-end', id: 'txt-1' },
      { type: 'tool-call-start', id: 'call-1', toolName: 'refund' },
      { type: 'tool-call-delta', id: 'call-1', argsTextDelta: '{"id":' },
      { type: 'tool-call-end', id: 'call-1' },
      { type: 'tool-result', id: 'res-1', toolCallId: 'call-1', result: { ok: true } },
      { type: 'approval-required', threadId: 'thread-1', approvals: [approval] },
      { type: 'interrupt-required', threadId: 'thread-1', interrupts: [interrupt] },
      { type: 'workflow', event: 'node_started', data: { node: 'a' } },
      { type: 'swarm', event: 'agent_started', data: { agent: 'b' } },
      { type: 'error', message: 'Slow down', code: 'LLM_RATE_LIMITED' },
      { type: 'finish', messageId: 'msg-1', usage },
    ]);
    expect(body.endsWith('data: [DONE]\n\n')).toBe(true);
  });

  it('writes nothing once closed', async () => {
    let closed: boolean | undefined;
    const res = await written((writer) => {
      void writer.start('msg-1');
      writer.close();
      closed = writer.isClosed;
      void writer.textDelta('txt-1', 'late');
      void writer.error('late');
      void writer.finish('msg-1');
    });
    const body = await res.text();
    expect(closed).toBe(true);
    expect(parseSseFrames(body).map((frame) => frame.event.type)).toEqual(['start']);
    expect(body).not.toContain('[DONE]');
  });
});
