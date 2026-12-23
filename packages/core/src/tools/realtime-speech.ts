import { RealtimeSpeech, realtimeSpeechUrl, type RealtimeSpeechRequest } from '@cogitator-ai/types';
import { toAbortError } from '../utils/abort';

/** Longest silence of the server, the connection included, before the speech is given up */
const SILENCE_TIMEOUT_MS = 30_000;

export interface RealtimeSpeechCall {
  apiKey: string;
  model: string;
  signal?: AbortSignal;
}

/** Reads a text aloud over the OpenAI Realtime API and returns the raw audio of all of it. */
export function synthesizeRealtimeSpeech(
  { apiKey, model, signal }: RealtimeSpeechCall,
  request: RealtimeSpeechRequest
): Promise<Buffer> {
  const speech = new RealtimeSpeech(request);
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(toAbortError(signal.reason, 'Speech generation aborted'));
      return;
    }
    const socket = new WebSocket(realtimeSpeechUrl(model), [
      'realtime',
      `openai-insecure-api-key.${apiKey}`,
    ]);
    const chunks: Buffer[] = [];
    let silence: NodeJS.Timeout | undefined;
    let settled = false;

    const settle = (finish: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(silence);
      signal?.removeEventListener('abort', abort);
      socket.close();
      finish();
    };
    const fail = (error: unknown) => settle(() => reject(toAbortError(error, 'Unknown error')));
    const abort = () =>
      settle(() => reject(toAbortError(signal?.reason, 'Speech generation aborted')));
    const heard = () => {
      clearTimeout(silence);
      silence = setTimeout(
        () => fail(new Error(`no answer for ${SILENCE_TIMEOUT_MS} ms`)),
        SILENCE_TIMEOUT_MS
      );
    };

    signal?.addEventListener('abort', abort, { once: true });
    socket.addEventListener('message', ({ data }) => {
      if (settled) return;
      heard();
      try {
        const step = speech.receive(String(data));
        if (step.audio) chunks.push(Buffer.from(step.audio, 'base64'));
        if (step.send) socket.send(step.send);
        if (step.done) settle(() => resolve(Buffer.concat(chunks)));
      } catch (error) {
        fail(error);
      }
    });
    socket.addEventListener('error', (event) => {
      const reason = 'message' in event && event.message ? `: ${String(event.message)}` : '';
      fail(new Error(`the connection failed${reason}`));
    });
    socket.addEventListener('close', ({ code, reason }) =>
      fail(new Error(`the connection closed early (${code}${reason ? ` ${reason}` : ''})`))
    );
    heard();
  });
}
