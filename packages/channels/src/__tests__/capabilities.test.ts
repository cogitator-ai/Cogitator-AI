import { describe, it, expect } from 'vitest';
import { generateCapabilitiesDoc } from '../capabilities';

describe('generateCapabilitiesDoc', () => {
  it('lists tools, channels, memory and scheduled tasks as Markdown sections', () => {
    const doc = generateCapabilitiesDoc({
      tools: [
        { name: 'web_search', description: 'Search the web' },
        { name: 'calculator', description: 'Math' },
      ],
      channels: ['telegram', 'discord'],
      memoryStats: { entities: 42, relations: 15 },
      scheduledTasks: 0,
    });

    expect(doc.split('\n\n')).toEqual([
      '# Assistant Capabilities',
      '## Available Tools',
      expect.stringMatching(
        /^- \*\*web_search\*\* .* Search the web\n- \*\*calculator\*\* .* Math$/
      ),
      '## Connected Channels',
      '- telegram\n- discord',
      '## Memory',
      '- 42 entities in knowledge graph\n- 15 relations',
      '## Scheduled Tasks',
      '- 0 active scheduled tasks\n',
    ]);
  });

  it('leaves out the sections it knows nothing about', () => {
    const doc = generateCapabilitiesDoc({ tools: [], channels: [] });
    expect(doc.match(/^#+ .*$/gm)).toEqual(['# Assistant Capabilities', '## Available Tools']);
  });
});
