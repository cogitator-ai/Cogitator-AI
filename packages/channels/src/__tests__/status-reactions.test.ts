import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Channel, StatusReactionConfig } from '@cogitator-ai/types';
import { StatusReactionTracker } from '../status-reactions';

const EYES = '\u{1F440}';
const THINKING = '\u{1F914}';
const FIRE = '\u{1F525}';
const THUMBS_UP = '\u{1F44D}';
const SCREAM = '\u{1F631}';
const YAWN = '\u{1F971}';
const FEAR = '\u{1F628}';

describe('StatusReactionTracker', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function track(config: StatusReactionConfig = {}) {
    const reactions: string[] = [];
    const setReaction = vi.fn(async (channelId: string, messageId: string, emoji: string) => {
      expect([channelId, messageId]).toEqual(['ch1', 'msg1']);
      reactions.push(emoji);
    });
    const channel = { type: 'telegram', setReaction } as unknown as Channel;
    const tracker = new StatusReactionTracker(channel, 'ch1', 'msg1', {
      enabled: true,
      debounceMs: 100,
      stallSoftMs: 1000,
      stallHardMs: 5000,
      ...config,
    });
    return { tracker, reactions, setReaction };
  }

  it('shows a phase only once it lasts, and the end at once', () => {
    const { tracker, reactions } = track();
    tracker.setPhase('queued');
    vi.advanceTimersByTime(99);
    tracker.setPhase('thinking');
    vi.advanceTimersByTime(99);
    expect(reactions).toEqual([]);
    vi.advanceTimersByTime(1);
    tracker.setPhase('tool');
    vi.advanceTimersByTime(100);
    tracker.setPhase('queued');
    tracker.setPhase('done');
    vi.advanceTimersByTime(10_000);
    expect(reactions).toEqual([THINKING, FIRE, THUMBS_UP]);
  });

  it('shows a failure, and custom emojis where they are set', () => {
    const { tracker, reactions } = track({ emojis: { queued: '\u{23F3}' } });
    tracker.setPhase('queued');
    vi.advanceTimersByTime(100);
    tracker.setPhase('error');
    expect(reactions).toEqual(['\u{23F3}', SCREAM]);
  });

  it('shows that a phase takes long, then very long, without starting over when it repeats', () => {
    const { tracker, reactions } = track();
    tracker.setPhase('queued');
    vi.advanceTimersByTime(100);
    vi.advanceTimersByTime(999);
    tracker.setPhase('queued');
    expect(reactions).toEqual([EYES]);
    vi.advanceTimersByTime(1);
    expect(reactions).toEqual([EYES, YAWN]);
    vi.advanceTimersByTime(4000);
    expect(reactions).toEqual([EYES, YAWN, FEAR]);
  });

  it('counts how long a phase takes from its own start', () => {
    const { tracker, reactions } = track();
    tracker.setPhase('thinking');
    vi.advanceTimersByTime(1000);
    tracker.setPhase('tool');
    vi.advanceTimersByTime(1000);
    expect(reactions).toEqual([THINKING, FIRE]);
    vi.advanceTimersByTime(100);
    expect(reactions).toEqual([THINKING, FIRE, YAWN]);
  });

  it('shows nothing after dispose', () => {
    const { tracker, reactions } = track();
    tracker.setPhase('thinking');
    vi.advanceTimersByTime(100);
    tracker.setPhase('tool');
    tracker.dispose();
    tracker.setPhase('done');
    vi.advanceTimersByTime(10_000);
    expect(reactions).toEqual([THINKING]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('goes on when the channel refuses a reaction', async () => {
    const { tracker, setReaction } = track();
    setReaction.mockRejectedValueOnce(new Error('REACTION_INVALID'));
    tracker.setPhase('queued');
    await vi.advanceTimersByTimeAsync(100);
    tracker.setPhase('done');
    expect(setReaction).toHaveBeenCalledTimes(2);
  });
});
