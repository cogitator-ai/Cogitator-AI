import { describe, it, expect, vi } from 'vitest';
import { A2AServer } from '../server';
import { verifyAgentCardSignature } from '../agent-card';
import type { AgentCard } from '../types';
import { expectResponse } from './helpers';
import { echoCogitator, mockAgent } from './v1-helpers';

function cardOf(name: string): AgentCard {
  return {
    protocolVersion: '0.3.0',
    name,
    description: `${name} with every skill`,
    url: 'https://agents.example.com/a2a',
    version: '1.0.0',
    capabilities: { streaming: true, pushNotifications: true },
    skills: [],
    defaultInputModes: ['text/plain'],
    defaultOutputModes: ['text/plain'],
  };
}

function newServer(config: Partial<ConstructorParameters<typeof A2AServer>[0]> = {}): A2AServer {
  return new A2AServer({
    agents: { researcher: mockAgent('researcher'), writer: mockAgent('writer') },
    cogitator: echoCogitator(),
    ...config,
  });
}

async function extendedCard(server: A2AServer, params?: unknown, agentName?: string) {
  const request = {
    jsonrpc: '2.0',
    method: 'agent/getAuthenticatedExtendedCard',
    ...(params !== undefined && { params }),
    id: 1,
  };
  return expectResponse(
    await server.handleJsonRpc(request, undefined, agentName ? { agentName } : undefined)
  );
}

describe('Authenticated extended Agent Card', () => {
  it('is the card of the agent the endpoint addresses, or of agentName', async () => {
    const generator = vi.fn(cardOf);
    const server = newServer({ extendedCardGenerator: generator });

    expect((await extendedCard(server, undefined, 'writer')).result).toEqual(cardOf('writer'));
    expect((await extendedCard(server, { agentName: 'writer' })).result).toEqual(cardOf('writer'));
    expect((await extendedCard(server, { agentName: 'writer' }, 'researcher')).result).toEqual(
      cardOf('researcher')
    );
    expect((await extendedCard(server)).result).toEqual(cardOf('researcher'));
    expect((await extendedCard(server, { agentName: 'nobody' })).error?.code).toBe(-32602);
    expect(generator).toHaveBeenCalledTimes(4);
  });

  it('is signed like the public card', async () => {
    const server = newServer({ extendedCardGenerator: cardOf, cardSigning: { secret: 's' } });

    const card = (await extendedCard(server)).result as AgentCard;

    expect(verifyAgentCardSignature(card, 's')).toBe(true);
  });

  it('is announced by supportsAuthenticatedExtendedCard only with a generator', () => {
    expect(
      newServer({ extendedCardGenerator: cardOf }).getAgentCard().supportsAuthenticatedExtendedCard
    ).toBe(true);
    expect(newServer().getAgentCard().supportsAuthenticatedExtendedCard).toBeUndefined();
  });
});
