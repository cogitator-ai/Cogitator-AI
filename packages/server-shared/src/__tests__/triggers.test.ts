import { describe, expect, it, vi } from 'vitest';
import type { InboxItem } from '@cogitator-ai/types';
import {
  ConformanceTriggers,
  MAX_TRIGGER_BODY_BYTES,
  handleTriggerRoute,
  listInboxRoute,
  patchInboxRoute,
  triggerRequestOf,
  type TriggersHost,
} from '../index.js';
import { generateOpenAPISpec } from '../openapi.js';

const request = (rawBody: string | Uint8Array) =>
  triggerRequestOf({ method: 'POST', headers: {}, rawBody, query: { token: ['a', 'b'] } });

describe('trigger routes', () => {
  it('reads the first value of a query parameter', () => {
    expect(request('').query).toEqual({ token: 'a' });
  });

  it.each([
    ['bytes', new Uint8Array(MAX_TRIGGER_BODY_BYTES + 1), 413],
    ['text, by its bytes and not its length', 'я'.repeat(MAX_TRIGGER_BODY_BYTES / 2 + 1), 413],
    ['nothing at the limit', new Uint8Array(MAX_TRIGGER_BODY_BYTES), 200],
  ])('refuses a body over the limit before the trigger sees it: %s', async (_name, raw, status) => {
    const handle = vi.fn(async () => ({ status: 200, body: {}, headers: { 'Retry-After': '1' } }));
    const host = { handle } as unknown as TriggersHost;
    const answer = await handleTriggerRoute(host, 'webhook', 'daily.webhook', request(raw));
    expect(answer.status).toBe(status);
    expect(handle).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
    expect(answer.headers).toEqual(status === 200 ? { 'Retry-After': '1' } : undefined);
  });

  it('hides a failure of the manager', async () => {
    const host = new ConformanceTriggers();
    vi.spyOn(host, 'handle').mockRejectedValue(new Error('db password is hunter2'));
    const answer = await handleTriggerRoute(host, 'fire', 'daily.api', request('{}'));
    expect(answer).toEqual({
      status: 500,
      body: { error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } },
    });
  });

  it("lists and changes only the caller's items", async () => {
    const host = new ConformanceTriggers();
    const alice = await listInboxRoute(host, { kind: 'result', limit: '1' }, 'alice');
    expect(alice).toMatchObject({ status: 200, body: { nextBefore: 3 } });
    expect((await patchInboxRoute(host, 'i-anon', { status: 'read' }, 'alice')).status).toBe(404);
    expect(
      (await patchInboxRoute(host, 'i-anon', { status: 'read' }, undefined, 'allow')).status
    ).toBe(200);
    expect(
      (await patchInboxRoute(host, 'i-anon', { status: 'read', extra: 1 }, undefined, 'allow'))
        .status
    ).toBe(400);
  });

  it('hands the filters of the query to the inbox, as the caller', async () => {
    const list = vi.fn(async () => []);
    const host = { inbox: { list } } as unknown as TriggersHost;
    const query = {
      status: 'unread, read',
      kind: 'approval',
      routineId: 'daily',
      before: '50',
      beforeId: 'i-9',
      limit: '200',
      userId: 'bob',
    };
    await listInboxRoute(host, query, 'alice');
    await listInboxRoute(host, { beforeId: 'i-9' }, undefined, 'allow');

    expect(list.mock.calls).toEqual([
      [
        {
          userId: 'alice',
          limit: 201,
          status: ['unread', 'read'],
          kind: ['approval'],
          routineId: 'daily',
          before: 50,
          beforeId: 'i-9',
        },
      ],
      [{ userId: null, limit: 51 }],
    ]);
  });

  it.each([
    { status: 'gone' },
    { status: 'unread,gone' },
    { kind: 'nonsense' },
    { before: 'yesterday' },
  ])('refuses the inbox query %j', async (query) => {
    const answer = await listInboxRoute(new ConformanceTriggers(), query, 'alice');
    expect(answer).toMatchObject({ status: 400, body: { error: { code: 'INVALID_INPUT' } } });
  });

  it('closes the inbox to callers without a user id unless anonymous is allowed explicitly', async () => {
    const host = new ConformanceTriggers();
    for (const anonymous of [undefined, 'deny'] as const) {
      expect(await listInboxRoute(host, {}, undefined, anonymous)).toMatchObject({
        status: 401,
        body: { error: { code: 'UNAUTHORIZED' } },
      });
      expect(
        (await patchInboxRoute(host, 'i-anon', { status: 'read' }, undefined, anonymous)).status
      ).toBe(401);
    }
    expect(await listInboxRoute(host, {}, undefined, 'allow')).toMatchObject({ status: 200 });
    expect((await listInboxRoute(host, {}, 'alice')).status).toBe(200);
  });

  it('pages by the time and id of the last item, so items of one millisecond are all shown', async () => {
    const items: InboxItem[] = ['a', 'b', 'c'].map((id) => ({
      id,
      kind: 'result',
      title: id,
      summary: '',
      status: 'unread',
      createdAt: 5,
      userId: 'u',
    }));
    const host: TriggersHost = {
      handle: async () => ({ status: 404, body: {} }),
      inbox: {
        list: async (filter) =>
          items
            .filter(
              (item) =>
                filter?.before === undefined ||
                item.createdAt < filter.before ||
                (filter.beforeId !== undefined &&
                  item.createdAt === filter.before &&
                  item.id < filter.beforeId)
            )
            .sort((a, b) => (a.id < b.id ? 1 : -1))
            .slice(0, filter?.limit ?? 50),
        get: async () => null,
        update: async () => null,
      },
    };
    const seen: string[] = [];
    let query: Record<string, string> = { limit: '1' };
    for (let page = 0; page < 5; page++) {
      const answer = await listInboxRoute(host, query, 'u');
      const body = answer.body as {
        items: InboxItem[];
        nextBefore?: number;
        nextBeforeId?: string;
      };
      seen.push(...body.items.map((item) => item.id));
      if (body.nextBefore === undefined || body.nextBeforeId === undefined) break;
      query = { limit: '1', before: String(body.nextBefore), beforeId: body.nextBeforeId };
    }
    expect(seen).toEqual(['c', 'b', 'a']);
    const whole = await listInboxRoute(host, { limit: '3' }, 'u');
    expect(Object.keys(whole.body as object)).toEqual(['items']);
  });

  it('documents the routes only for a server with triggers', () => {
    const ctx = { agents: {}, workflows: {}, swarms: {} };
    const without = generateOpenAPISpec(ctx, {});
    expect(without.paths['/inbox']).toBeUndefined();
    const spec = generateOpenAPISpec(ctx, { triggers: true });
    expect(Object.keys(spec.paths)).toEqual(
      expect.arrayContaining([
        '/triggers/{id}/fire',
        '/triggers/{id}/webhook',
        '/inbox',
        '/inbox/{id}',
      ])
    );
    expect(spec.components?.schemas?.InboxItem).toBeDefined();
  });
});
