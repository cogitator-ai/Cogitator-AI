import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseSSEFrames, parseSSEStream, type SSEFrame } from '../client/sse-parser.js';
import type { StreamEvent } from '../streaming/protocol.js';

function createReader(chunks: Array<string | Uint8Array>): ReadableStreamDefaultReader<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(typeof chunk === 'string' ? encoder.encode(chunk) : chunk);
      }
      controller.close();
    },
  }).getReader();
}

async function events(chunks: Array<string | Uint8Array>): Promise<StreamEvent[]> {
  const read: StreamEvent[] = [];
  for await (const event of parseSSEStream(createReader(chunks))) read.push(event);
  return read;
}

const START = '{"type":"start","messageId":"m"}';
const DELTA = '{"type":"text-delta","id":"t","delta":"Hi"}';
const start = { type: 'start', messageId: 'm' };
const delta = { type: 'text-delta', id: 't', delta: 'Hi' };

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('parseSSEStream', () => {
  it.each([
    ['several events of one chunk', [`data: ${START}\n\ndata: ${DELTA}\n\n`], [start, delta]],
    ['an event split across chunks', ['data: {"type":"sta', 'rt","messageId":"m"}\n\n'], [start]],
    ['no space after the colon', [`data:${START}\n\n`], [start]],
    ['CRLF line ends', [`data: ${START}\r\n\r\ndata: [DONE]\r\n`], [start]],
    [
      'a payload of several data lines',
      ['data: {"type":"start",\ndata: "messageId":"m"}\n\n'],
      [start],
    ],
    ['one event per line without a blank line', [`data: ${START}\ndata: ${DELTA}`], [start, delta]],
    ['a last event without its line end', [`data: ${START}`], [start]],
  ])('reads %s', async (_name, chunks, expected) => {
    expect(await events(chunks)).toEqual(expected);
  });

  it.each([
    ['what comes after [DONE]', [`data: ${START}\n\ndata: [DONE]\n\ndata: ${DELTA}\n\n`]],
    ['a [DONE] without its line end', [`data: ${START}\n\ndata: [DONE]`]],
    ['comments', [`: keep-alive\n\n: ping\ndata: ${START}\n\n`]],
    ['broken JSON', [`data: {broken\n\ndata: ${START}\n\ndata: {broken`]],
    ['other fields', [`event: ping\nretry: 5\ndata: ${START}\n\nevent: ping`]],
  ])('leaves out %s', async (_name, chunks) => {
    expect(await events(chunks)).toEqual([start]);
  });

  it('decodes a character split across chunks', async () => {
    const bytes = new TextEncoder().encode(
      'data: {"type":"text-delta","id":"t","delta":"привет"}\n\n'
    );
    const split = bytes.indexOf(0xd0) + 1;
    expect(await events([bytes.slice(0, split), bytes.slice(split)])).toEqual([
      { type: 'text-delta', id: 't', delta: 'привет' },
    ]);
  });
});

describe('parseSSEFrames', () => {
  async function ids(chunks: string[]): Promise<Array<string | undefined>> {
    const read: SSEFrame[] = [];
    for await (const frame of parseSSEFrames(createReader(chunks))) read.push(frame);
    return read.map((frame) => frame.id);
  }

  it.each([
    ['the id written before its data', [`id: s:1\ndata: ${START}\n\n`], ['s:1']],
    ['the id written after its data, as Hono writes it', [`data: ${START}\nid: s:2\n\n`], ['s:2']],
    [
      'the last id when it carries none, as EventSource does',
      [`id: s:3\ndata: ${START}\n\ndata: ${DELTA}\n\n`],
      ['s:3', 's:3'],
    ],
    [
      'no id after an empty id field, and none with NUL',
      [`id: s:4\ndata: ${START}\n\nid\ndata: ${START}\n\nid: s:\u00005\ndata: ${START}\n\n`],
      ['s:4', undefined, undefined],
    ],
    ['an id split across chunks, with CRLF', ['id: s:', `6\r\ndata: ${START}\r\n\r\n`], ['s:6']],
    ['no id where the server sends none', [`data: ${START}\n\n`], [undefined]],
  ])('gives an event %s', async (_name, chunks, expected) => {
    expect(await ids(chunks)).toEqual(expected);
  });
});
