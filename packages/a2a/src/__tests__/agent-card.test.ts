import { describe, it, expect, vi } from 'vitest';
import { z } from 'zod';
import { generateAgentCard } from '../agent-card';
import type { Agent, Tool } from '@cogitator-ai/types';
import { mockAgent } from './v1-helpers';

const MODES = ['text/plain', 'application/json'];

function withTools(...tools: [name: string, description: string][]): Agent {
  return {
    ...mockAgent('test'),
    tools: tools.map(([name, description]): Tool => ({
      name,
      description,
      parameters: z.object({ input: z.string() }),
      execute: vi.fn(),
      toJSON: () => ({ name, description, parameters: { type: 'object', properties: {} } }),
    })),
  };
}

describe('generateAgentCard', () => {
  it('describes the agent as an A2A 0.3 card over JSON-RPC', () => {
    const card = generateAgentCard(mockAgent('researcher', { description: 'Finds things' }), {
      url: 'https://example.com/a2a',
    });

    expect(card).toEqual({
      protocolVersion: '0.3.0',
      name: 'researcher',
      description: 'Finds things',
      url: 'https://example.com/a2a',
      preferredTransport: 'JSONRPC',
      additionalInterfaces: [{ transport: 'JSONRPC', url: 'https://example.com/a2a' }],
      version: '1.0.0',
      capabilities: { streaming: true, pushNotifications: false, stateTransitionHistory: false },
      defaultInputModes: MODES,
      defaultOutputModes: MODES,
      skills: [
        {
          id: 'chat',
          name: 'researcher',
          description: 'Finds things',
          tags: ['chat'],
          inputModes: MODES,
          outputModes: MODES,
        },
      ],
    });
  });

  it('takes the version, the provider and single capabilities from the options', () => {
    const card = generateAgentCard(mockAgent('test'), {
      url: 'https://example.com',
      version: '2.1.0',
      provider: { organization: 'Cogitator', url: 'https://cogitator.ai' },
      capabilities: { streaming: false },
      supportsAuthenticatedExtendedCard: true,
    });

    expect(card).toMatchObject({
      version: '2.1.0',
      provider: { organization: 'Cogitator', url: 'https://cogitator.ai' },
      capabilities: { streaming: false, pushNotifications: false },
      supportsAuthenticatedExtendedCard: true,
    });
  });

  it('falls back to the agent name for the required description, never the instructions', () => {
    const card = generateAgentCard(mockAgent('test', { description: undefined }), {
      url: 'https://example.com',
    });

    expect(card.description).toBe('test');
    expect(card.skills[0].description).toBe('test');
    expect(JSON.stringify(card)).not.toContain('private instructions');
  });

  it('lists every tool as a skill', () => {
    const card = generateAgentCard(
      withTools(['web_search', 'Search the web'], ['calculator', 'Do math']),
      { url: 'https://example.com' }
    );

    expect(card.skills.map((skill) => skill.id)).toEqual(['web_search', 'calculator']);
    expect(card.skills[0]).toEqual({
      id: 'web_search',
      name: 'web_search',
      description: 'Search the web',
      tags: ['tool'],
      inputModes: MODES,
      outputModes: MODES,
    });
  });
});
