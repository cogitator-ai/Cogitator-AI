import { vi } from 'vitest';
import { LITELLM_URL } from '../fetcher';
import { OPENROUTER_MODELS_URL } from '../openrouter-catalogue';
import type { LiteLLMModelData } from '../types';

/** Serves `routes` by URL, refusing any other request so no test reaches the network. */
export function serve(routes: Record<string, unknown>) {
  const fetchMock = vi.fn((input: string | URL) => {
    const url = String(input);
    if (!(url in routes)) return Promise.reject(new Error(`unexpected request to ${url}`));
    const body = routes[url];
    return body instanceof Error
      ? Promise.reject(body)
      : Promise.resolve(new Response(JSON.stringify(body)));
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

/** Serves `data` as the LiteLLM catalogue and an empty OpenRouter list, so LiteLLM's prices stand. */
export function serveLiteLLM(data: LiteLLMModelData) {
  return serve({
    [LITELLM_URL]: data,
    [OPENROUTER_MODELS_URL]: { data: [], links: { next: null } },
  });
}
