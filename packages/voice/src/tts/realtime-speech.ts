import { WebSocket } from 'ws';
import { RealtimeSpeech, realtimeSpeechUrl, type RealtimeSpeechRequest } from '@cogitator-ai/types';
import { AsyncQueue } from '../async-queue.js';

/** Longest silence of the server, the connection included, before the speech is given up */
const SILENCE_TIMEOUT_MS = 30_000;

export interface RealtimeSpeechConnection {
  apiKey: string;
  model: string;
  baseURL?: string;
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/**
 * Reads a text aloud over the Realtime API: raw audio in the encoding of the request, as it
 * arrives. The connection closes with the text, with an error, and when the reader stops early.
 */
export async function* readAloud(
  connection: RealtimeSpeechConnection,
  request: RealtimeSpeechRequest
): AsyncGenerator<Buffer> {
  const speech = new RealtimeSpeech(request);
  const audio = new AsyncQueue<Buffer>();
  const socket = new WebSocket(realtimeSpeechUrl(connection.model, connection.baseURL), {
    headers: { Authorization: `Bearer ${connection.apiKey}` },
  });

  let silence: NodeJS.Timeout | undefined;
  const heard = () => {
    clearTimeout(silence);
    silence = setTimeout(() => {
      audio.fail(new Error(`OpenAI TTS: no answer for ${SILENCE_TIMEOUT_MS} ms`));
    }, SILENCE_TIMEOUT_MS);
  };
  const fail = (error: unknown) => {
    audio.fail(new Error(`OpenAI TTS: ${toError(error).message}`, { cause: error }));
  };

  socket.on('message', (data) => {
    if (audio.ended) return;
    heard();
    try {
      const step = speech.receive(data.toString());
      if (step.audio) audio.push(Buffer.from(step.audio, 'base64'));
      if (step.send) socket.send(step.send);
      if (step.done) audio.end();
    } catch (error) {
      fail(error);
    }
  });
  socket.on('error', fail);
  socket.on('close', (code, reason) => {
    fail(new Error(`the connection closed early (${code}${reason.length ? ` ${reason}` : ''})`));
  });
  heard();

  try {
    yield* audio;
  } finally {
    clearTimeout(silence);
    socket.terminate();
  }
}
