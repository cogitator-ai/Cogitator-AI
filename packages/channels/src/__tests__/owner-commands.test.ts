import { describe, it, expect, vi } from 'vitest';
import { OwnerCommandsMiddleware } from '../middleware/owner-commands';
import type { OwnerCommandsConfig } from '../middleware/owner-commands';
import { pass } from './access-helpers';

const COMMANDS = ['/status', '/sessions', '/help', '/users', '/compact', '/model x', '/restart'];

function commands(config: Partial<OwnerCommandsConfig> = {}) {
  return new OwnerCommandsMiddleware({
    ownerIds: { telegram: 'owner' },
    onStatus: () => 'status',
    onSessions: () => 'sessions',
    onUsers: () => 'users',
    onCompact: async () => 'compacted',
    onModel: () => 'switched',
    onRestart: async () => {},
    ...config,
  });
}

async function answered(mw: OwnerCommandsMiddleware, userId: string, channelType = 'telegram') {
  const done: string[] = [];
  for (const text of COMMANDS) {
    const { passed, replies } = await pass(mw, { userId, channelType, text });
    expect(replies).toHaveLength(passed ? 0 : 1);
    if (!passed) done.push(text);
  }
  return done;
}

describe('OwnerCommandsMiddleware', () => {
  it('runs every command for the owner, on their channel type only', async () => {
    expect(await answered(commands(), 'owner')).toEqual(COMMANDS);
    expect(await answered(commands(), 'owner', 'discord')).toEqual([]);
  });

  it.each(['helper', 'telegram:helper'])(
    'runs only the harmless commands for the authorized user %s',
    async (entry) => {
      const mw = commands({ authorizedUserIds: [entry] });
      expect(await answered(mw, 'helper')).toEqual(['/status', '/sessions', '/help']);
    }
  );

  it('sends the commands of everyone else to the agent and runs none', async () => {
    const onRestart = vi.fn(async () => {});
    const mw = commands({ onRestart });
    expect(await answered(mw, 'stranger')).toEqual([]);
    expect(onRestart).not.toHaveBeenCalled();
  });

  it.each(['help', '/help'])(
    'opens the public command %s to everyone, and no other',
    async (cmd) => {
      expect(await answered(commands({ publicCommands: [cmd] }), 'stranger')).toEqual(['/help']);
    }
  );

  it('leaves plain text and unknown commands to the agent', async () => {
    for (const text of ['Hello there', '/unknown_cmd', '/constructor', 'say /status']) {
      expect(await pass(commands(), { userId: 'owner', text })).toEqual({
        passed: true,
        replies: [],
      });
    }
  });

  it('takes a command in any case, addressed to the bot by name', async () => {
    const { replies } = await pass(commands(), { userId: 'owner', text: '/Status@my_bot' });
    expect(replies).toEqual(['status']);
  });

  it('hands the model and the user of /model on, and asks for a model when there is none', async () => {
    const onModel = vi.fn(() => 'switched');
    const mw = commands({ onModel });

    await pass(mw, { userId: 'owner', text: '/model\nopenai/gpt-4o  @alice' });
    const bare = await pass(mw, { userId: 'owner', text: '/model' });

    expect(onModel.mock.calls).toEqual([['openai/gpt-4o', '@alice']]);
    expect(bare.replies).toEqual(['Usage: /model <name> [@user]']);
  });

  it('restarts, and names the model it switched to', async () => {
    const onRestart = vi.fn(async () => {});
    const mw = commands({ onRestart, onModel: undefined });
    const say = async (text: string) => (await pass(mw, { userId: 'owner', text })).replies;

    expect(await say('/restart')).toEqual(['Restarting...']);
    expect(onRestart).toHaveBeenCalledTimes(1);
    expect(await say('/model openai/gpt-4o')).toEqual(['Model set to: openai/gpt-4o']);
  });

  it('compacts the thread the command came from, or what it names', async () => {
    const onCompact = vi.fn(async () => 'done');
    const mw = commands({ onCompact });

    await pass(mw, { userId: 'owner', text: '/compact' });
    await pass(mw, { userId: 'owner', text: '/compact all' });

    expect(onCompact.mock.calls).toEqual([
      ['current', 'thread_1'],
      ['all', 'thread_1'],
    ]);
  });
});
