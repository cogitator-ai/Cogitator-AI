import { PassThrough } from 'node:stream';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ChannelMessage } from '@cogitator-ai/types';
import { TerminalChannel, type TerminalConfig } from '../channels/terminal';

describe('TerminalChannel', () => {
  const realStdin = Object.getOwnPropertyDescriptor(process, 'stdin')!;
  const realColumns = Object.getOwnPropertyDescriptor(process.stdout, 'columns');
  let input: PassThrough;
  let written: string[];
  let channel: TerminalChannel | undefined;

  beforeEach(() => {
    input = new PassThrough();
    written = [];
    Object.defineProperty(process, 'stdin', { configurable: true, value: input });
    Object.defineProperty(process.stdout, 'columns', { configurable: true, value: 80 });
    vi.stubEnv('COGITATOR_FORCE_TERMINAL', '1');
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });
  });

  afterEach(async () => {
    await channel?.stop();
    channel = undefined;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    Object.defineProperty(process, 'stdin', realStdin);
    if (realColumns) Object.defineProperty(process.stdout, 'columns', realColumns);
    else Reflect.deleteProperty(process.stdout, 'columns');
  });

  async function open(
    config: TerminalConfig = {},
    handle?: (msg: ChannelMessage) => Promise<void>
  ) {
    const onExit = vi.fn();
    const received: ChannelMessage[] = [];
    channel = new TerminalChannel({
      userName: 'Ann',
      userId: 'u1',
      prompt: 'you> ',
      onExit,
      ...config,
    });
    channel.onMessage(async (msg) => {
      received.push(msg);
      await handle?.(msg);
    });
    await channel.start();
    const type = async (keys: string) => {
      input.write(keys);
      await new Promise((resolve) => setImmediate(resolve));
    };
    const prompts = () => written.join('').split('you> ').length - 1;
    return { channel, onExit, received, type, prompts };
  }

  it('sends a typed line as a message and asks for the next one after the answer', async () => {
    let answer = () => {};
    const { received, type, prompts } = await open({}, () => new Promise((r) => (answer = r)));
    const before = prompts();
    await type('  hello \r');

    expect(received).toEqual([
      expect.objectContaining({
        channelType: 'terminal',
        channelId: 'terminal',
        userId: 'u1',
        userName: 'Ann',
        text: 'hello',
      }),
    ]);
    written = [];
    answer();
    await type('');
    expect(before).toBeGreaterThan(0);
    expect(prompts()).toBe(1);
  });

  it('asks again after an empty line without sending it', async () => {
    const { received, type, prompts } = await open();
    written = [];
    await type('   \r');
    expect(received).toEqual([]);
    expect(prompts()).toBeGreaterThan(0);
  });

  it('shows a failed answer and goes on', async () => {
    const { received, type } = await open({}, async (msg) => {
      if (msg.text === 'first') throw new Error('model down');
    });
    await type('first\r');
    expect(written.join('')).toContain('Error: model down');
    await type('second\r');
    expect(received.map((msg) => msg.text)).toEqual(['first', 'second']);
  });

  it.each([
    ['/quit', '/quit\r'],
    ['exit', 'exit\r'],
    ['Ctrl+C', '\x03'],
    ['Ctrl+D', '\x04'],
  ])('asks the application to leave on %s and sends no message', async (_name, keys) => {
    const { onExit, received, type } = await open();
    await type(keys);
    expect(onExit).toHaveBeenCalledTimes(1);
    expect(received).toEqual([]);
  });

  it('does not ask the application to leave when it is stopped', async () => {
    const { channel: open_, onExit, received, type } = await open();
    await open_.stop();
    await type('hello\r');
    expect(onExit).not.toHaveBeenCalled();
    expect(received).toEqual([]);
  });

  it('writes a streamed answer over its previous lines, wrapped ones too', async () => {
    const { channel: terminal, type } = await open({}, () => new Promise(() => {}));
    await type('hi\r');
    written = [];
    const id = await terminal.sendText('terminal', `short\n${'x'.repeat(100)}`);
    await terminal.editText('terminal', id, 'new');
    await terminal.editText('terminal', id, 'newer');

    expect(written).toEqual([
      `short\n${'x'.repeat(100)}\n`,
      '\x1b[3A\x1b[J',
      'new\n',
      '\x1b[1A\x1b[J',
      'newer\n',
    ]);
  });

  it('counts lines as they are when the output has no width', async () => {
    Object.defineProperty(process.stdout, 'columns', { configurable: true, value: undefined });
    const { channel: terminal, type } = await open({}, () => new Promise(() => {}));
    await type('hi\r');
    written = [];
    const id = await terminal.sendText('terminal', `short\n${'x'.repeat(100)}`);
    await terminal.editText('terminal', id, 'new');
    expect(written[1]).toBe('\x1b[2A\x1b[J');
  });

  it('asks for nothing when it is stopped before the answer came', async () => {
    let answer = () => {};
    const { channel: terminal, type } = await open({}, () => new Promise((r) => (answer = r)));
    await type('hi\r');
    await terminal.stop();
    written = [];
    answer();
    await type('');
    expect(written).toEqual([]);
  });

  it('puts a message nobody asked for above the prompt, keeping what was typed', async () => {
    const { channel: terminal, type } = await open();
    await type('half a li');
    written = [];
    await terminal.sendText('terminal', 'Reminder!');

    expect(written.slice(0, 2)).toEqual(['\r\x1b[K', 'Reminder!\n']);
    expect(written.slice(2).join('')).toContain('you> half a li');
  });

  it('shows the name and address of a file', async () => {
    const { channel: terminal } = await open();
    written = [];
    const file = { type: 'file', mimeType: 'application/pdf' } as const;
    await terminal.sendFile('terminal', {
      ...file,
      filename: 'a.pdf',
      url: 'https://x.test/a.pdf',
    });
    await terminal.sendFile('terminal', file);
    expect(written).toEqual(['  [a.pdf] https://x.test/a.pdf\n', '  [application/pdf]\n']);
  });

  it('reads nothing when the process has no terminal', async () => {
    vi.stubEnv('COGITATOR_FORCE_TERMINAL', '');
    const { received, type } = await open();
    await type('hello\r');
    expect(received).toEqual([]);
    expect(written).toEqual([]);
  });
});
