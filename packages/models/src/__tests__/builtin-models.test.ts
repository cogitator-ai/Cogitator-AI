import { describe, it, expect } from 'vitest';
import { transformLiteLLMData } from '../fetcher';
import { BUILTIN_MODELS } from '../providers/index';
import { LITELLM_SNAPSHOT } from '../snapshot';

describe('built-in models', () => {
  it('have the prices of the bundled catalogue while they are active', () => {
    const key = (model: { provider: string; id: string }) =>
      `${model.provider}/${model.id}`.toLowerCase();
    const catalogue = new Map(
      transformLiteLLMData(LITELLM_SNAPSHOT.models).map((model) => [key(model), model])
    );
    const listed = BUILTIN_MODELS.filter((model) => !model.deprecated && catalogue.has(key(model)));

    expect(listed.length).toBeGreaterThan(0);
    for (const model of listed) {
      expect(catalogue.get(key(model))?.pricing, model.id).toMatchObject(model.pricing);
    }
  });
});
