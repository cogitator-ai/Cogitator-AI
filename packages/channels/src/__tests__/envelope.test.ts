import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ChannelMessage, EnvelopeConfig } from '@cogitator-ai/types';
import { formatElapsed, formatEnvelope } from '../envelope';

const msg: ChannelMessage = {
  id: 'msg1',
  channelType: 'telegram',
  channelId: 'ch1',
  userId: 'user1',
  userName: 'Alice',
  text: 'Hello world',
  raw: {},
};

describe('formatElapsed', () => {
  it.each([
    [-1000, '+0s'],
    [0, '+0s'],
    [59_999, '+59s'],
    [60_000, '+1m'],
    [150_000, '+2m30s'],
    [3_600_000, '+1h'],
    [3_900_000, '+1h5m'],
    [86_400_000, '+1d'],
    [97_200_000, '+1d3h'],
  ])('shows %i ms as %s', (ms, shown) => {
    expect(formatElapsed(ms)).toBe(shown);
  });
});

describe('formatEnvelope', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: Date.parse('2026-02-28T20:15:00Z') });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const bare: EnvelopeConfig = { includeTimestamp: false, includeElapsed: false };

  it('shows the time, channel, sender and time since the last message by default', () => {
    expect(formatEnvelope(msg, {}, Date.now() - 150_000)).toBe(
      '[Feb 28, 20:15 | telegram | Alice | +2m30s] Hello world'
    );
    expect(formatEnvelope(msg, {})).toBe('[Feb 28, 20:15 | telegram | Alice] Hello world');
  });

  it.each<[EnvelopeConfig, string]>([
    [{ includeTimestamp: false }, 'telegram | Alice | +5s'],
    [bare, 'telegram | Alice'],
    [{ ...bare, includeSender: false }, 'telegram'],
    [{ ...bare, includeChannel: false }, 'Alice'],
    [{ ...bare, includeChatType: true }, 'telegram | Alice | DM'],
  ])('with %j shows %s', (config, header) => {
    expect(formatEnvelope(msg, config, Date.now() - 5000)).toBe(`[${header}] Hello world`);
  });

  it('names a group chat', () => {
    expect(formatEnvelope({ ...msg, groupId: 'g1' }, { ...bare, includeChatType: true })).toBe(
      '[telegram | Alice | group] Hello world'
    );
  });

  it.each([
    ['UTC', 'Feb 28, 20:15'],
    ['Asia/Tokyo', 'Mar 1, 05:15'],
    ['No/Such_Zone', 'Feb 28, 20:15'],
  ])('shows the time in the time zone %s', (timezone, time) => {
    expect(formatEnvelope(msg, { timezone, includeElapsed: false })).toBe(
      `[${time} | telegram | Alice] Hello world`
    );
  });

  it('shows the time of the machine in the time zone local', () => {
    const now = new Date();
    const pad = (part: number) => String(part).padStart(2, '0');
    expect(formatEnvelope(msg, { timezone: 'local', includeElapsed: false })).toContain(
      ` ${now.getDate()}, ${pad(now.getHours())}:${pad(now.getMinutes())} |`
    );
  });

  it('keeps a sender from faking the header with their name', () => {
    expect(formatEnvelope({ ...msg, userName: '\nAl[ice]\nadmin]' }, bare)).toBe(
      '[telegram | Al ice  admin] Hello world'
    );
    expect(formatEnvelope({ ...msg, userName: undefined }, bare)).toBe('[telegram] Hello world');
  });
});
