import { describe, it, expect } from 'vitest';
import { Cogitator } from '../cogitator';

describe('Cogitator.getMemory', () => {
  it('connects the configured memory before any run, once', async () => {
    const cog = new Cogitator({ memory: { adapter: 'memory' } });

    expect(cog.memory).toBeUndefined();
    const [first, second] = await Promise.all([cog.getMemory(), cog.getMemory()]);

    expect(first).toBeDefined();
    expect(second).toBe(first);
    expect(cog.memory).toBe(first);
    await cog.close();
  });

  it('connects again after the runtime was closed', async () => {
    const cog = new Cogitator({ memory: { adapter: 'memory' } });
    const first = await cog.getMemory();
    await cog.close();
    expect(cog.memory).toBeUndefined();

    const second = await cog.getMemory();

    expect(second).toBeDefined();
    expect(second).not.toBe(first);
    await cog.close();
  });

  it('is undefined without memory in the config', async () => {
    const cog = new Cogitator();

    expect(await cog.getMemory()).toBeUndefined();
    await cog.close();
  });

  it('says with memoryConfigured whether there is memory, before connecting it', async () => {
    const unconfigured = new Cogitator();
    expect(unconfigured.memoryConfigured).toBe(false);

    const configured = new Cogitator({
      memory: { adapter: 'memory' },
    });
    expect(configured.memoryConfigured).toBe(true);

    await unconfigured.close();
    await configured.close();
  });
});
