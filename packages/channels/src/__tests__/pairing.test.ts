import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { pairing, PairingMiddleware } from '../middleware/pairing';
import { isPairCommand, parsePairCommand } from '../middleware/pairing-codes';
import { pairingCode, pass } from './access-helpers';

const ownerIds = { telegram: 'owner' };

describe('pairing commands', () => {
  it.each([
    ['/pair ABC123', 'ABC123'],
    ['  /pair   abc123  ', 'ABC123'],
    ['/pair@my_bot K9xyz4', 'K9XYZ4'],
    ['/PAIR abc123', 'ABC123'],
  ])('reads the code of %j', (text, code) => {
    expect(isPairCommand(text)).toBe(true);
    expect(parsePairCommand(text)).toBe(code);
  });

  it.each(['/pair', '/pair   ', '/pair@bot', '/pair ABC DEF'])(
    'knows %j as a pairing command without a code',
    (text) => {
      expect(isPairCommand(text)).toBe(true);
      expect(parsePairCommand(text)).toBeNull();
    }
  );

  it.each(['', '/help', '/pairing ABC123', '/repair ABC123', 'hello /pair ABC123'])(
    'does not take %j for a pairing command',
    (text) => {
      expect(isPairCommand(text)).toBe(false);
      expect(parsePairCommand(text)).toBeNull();
    }
  );
});

describe('PairingMiddleware', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('lets the owner through and holds a stranger until the owner sends their code', async () => {
    const mw = new PairingMiddleware({ ownerIds });

    expect(await pass(mw, { userId: 'owner' })).toEqual({ passed: true, replies: [] });
    const stranger = await pass(mw, { userId: 'bob' });
    expect(stranger.passed).toBe(false);
    const code = pairingCode(stranger.replies);
    expect(code).toMatch(/^[A-HJ-NP-Z2-9]{6}$/);

    const approval = await pass(mw, { userId: 'owner', text: `/pair ${code.toLowerCase()}` });
    expect(approval).toEqual({ passed: false, replies: ['User approved (telegram:bob).'] });
    expect(await pass(mw, { userId: 'bob' })).toEqual({ passed: true, replies: [] });
  });

  it('approves a user on their own channel type only', async () => {
    const mw = new PairingMiddleware({ ownerIds });
    const code = pairingCode((await pass(mw, { userId: 'bob' })).replies);
    await pass(mw, { userId: 'owner', text: `/pair ${code}` });

    expect(mw.isApproved('telegram', 'bob')).toBe(true);
    expect((await pass(mw, { userId: 'bob', channelType: 'discord' })).passed).toBe(false);
    expect((await pass(mw, { userId: 'owner', channelType: 'discord' })).passed).toBe(false);
  });

  it('keeps the code of a user who writes again, and gives another user another code', async () => {
    const mw = new PairingMiddleware({ ownerIds });
    const first = pairingCode((await pass(mw, { userId: 'bob' })).replies);
    const again = await pass(mw, { userId: 'bob' });
    const other = pairingCode((await pass(mw, { userId: 'eve' })).replies);

    expect(again.passed).toBe(false);
    expect(pairingCode(again.replies)).toBe(first);
    expect(other).not.toBe(first);
  });

  it('does not let an approved user approve others', async () => {
    const mw = new PairingMiddleware({ ownerIds });
    const alice = pairingCode((await pass(mw, { userId: 'alice' })).replies);
    await pass(mw, { userId: 'owner', text: `/pair ${alice}` });
    const mallory = pairingCode((await pass(mw, { userId: 'mallory' })).replies);

    const attempt = await pass(mw, { userId: 'alice', text: `/pair ${mallory}` });

    expect(attempt.passed).toBe(true);
    expect((await pass(mw, { userId: 'mallory' })).passed).toBe(false);
  });

  it('refuses a wrong code, a used one and none', async () => {
    const mw = new PairingMiddleware({ ownerIds });
    const code = pairingCode((await pass(mw, { userId: 'bob' })).replies);
    await pass(mw, { userId: 'owner', text: `/pair ${code}` });

    for (const text of ['/pair INVALID', `/pair ${code}`, '/pair']) {
      expect(await pass(mw, { userId: 'owner', text })).toEqual({
        passed: false,
        replies: ['Invalid or expired pairing code.'],
      });
    }
  });

  it('forgets a code after expiresIn seconds and gives a new one', async () => {
    const mw = new PairingMiddleware({ ownerIds, expiresIn: 10 });
    const code = pairingCode((await pass(mw, { userId: 'bob' })).replies);

    vi.advanceTimersByTime(9_999);
    expect(pairingCode((await pass(mw, { userId: 'bob' })).replies)).toBe(code);
    vi.advanceTimersByTime(1);
    const approval = await pass(mw, { userId: 'owner', text: `/pair ${code}` });

    expect(approval.replies).toEqual(['Invalid or expired pairing code.']);
    expect(mw.isApproved('telegram', 'bob')).toBe(false);
    expect(pairingCode((await pass(mw, { userId: 'bob' })).replies)).not.toBe(code);
  });

  it('makes codes of the configured length', async () => {
    const mw = pairing({ ownerIds, codeLength: 12 });
    const { replies } = await pass(mw, { userId: 'bob' });
    expect(pairingCode(replies)).toHaveLength(12);
  });

  it.each([0, -1, 3.5, NaN, Infinity, '8', null])('refuses the code length %j', (codeLength) => {
    expect(() => pairing({ ownerIds, codeLength: codeLength as number })).toThrow(
      `Invalid codeLength: ${String(codeLength)}`
    );
  });

  it.each([0, -1, NaN, Infinity, '60', null])('refuses the expiry %j', (expiresIn) => {
    expect(() => pairing({ ownerIds, expiresIn: expiresIn as number })).toThrow(
      `Invalid expiresIn: ${String(expiresIn)}`
    );
  });
});
