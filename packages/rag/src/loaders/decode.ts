import { readFile } from 'node:fs/promises';

const META_PRESCAN_BYTES = 1024;

/** Text of `bytes` without a byte order mark. An unknown charset is read as UTF-8. */
export function decodeText(bytes: Uint8Array, charset = 'utf-8'): string {
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes);
  }
}

export async function readText(filePath: string): Promise<string> {
  return decodeText(await readFile(filePath));
}

export function charsetOf(declaration: string): string | undefined {
  return /charset\s*=\s*["']?([\w.:-]+)/i.exec(declaration)?.[1];
}

/** The charset a `<meta>` at the top of an HTML page names, as browsers look for it. */
export function metaCharset(html: Uint8Array): string | undefined {
  const head = new TextDecoder('latin1').decode(html.subarray(0, META_PRESCAN_BYTES));
  for (const rest of head.split(/<meta\s/i).slice(1)) {
    const charset = charsetOf(rest.split('>', 1)[0]!);
    if (charset) return /^utf-16/i.test(charset) ? 'utf-8' : charset;
  }
  return undefined;
}
