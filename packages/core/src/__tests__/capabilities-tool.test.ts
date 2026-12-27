import { describe, it, expect } from 'vitest';
import { createCapabilitiesTool } from '../tools/capabilities-tool';
import { createToolContext } from './helpers/tool-context';

describe('lookup_capabilities', () => {
  const lookup = createCapabilitiesTool(
    ['# Tools', '  - web_search: Search the web', '- screenshot', '- Web pages'].join('\n')
  );

  it('gives every line that names the capability, in any case', async () => {
    expect(await lookup.execute({ query: 'WEB' }, createToolContext())).toEqual({
      found: true,
      matches: '- web_search: Search the web\n- Web pages',
      suggestion: 'I found 2 matching capabilities.',
    });
  });

  it('says so when there is none', async () => {
    expect(await lookup.execute({ query: 'pizza' }, createToolContext())).toEqual({
      found: false,
      matches: '',
      suggestion: expect.stringContaining('may not be available'),
    });
  });
});
