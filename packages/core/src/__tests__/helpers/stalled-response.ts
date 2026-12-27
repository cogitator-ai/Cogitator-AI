/** A response whose body never ends, but fails as that of `fetch` does when the request is aborted */
export function stalledResponse(init: RequestInit | undefined, onRead: () => void): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{'));
      init?.signal?.addEventListener('abort', () =>
        controller.error(new DOMException('Aborted', 'AbortError'))
      );
      setImmediate(onRead);
    },
  });
  return new Response(body, { headers: { 'content-type': 'application/json' } });
}
