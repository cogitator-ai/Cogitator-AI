import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MemoryAdapter } from '@cogitator-ai/types';
import { SessionManager } from '../session-manager';
import { InMemoryAdapter } from '../adapters/memory';

const params = {
  userId: 'user-1',
  channelType: 'telegram',
  channelId: 'chat-123',
  agentId: 'agent-1',
};

describe('SessionManager', () => {
  let adapter: InMemoryAdapter;
  let manager: SessionManager;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-01-01T10:00:00Z') });
    adapter = new InMemoryAdapter({ provider: 'memory' });
    await adapter.connect();
    manager = new SessionManager(adapter);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('creates a session of a user on a channel once', async () => {
    const created = await manager.getOrCreate(params);
    expect(created).toEqual({
      ...params,
      id: 'session_telegram_user-1',
      status: 'active',
      messageCount: 0,
      metadata: {},
      config: undefined,
      createdAt: new Date('2026-01-01T10:00:00Z'),
      lastActiveAt: new Date('2026-01-01T10:00:00Z'),
    });

    vi.setSystemTime(new Date('2026-01-01T11:00:00Z'));
    await manager.incrementMessageCount(created.id);
    vi.setSystemTime(new Date('2026-01-01T12:00:00Z'));

    expect(await manager.getOrCreate(params)).toEqual({
      ...created,
      messageCount: 1,
      lastActiveAt: new Date('2026-01-01T11:00:00Z'),
    });
    expect((await manager.getOrCreate({ ...params, channelType: 'discord' })).id).toBe(
      'session_discord_user-1'
    );
  });

  it('brings an archived session back with what it held', async () => {
    const { id } = await manager.getOrCreate(params);
    await manager.update(id, { config: { model: 'openai/gpt-5' } });
    await manager.incrementMessageCount(id);
    await manager.incrementMessageCount(id);
    await manager.archive(id);
    expect((await manager.get(id))?.status).toBe('archived');

    vi.setSystemTime(new Date('2026-01-02T10:00:00Z'));
    const back = await manager.getOrCreate(params);

    expect(back).toMatchObject({
      id,
      status: 'active',
      messageCount: 2,
      config: { model: 'openai/gpt-5' },
      lastActiveAt: new Date('2026-01-02T10:00:00Z'),
    });
    expect(await manager.get(id)).toEqual(back);
  });

  it('updates what is given and keeps the rest', async () => {
    const { id } = await manager.getOrCreate(params);
    await manager.update(id, { status: 'paused' });
    await manager.update(id, { config: { temperature: 0.5 } });
    vi.setSystemTime(new Date('2026-01-01T11:00:00Z'));
    const updated = await manager.update(id, { metadata: { topic: 'billing' } });

    expect(updated).toMatchObject({
      ...params,
      status: 'paused',
      config: { temperature: 0.5 },
      metadata: { topic: 'billing' },
      lastActiveAt: new Date('2026-01-01T11:00:00Z'),
    });
    expect(await manager.get(id)).toEqual(updated);
  });

  it('does not let metadata change whose session it is or its counters', async () => {
    const { id } = await manager.getOrCreate(params);

    const updated = await manager.update(id, {
      metadata: { userId: 'someone-else', messageCount: 99, _session: false, note: 'kept' },
    });

    expect(updated).toMatchObject({ ...params, messageCount: 0, metadata: { note: 'kept' } });
    expect(await manager.get(id)).toEqual(updated);
  });

  it('does not take a plain thread for a session', async () => {
    await adapter.createThread('agent-1', {}, 'plain');

    expect(await manager.get('plain')).toBeNull();
    expect(await manager.get('missing')).toBeNull();
  });

  it('refuses to update a session that does not exist, and counts nothing for it', async () => {
    await expect(manager.update('missing', { status: 'paused' })).rejects.toThrow(
      'Session not found'
    );
    await manager.incrementMessageCount('missing');

    expect(await adapter.getThread('missing')).toEqual({ success: true, data: null });
  });

  it('deletes a session with its history', async () => {
    const { id } = await manager.getOrCreate(params);
    await adapter.addEntry({
      threadId: id,
      message: { role: 'user', content: 'Hello' },
      tokenCount: 5,
    });

    await manager.delete(id);

    expect(await manager.get(id)).toBeNull();
    expect(await adapter.getEntries({ threadId: id })).toEqual({ success: true, data: [] });
  });

  it.each<[keyof MemoryAdapter, (id: string) => Promise<unknown>]>([
    ['createThread', () => manager.getOrCreate({ ...params, userId: 'new' })],
    ['updateThread', (id) => manager.archive(id)],
    ['deleteThread', (id) => manager.delete(id)],
    ['listThreads', () => manager.list()],
  ])('fails when %s of the store fails', async (method, act) => {
    const { id } = await manager.getOrCreate(params);
    vi.spyOn(adapter, method as 'deleteThread').mockResolvedValue({
      success: false,
      error: 'store is down',
    });

    await expect(act(id)).rejects.toThrow('store is down');
  });

  it('loses no change of a session when several come at once', async () => {
    const { id } = await manager.getOrCreate(params);
    await Promise.all([
      ...Array.from({ length: 10 }, () => manager.incrementMessageCount(id)),
      manager.update(id, { metadata: { theme: 'dark' } }),
      manager.archive(id),
      manager.incrementMessageCount(id),
    ]);

    expect(await manager.get(id)).toMatchObject({
      messageCount: 11,
      status: 'archived',
      metadata: { theme: 'dark' },
    });
  });

  it('goes on after a change that failed', async () => {
    const { id } = await manager.getOrCreate(params);
    vi.spyOn(adapter, 'updateThread').mockResolvedValueOnce({ success: false, error: 'disk full' });
    const failed = manager.archive(id);
    const counted = manager.incrementMessageCount(id);

    await expect(failed).rejects.toThrow('disk full');
    await counted;
    expect(await manager.get(id)).toMatchObject({ messageCount: 1, status: 'active' });
  });

  it('does not write a new session over one it could not read', async () => {
    const { id } = await manager.getOrCreate(params);
    await manager.incrementMessageCount(id);
    vi.spyOn(adapter, 'getThread').mockResolvedValueOnce({ success: false, error: 'timeout' });

    await expect(manager.getOrCreate(params)).rejects.toThrow('timeout');
    expect((await manager.get(id))?.messageCount).toBe(1);
  });
});
