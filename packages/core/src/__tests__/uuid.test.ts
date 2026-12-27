import { describe, it, expect } from 'vitest';
import { uuid } from '../tools/uuid';
import { createToolContext } from './helpers/tool-context';

describe('uuid', () => {
  it('gives one UUID, or as many different ones as asked for', async () => {
    const v4 = expect.stringMatching(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    );
    expect(await uuid.execute({}, createToolContext())).toEqual({ uuid: v4 });

    const several = await uuid.execute({ count: 3 }, createToolContext());
    expect(several).toEqual({ uuids: [v4, v4, v4], count: 3 });
    expect(new Set((several as { uuids: string[] }).uuids).size).toBe(3);
  });
});
