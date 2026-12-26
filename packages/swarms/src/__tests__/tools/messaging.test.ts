import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import type { HierarchicalConfig, ToolContext } from '@cogitator-ai/types';
import { createHierarchyMessageAuthorizer, createMessagingTools } from '../../tools/messaging';
import { InMemoryMessageBus } from '../../communication/message-bus';
import { HierarchicalStrategy } from '../../strategies/hierarchical';
import { MockCoordinator } from '../strategies/__mocks__/mock-coordinator';
import { createMockSwarmAgent } from '../strategies/__mocks__/mock-helpers';

const ctx: ToolContext = { agentId: 'a', runId: 'r', signal: new AbortController().signal };

describe('messaging tools', () => {
  let bus: InMemoryMessageBus;
  let alice: ReturnType<typeof createMessagingTools>;
  let bob: ReturnType<typeof createMessagingTools>;

  beforeEach(() => {
    bus = new InMemoryMessageBus({ enabled: true });
    alice = createMessagingTools(bus, 'alice', 'swarm-1', { replyTimeout: 2000 });
    bob = createMessagingTools(bus, 'bob', 'swarm-1');
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const send = (to: string, message: string, channel?: string) =>
    alice.sendMessage.execute({ to, message, channel }, ctx);

  it('sends messages and broadcasts in the name of the agent', async () => {
    const sent = await send('bob', 'hi', 'ops');
    const broadcast = await alice.broadcastMessage.execute({ message: 'all' }, ctx);

    expect(sent).toEqual({ sent: true, messageId: bus.getAllMessages()[0].id });
    expect(broadcast).toEqual({ broadcasted: true, from: 'alice', channel: 'default' });
    expect(bus.getAllMessages()).toMatchObject([
      {
        swarmId: 'swarm-1',
        from: 'alice',
        to: 'bob',
        type: 'request',
        content: 'hi',
        channel: 'ops',
      },
      {
        swarmId: 'swarm-1',
        from: 'alice',
        to: 'broadcast',
        type: 'notification',
        content: 'all',
      },
    ]);
  });

  it('refuses messages to self', async () => {
    expect(await send('alice', 'hi')).toEqual({
      sent: false,
      error: 'You cannot send a message to yourself',
    });
    expect(bus.getAllMessages()).toEqual([]);
  });

  describe('read_messages', () => {
    const read = async (args: Parameters<typeof bob.readMessages.execute>[0]) =>
      (await bob.readMessages.execute(args, ctx)).messages.map((m) => m.content);

    it('hands out unread messages once, oldest first', async () => {
      for (const content of ['one', 'two', 'three']) await send('bob', content);

      expect(await read({ unreadOnly: true, limit: 1 })).toEqual(['one']);
      expect(await read({ unreadOnly: true })).toEqual(['two', 'three']);
      expect(await read({ unreadOnly: true })).toEqual([]);
    });

    it('shows the latest messages, ten by default, and marks them as read', async () => {
      for (let i = 1; i <= 12; i++) await send('bob', String(i));

      expect(await read({ limit: 2 })).toEqual(['11', '12']);
      expect(await read({ limit: 0 })).toEqual([]);
      expect(await read({})).toEqual(['3', '4', '5', '6', '7', '8', '9', '10', '11', '12']);
      expect(await read({ unreadOnly: true })).toEqual(['1', '2']);
    });

    it('filters by sender and by channel', async () => {
      await send('bob', 'from alice', 'ops');
      await createMessagingTools(bus, 'carol').sendMessage.execute(
        { to: 'bob', message: 'from carol', channel: 'dev' },
        ctx
      );

      expect(await read({ from: 'carol' })).toEqual(['from carol']);
      expect(await read({ channel: 'ops' })).toEqual(['from alice']);
    });

    it('leaves the messages the agent sent itself unread for others', async () => {
      await send('bob', 'hello');
      await alice.readMessages.execute({}, ctx);

      expect(bus.getUnreadMessages('bob')).toHaveLength(1);
    });
  });

  describe('replies', () => {
    const ping = () =>
      alice.sendMessage.execute({ to: 'bob', message: 'ping', waitForReply: true }, ctx);

    it('waits for the reply to its own message, not for another one', async () => {
      const waiting = ping();
      const [request] = bus.getAllMessages();
      await bus.send({
        swarmId: 'swarm-1',
        from: 'bob',
        to: 'alice',
        type: 'request',
        content: 'unrelated',
        replyTo: request.id,
      });
      await bus.send({
        swarmId: 'swarm-1',
        from: 'carol',
        to: 'alice',
        type: 'response',
        content: 'not from bob',
        replyTo: request.id,
      });
      await bus.send({
        swarmId: 'swarm-1',
        from: 'bob',
        to: 'alice',
        type: 'response',
        content: 'to something else',
        replyTo: 'msg_other',
      });

      const reply = await bob.replyToMessage.execute(
        { originalMessageId: request.id, message: 'pong' },
        ctx
      );

      expect(reply).toMatchObject({ success: true, to: 'alice' });
      expect(await waiting).toEqual({
        sent: true,
        messageId: request.id,
        reply: 'pong',
        replyId: reply.replyId,
      });
      expect(bus.getUnreadMessages('alice').map((m) => m.content)).toEqual([
        'unrelated',
        'not from bob',
        'to something else',
      ]);
      expect(bus.getUnreadMessages('bob')).toEqual([]);
    });

    it('takes a reply that came while the message was being sent', async () => {
      bus.subscribe('bob', (message) => {
        void bob.replyToMessage.execute({ originalMessageId: message.id, message: 'pong' }, ctx);
      });

      expect(await ping()).toMatchObject({ sent: true, reply: 'pong' });
    });

    it('gives up waiting after replyTimeout', async () => {
      vi.useFakeTimers();
      let result: unknown;
      void ping().then((value) => (result = value));

      await vi.advanceTimersByTimeAsync(1999);
      expect(result).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);

      expect(result).toMatchObject({ sent: true, reply: null, timeout: true });
    });

    it('refuses to reply to an unknown message or to its own', async () => {
      const { messageId } = await send('bob', 'hi');
      const reply = (tools: typeof alice, id: string) =>
        tools.replyToMessage.execute({ originalMessageId: id, message: 'x' }, ctx);

      expect(await reply(bob, 'msg_nope')).toEqual({
        success: false,
        error: 'Original message not found',
      });
      expect(await reply(alice, messageId!)).toEqual({
        success: false,
        error: 'You cannot reply to your own message',
      });
      const carol = createMessagingTools(bus, 'carol');
      expect(await reply(carol, messageId!)).toMatchObject({ success: false });
      expect(bus.getAllMessages()).toHaveLength(1);
    });
  });

  describe('in a hierarchical swarm', () => {
    let coordinator: MockCoordinator;

    async function toolsOf(name: string, config?: HierarchicalConfig) {
      coordinator = new MockCoordinator();
      coordinator.addAgent(createMockSwarmAgent('boss', { role: 'supervisor' }));
      coordinator.addAgent(createMockSwarmAgent('w1', { role: 'worker' }));
      coordinator.addAgent(createMockSwarmAgent('w2', { role: 'worker' }));
      if (config) await new HierarchicalStrategy(coordinator, config).execute({ input: 'x' });
      return createMessagingTools(coordinator.messageBus, name, 's', {
        authorize: createHierarchyMessageAuthorizer(coordinator, coordinator.blackboard, name),
      });
    }

    async function allowed(name: string, config?: HierarchicalConfig) {
      const tools = await toolsOf(name, config);
      const { sent } = await tools.sendMessage.execute({ to: 'w2', message: 'psst' }, ctx);
      const { broadcasted } = await tools.broadcastMessage.execute({ message: 'all' }, ctx);
      const toBoss = await tools.sendMessage.execute({ to: 'boss', message: 'status' }, ctx);
      return { worker: sent, everyone: broadcasted, boss: toBoss.sent };
    }

    it.each<[string, string, HierarchicalConfig | undefined, boolean]>([
      ['keeps workers apart by default', 'w1', {}, false],
      [
        'keeps workers apart when messages go through the supervisor',
        'w1',
        { workerCommunication: true },
        false,
      ],
      [
        'keeps workers apart when only the route is direct',
        'w1',
        { routeThrough: 'direct' },
        false,
      ],
      [
        'lets workers talk directly when both are set',
        'w1',
        { workerCommunication: true, routeThrough: 'direct' },
        true,
      ],
      ['restricts nobody before the strategy ran', 'w1', undefined, true],
    ])('%s', async (_title, name, config, open) => {
      expect(await allowed(name, config)).toEqual({ worker: open, everyone: open, boss: true });
    });

    it('lets the supervisor message its workers and broadcast', async () => {
      const boss = await toolsOf('boss', {});

      expect(await boss.sendMessage.execute({ to: 'w1', message: 'go' }, ctx)).toMatchObject({
        sent: true,
      });
      expect(await boss.broadcastMessage.execute({ message: 'all' }, ctx)).toMatchObject({
        broadcasted: true,
      });
    });

    it('refuses a reply to a worker as well', async () => {
      const tools = await toolsOf('w1', {});
      const message = await coordinator.messageBus.send({
        swarmId: 's',
        from: 'w2',
        to: 'w1',
        type: 'request',
        content: 'psst',
      });

      expect(
        await tools.replyToMessage.execute({ originalMessageId: message.id, message: 'yes' }, ctx)
      ).toEqual({
        success: false,
        error: 'Workers cannot message each other; send your message to boss',
      });
    });
  });
});
