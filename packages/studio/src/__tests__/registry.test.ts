import { describe, expect, it } from 'vitest';
import { describeRegistry } from '../registry.js';

describe('describeRegistry', () => {
  it('tells the pages what they show and none of the keys the project holds', () => {
    const agent = {
      config: {
        name: 'writer',
        instructions: 'Write.',
        model: 'openai/gpt-x',
        provider: { apiKey: 'sk-agent' },
      },
      tools: [
        {
          name: 'search',
          description: 'Search the web',
          apiKey: 'sk-tool',
          requiresApproval: () => true,
          toJSON: () => ({ parameters: { type: 'object' }, apiKey: 'sk-tool' }),
          app: { resourceUri: 'ui://search', visibility: ['app', 'admin'], read: () => 'page' },
        },
        { name: 'note', requiresApproval: false, app: { resourceUri: 'https://a.example' } },
        'not a tool',
      ],
    };

    const described = describeRegistry({
      cogitator: {
        config: {
          llm: { defaultModel: 'openai/gpt-x', providers: { openai: { apiKey: 'sk-1' } } },
        },
      },
      agents: { writer: agent, helper: { name: 'not an agent' } },
    });

    expect(described).toEqual({
      defaultModel: 'openai/gpt-x',
      agents: [
        {
          key: 'writer',
          name: 'writer',
          model: 'openai/gpt-x',
          instructions: 'Write.',
          tools: [
            {
              name: 'search',
              description: 'Search the web',
              parameters: { type: 'object' },
              requiresApproval: true,
              app: { resourceUri: 'ui://search', visibility: ['app'] },
            },
            { name: 'note', description: '', requiresApproval: false },
          ],
        },
      ],
      workflows: [],
      swarms: [],
    });
  });

  it('draws every kind of edge of a workflow, whatever its state holds', () => {
    const state: Record<string, unknown> = { topic: 'tides' };
    state.self = state;
    const workflow = {
      nodes: new Map([
        ['draft', {}],
        ['review', {}],
        ['done', {}],
      ]),
      entryPoint: 'draft',
      initialState: state,
      edges: [
        { from: 'draft', to: 'review' },
        { type: 'conditional', from: 'review', targets: ['draft', 'done'] },
        { type: 'loop', from: 'review', back: 'draft', exit: 'done' },
      ],
    };

    expect(describeRegistry({ workflows: { report: workflow, broken: {} } }).workflows).toEqual([
      {
        key: 'report',
        name: 'report',
        entryPoint: 'draft',
        initialState: null,
        nodes: ['draft', 'review', 'done'],
        edges: [
          { type: 'sequential', from: 'draft', to: ['review'] },
          { type: 'conditional', from: 'review', to: ['draft', 'done'] },
          { type: 'loop', from: 'review', to: ['draft', 'done'] },
        ],
      },
    ]);
  });
});
