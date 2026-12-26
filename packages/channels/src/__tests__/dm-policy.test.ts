import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DmPolicyMiddleware } from '../middleware/dm-policy';
import type { DmPolicyConfig } from '../middleware/dm-policy';
import { pairingCode, pass } from './access-helpers';

const home = vi.hoisted(() => ({ dir: '/home/nobody' }));

vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:os')>()),
  homedir: () => home.dir,
}));

let dir: string;
let storePath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dm-policy-'));
  home.dir = dir;
  storePath = join(dir, 'store', 'dm-allowlist.json');
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

function policy(config: Partial<DmPolicyConfig> = {}) {
  return new DmPolicyMiddleware({
    mode: 'pairing',
    ownerIds: { telegram: 'owner' },
    storePath,
    ...config,
  });
}

async function pair(mw: DmPolicyMiddleware, userId: string) {
  const { replies } = await pass(mw, { userId });
  return pass(mw, { userId: 'owner', text: `/pair ${pairingCode(replies)}` });
}

describe('DmPolicyMiddleware direct messages', () => {
  it('open takes everyone', async () => {
    expect(await pass(policy({ mode: 'open' }), { userId: 'stranger' })).toEqual({
      passed: true,
      replies: [],
    });
  });

  it('disabled takes only the owner and answers nobody else', async () => {
    const mw = policy({ mode: 'disabled', allowlist: ['telegram:friend'] });
    expect(await pass(mw, { userId: 'friend' })).toEqual({ passed: false, replies: [] });
    expect((await pass(mw, { userId: 'owner' })).passed).toBe(true);
  });

  it('allowlist takes the owner and the users listed, by id or by channel type and id', async () => {
    const mw = policy({ mode: 'allowlist', allowlist: ['telegram:ann', 'bob'] });
    const allowed = async (userId: string, channelType = 'telegram') =>
      (await pass(mw, { userId, channelType })).passed;

    expect(await allowed('owner')).toBe(true);
    expect(await allowed('ann')).toBe(true);
    expect(await allowed('ann', 'discord')).toBe(false);
    expect(await allowed('bob', 'discord')).toBe(true);
    expect(await allowed('owner', 'discord')).toBe(false);
    expect(await pass(mw, { userId: 'stranger' })).toEqual({
      passed: false,
      replies: ['Not authorized.'],
    });
  });
});

describe('DmPolicyMiddleware pairing', () => {
  it('holds a stranger until the owner sends their code', async () => {
    const onPairingRequest = vi.fn();
    const mw = policy({ onPairingRequest, allowlist: ['telegram:friend'] });

    const stranger = await pass(mw, { userId: 'bob' });
    const again = await pass(mw, { userId: 'bob' });
    const code = pairingCode(stranger.replies);
    expect(stranger.passed).toBe(false);
    expect(pairingCode(again.replies)).toBe(code);
    expect(onPairingRequest.mock.calls).toEqual([['bob', code]]);
    expect((await pass(mw, { userId: 'friend' })).passed).toBe(true);

    expect(await pass(mw, { userId: 'owner', text: `/pair ${code}` })).toEqual({
      passed: false,
      replies: ['User approved (telegram:bob).'],
    });
    expect((await pass(mw, { userId: 'bob' })).passed).toBe(true);
    expect((await pass(mw, { userId: 'bob', channelType: 'discord' })).passed).toBe(false);
  });

  it('refuses a wrong code and one past pairingExpiresMs', async () => {
    vi.useFakeTimers();
    const mw = policy({ pairingExpiresMs: 1000 });
    const code = pairingCode((await pass(mw, { userId: 'bob' })).replies);
    vi.advanceTimersByTime(1000);

    for (const text of ['/pair INVALID', '/pair', `/pair ${code}`]) {
      expect(await pass(mw, { userId: 'owner', text })).toEqual({
        passed: false,
        replies: ['Invalid or expired pairing code.'],
      });
    }
    expect(mw.isApproved('telegram', 'bob')).toBe(false);
  });

  it('does not let an approved user approve others', async () => {
    const mw = policy();
    await pair(mw, 'alice');
    const code = pairingCode((await pass(mw, { userId: 'mallory' })).replies);

    expect((await pass(mw, { userId: 'alice', text: `/pair ${code}` })).passed).toBe(true);
    expect(mw.isApproved('telegram', 'mallory')).toBe(false);
  });

  it('sends /pair of the owner to the agent when pairing is off', async () => {
    const result = await pass(policy({ mode: 'open' }), { userId: 'owner', text: '/pair ABC123' });
    expect(result).toEqual({ passed: true, replies: [] });
  });

  it('refuses a used code before it expires', async () => {
    const mw = policy();
    const code = pairingCode((await pass(mw, { userId: 'bob' })).replies);
    const approve = () => pass(mw, { userId: 'owner', text: `/pair ${code}` });
    await approve();
    expect((await approve()).replies).toEqual(['Invalid or expired pairing code.']);
  });

  it('makes codes of the configured length', async () => {
    const { replies } = await pass(policy({ pairingCodeLength: 10 }), { userId: 'bob' });
    expect(pairingCode(replies)).toHaveLength(10);
  });

  it.each([
    [{ pairingCodeLength: 0 }, 'Invalid pairingCodeLength: 0'],
    [{ pairingCodeLength: 3.5 }, 'Invalid pairingCodeLength: 3.5'],
    [{ pairingExpiresMs: 0 }, 'Invalid pairingExpiresMs: 0'],
    [{ pairingExpiresMs: NaN }, 'Invalid pairingExpiresMs: NaN'],
  ])('refuses %j', (config, message) => {
    expect(() => policy(config)).toThrow(message);
  });
});

describe('DmPolicyMiddleware groups', () => {
  const inGroup = (mw: DmPolicyMiddleware, userId: string, groupId = 'g1') =>
    pass(mw, { userId, groupId });

  it('takes every group by default, whatever the policy for direct messages', async () => {
    expect((await inGroup(policy({ mode: 'disabled' }), 'stranger')).passed).toBe(true);
  });

  it('disabled takes no group message, not even of the owner', async () => {
    const mw = policy({ mode: 'open', groupPolicy: 'disabled' });
    expect(await inGroup(mw, 'stranger')).toEqual({ passed: false, replies: [] });
    expect((await inGroup(mw, 'owner')).passed).toBe(false);
  });

  it('allowlist takes the groups listed, and the owner in any', async () => {
    const mw = policy({ mode: 'open', groupPolicy: 'allowlist', groupAllowlist: ['g1'] });
    expect((await inGroup(mw, 'stranger', 'g1')).passed).toBe(true);
    expect(await inGroup(mw, 'stranger', 'g2')).toEqual({ passed: false, replies: [] });
    expect((await inGroup(mw, 'owner', 'g2')).passed).toBe(true);
  });
});

describe('DmPolicyMiddleware store', () => {
  it('keeps approved users over a restart, and never the owner', async () => {
    await pair(policy(), 'bob');

    expect(JSON.parse(readFileSync(storePath, 'utf-8'))).toEqual({
      version: 1,
      users: ['telegram:bob'],
    });
    const restarted = policy({ ownerIds: { telegram: 'new-owner' } });
    expect((await pass(restarted, { userId: 'bob' })).passed).toBe(true);
    expect((await pass(restarted, { userId: 'owner' })).passed).toBe(false);
  });

  it('takes access away from a user removed from the allowlist, approvals stay', async () => {
    const mw = policy({ allowlist: ['telegram:ann'] });
    await pair(mw, 'bob');
    expect(mw.getApprovedUsers()).toEqual(['telegram:owner', 'telegram:ann', 'telegram:bob']);

    const restarted = policy({ mode: 'allowlist' });
    expect(restarted.isApproved('telegram', 'bob')).toBe(true);
    expect(restarted.isApproved('telegram', 'ann')).toBe(false);
  });

  it('expands ~ in storePath to the home directory', async () => {
    await pair(policy({ storePath: '~/store/dm-allowlist.json' }), 'bob');

    expect(JSON.parse(readFileSync(storePath, 'utf-8')).users).toEqual(['telegram:bob']);
  });

  it.each(['not json', '{"version":2,"users":["telegram:bob"]}', '{"version":1,"users":"bob"}'])(
    'approves nobody from the store %j',
    (content) => {
      mkdirSync(join(dir, 'store'));
      writeFileSync(storePath, content);
      expect(policy({ ownerIds: {} }).getApprovedUsers()).toEqual([]);
    }
  );

  it('reports a store it cannot write and keeps the approval while it runs', async () => {
    writeFileSync(join(dir, 'store'), 'a file where the directory should be');
    const onStoreError = vi.fn();
    const mw = policy({ onStoreError });
    await pair(mw, 'bob');

    expect(onStoreError).toHaveBeenCalledTimes(1);
    expect(mw.isApproved('telegram', 'bob')).toBe(true);
  });
});
