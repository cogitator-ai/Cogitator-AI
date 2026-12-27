export interface LimitedBody {
  bytes: Uint8Array;
  /** Whether the body went on past the limit */
  truncated: boolean;
}

/** The first `maxBytes` of a response, the rest is not downloaded (nor decompressed) */
export async function readLimited(response: Response, maxBytes: number): Promise<LimitedBody> {
  const reader = response.body?.getReader();
  if (!reader) return { bytes: new Uint8Array(), truncated: false };
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      break;
    }
  }
  return {
    bytes: Buffer.concat(chunks).subarray(0, maxBytes),
    truncated: size > maxBytes,
  };
}

/** The charset a `Content-Type` names */
export function charsetOf(contentType: string | null | undefined): string | undefined {
  for (const part of (contentType ?? '').split(';').slice(1)) {
    const [name, value] = part.split('=');
    if (name.trim().toLowerCase() === 'charset' && value) {
      return value.trim().replace(/^["']|["']$/g, '');
    }
  }
  return undefined;
}

/** `bytes` as text in `charset`, UTF-8 when it is missing or unknown */
export function decodeText(bytes: Uint8Array, charset?: string): string {
  try {
    return new TextDecoder(charset ?? 'utf-8').decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes);
  }
}
