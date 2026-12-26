import { describe, it, expect } from 'vitest';
import { createHmac } from 'node:crypto';
import { canonicalJson, signAgentCard, verifyAgentCardSignature } from '../agent-card';
import { A2AServer } from '../server';
import type { AgentCard } from '../types';
import { echoCogitator, mockAgent } from './v1-helpers';

const secret = 'my-signing-secret';

const card: AgentCard = {
  protocolVersion: '0.3.0',
  name: 'test-agent',
  description: 'A test agent',
  url: 'https://example.com/a2a',
  version: '1.0.0',
  capabilities: { streaming: true, pushNotifications: false },
  skills: [{ id: 'search', name: 'search', description: 'Search', tags: ['search'] }],
  defaultInputModes: ['text/plain'],
  defaultOutputModes: ['text/plain'],
};

describe('Agent Card signing with a shared secret (HS256)', () => {
  it('adds a JWS with a detached payload and keeps the rest of the card', () => {
    const { signatures, ...rest } = signAgentCard(card, { secret });

    expect(rest).toEqual(card);
    expect(signatures).toHaveLength(1);
    expect(JSON.parse(Buffer.from(signatures![0].protected, 'base64url').toString())).toEqual({
      alg: 'HS256',
      typ: 'JOSE',
    });
  });

  it('signs the RFC 8785 canonical JSON of the card without its signatures', () => {
    const signed = signAgentCard(card, { secret });
    const [jws] = signed.signatures!;
    const payload = Buffer.from(canonicalJson(card)).toString('base64url');

    expect(jws.signature).toBe(
      createHmac('sha256', secret).update(`${jws.protected}.${payload}`).digest('base64url')
    );
    expect(signAgentCard(signed, { secret }).signatures).toEqual(signed.signatures);
  });

  it('writes canonical JSON with sorted keys at any depth, leaving undefined fields out', () => {
    expect(canonicalJson({ b: [2, { d: null, c: 'x' }], a: undefined, A: true })).toBe(
      '{"A":true,"b":[2,{"c":"x","d":null}]}'
    );
  });

  it('verifies a card whose keys come in another order, and refuses every other change', () => {
    const signed = signAgentCard(card, { secret });
    const [jws] = signed.signatures!;
    const none = Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url');
    const reordered = Object.fromEntries(Object.entries(signed).reverse()) as unknown as AgentCard;

    expect(verifyAgentCardSignature(signed, secret)).toBe(true);
    expect(verifyAgentCardSignature(reordered, secret)).toBe(true);
    expect(verifyAgentCardSignature(signed, 'wrong-secret')).toBe(false);
    expect(verifyAgentCardSignature({ ...signed, name: 'tampered' }, secret)).toBe(false);
    expect(verifyAgentCardSignature(card, secret)).toBe(false);
    for (const forged of [
      { ...jws, protected: none },
      { ...jws, protected: 'not json' },
      { ...jws, signature: jws.signature.slice(1) },
      { ...jws, signature: '' },
    ]) {
      expect(verifyAgentCardSignature({ ...card, signatures: [forged] }, secret)).toBe(false);
    }
    expect(
      verifyAgentCardSignature({ ...card, signatures: [{ ...jws, protected: none }, jws] }, secret)
    ).toBe(true);
  });

  it('signs the cards of every agent only when the server has a secret', () => {
    const agents = { agent1: mockAgent('agent1'), agent2: mockAgent('agent2') };
    const signing = new A2AServer({
      agents,
      cogitator: echoCogitator(),
      cardSigning: { secret },
    });

    const cards = signing.getAgentCards();
    expect(cards.map((entry) => entry.name)).toEqual(['agent1', 'agent2']);
    expect(cards.map((entry) => verifyAgentCardSignature(entry, secret))).toEqual([true, true]);

    const plain = new A2AServer({ agents, cogitator: echoCogitator() });
    expect(plain.getAgentCard()).not.toHaveProperty('signatures');
  });
});
