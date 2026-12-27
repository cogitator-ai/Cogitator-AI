import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { datetime } from '../tools/datetime';
import { createToolContext } from './helpers/tool-context';

type Args = Parameters<typeof datetime.execute>[0];

describe('datetime', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date('2026-12-30T15:30:45.678Z'), toFake: ['Date'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const now = (args: Args = {}) => datetime.execute(args, createToolContext());

  it('is in UTC as ISO 8601 unless told otherwise, and names the zone of the system', async () => {
    expect(await now()).toEqual({
      datetime: '2026-12-30T15:30:45.678Z',
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      format: 'iso',
    });
  });

  it.each<[NonNullable<Args['format']>, string, RegExp]>([
    ['iso', 'Asia/Tokyo', /^2026-12-31T00:30:45$/],
    ['iso', 'America/New_York', /^2026-12-30T10:30:45$/],
    ['unix', 'Asia/Tokyo', /^1798644645$/],
    ['readable', 'Asia/Tokyo', /^Thursday, December 31, 2026 at 12:30:45\sAM GMT\+9$/],
    ['date', 'Asia/Tokyo', /^12\/31\/2026$/],
    ['time', 'America/New_York', /^10:30:45$/],
    ['time', 'Europe/Berlin', /^16:30:45$/],
  ])('as %s in %s', async (format, timezone, expected) => {
    expect(await now({ format, timezone })).toEqual({
      datetime: expect.stringMatching(expected),
      timezone,
      format,
    });
  });

  it('refuses a zone that does not exist', async () => {
    expect(await now({ timezone: 'Mars/Olympus' })).toEqual({
      error: 'Invalid timezone: Mars/Olympus',
      timezone: 'Mars/Olympus',
    });
  });
});
