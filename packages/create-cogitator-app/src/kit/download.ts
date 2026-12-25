import { CodedError } from './errors.js';

/** The pauses before the second and the third attempt. */
const RETRY_DELAYS_MS = [500, 1500];

export interface DownloadOptions {
  fetch?: typeof fetch;
  headers?: Record<string, string>;
  /** For all the attempts together, the pauses included. */
  timeoutMs: number;
}

/**
 * Requests `url` and returns what `read` makes of the response. A 5xx answer
 * and a connection that fails, also in the middle of the body, are tried again
 * twice. A `CodedError` of `read` is its verdict on the response and is final
 * for any other status.
 */
export async function download<T>(
  url: string,
  read: (response: Response) => Promise<T>,
  options: DownloadOptions
): Promise<T> {
  const signal = AbortSignal.timeout(options.timeoutMs);
  for (let attempt = 0; ; attempt++) {
    let response: Response | undefined;
    try {
      response = await (options.fetch ?? fetch)(url, { headers: options.headers, signal });
      return await read(response);
    } catch (error) {
      const transient = !(error instanceof CodedError) || (response?.status ?? 0) >= 500;
      if (!transient || signal.aborted || attempt >= RETRY_DELAYS_MS.length) throw error;
      await response?.body?.cancel().catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAYS_MS[attempt]));
      if (signal.aborted) throw error;
    }
  }
}
