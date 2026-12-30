import type { Channel, StreamConfig } from '@cogitator-ai/types';
import { cutBetweenCharacters } from './formatters/markdown';

/** Where a streamed reply goes inside the chat, and whether its draft can be stopped. */
export interface StreamTarget {
  /** The topic of the chat to stream into */
  topicId?: string;
  /** Show a stop button on the draft, where the channel has one */
  canStop?: boolean;
}

const DEFAULT_FLUSH_INTERVAL = 500;
const DEFAULT_MIN_CHUNK_SIZE = 20;
/** The most a written character grows by when it is formatted: `&` becomes `&amp;`. */
const MAX_GROWTH = 5;

interface Segment {
  messageId: string | null;
  lastSentText: string;
}

function createSegment(): Segment {
  return { messageId: null, lastSentText: '' };
}

function findSplitPoint(text: string, limit: number): number {
  const newline = text.lastIndexOf('\n', limit);
  if (newline >= Math.floor(limit / 2)) return newline + 1;
  const space = text.lastIndexOf(' ', limit);
  if (space > 0) return space + 1;
  if (newline > 0) return newline + 1;
  return cutBetweenCharacters(text, limit);
}

export class StreamBuffer {
  private buffer = '';
  private segment: Segment = createSegment();
  private readonly messageIds: string[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private ops: Promise<void> = Promise.resolve();
  private flushing = false;
  private readonly draftIdValue: number | null = null;
  private draftFailed = false;
  private replySent = false;
  private stopped = false;
  /** Full messages not delivered yet, in order. Nothing after them is sent before they are. */
  private readonly undelivered: { segment: Segment; text: string }[] = [];
  /** The length the buffer can grow to before its formatted text has to be measured again */
  private fitsUntil = 0;

  constructor(
    private readonly channel: Channel,
    private readonly channelId: string,
    private readonly config: StreamConfig = {
      flushInterval: DEFAULT_FLUSH_INTERVAL,
      minChunkSize: DEFAULT_MIN_CHUNK_SIZE,
    },
    private readonly replyTo?: string,
    useDraft = false,
    private readonly format: (text: string) => string = (text) => text,
    private readonly target: StreamTarget = {}
  ) {
    if (useDraft && channel.sendDraft) {
      this.draftIdValue = Math.floor(Math.random() * 2_147_483_646) + 1;
    }
  }

  start(): void {
    this.stopped = false;
    this.scheduleNext();
  }

  append(token: string): void {
    this.buffer += token;

    const limit = this.config.maxMessageChars;
    if (!limit || limit <= 0 || !Number.isFinite(limit)) return;

    while (!this.fits(limit)) {
      const splitAt = this.splitPoint(limit);
      const head = this.buffer.slice(0, splitAt).trimEnd();
      this.buffer = this.buffer.slice(splitAt);
      this.fitsUntil = 0;
      if (!head) continue;
      this.commit(this.segment, head);
      this.segment = createSegment();
    }
  }

  /** Whether the buffer goes out as one message, as written and as formatted. */
  private fits(limit: number): boolean {
    const written = this.buffer.length;
    if (written > limit) return false;
    if (written <= this.fitsUntil) return true;
    const formatted = this.format(this.buffer).length;
    if (formatted > limit) return false;
    this.fitsUntil = written + Math.floor((limit - formatted) / MAX_GROWTH);
    return true;
  }

  /** Where to end the message, so that what comes before fits the limit once it is formatted. */
  private splitPoint(limit: number): number {
    let room = limit;
    for (;;) {
      const splitAt = findSplitPoint(this.buffer, room);
      const formatted = this.format(this.buffer.slice(0, splitAt).trimEnd()).length;
      if (formatted <= limit || room === 1) return splitAt;
      room = Math.max(1, Math.floor((room * limit) / formatted));
    }
  }

  forceNewMessage(): void {
    if (this.buffer) {
      this.commit(this.segment, this.buffer);
    }
    this.buffer = '';
    this.fitsUntil = 0;
    this.segment = createSegment();
  }

  /** The id of the draft the reply streams into, or null when it streams by editing messages. */
  get draftId(): number | null {
    return this.draftActive ? this.draftIdValue : null;
  }

  getMessageIds(): readonly string[] {
    return this.messageIds;
  }

  async finish(): Promise<string> {
    this.stopTimer();

    if (this.buffer) {
      this.undelivered.push({ segment: this.segment, text: this.buffer });
    }
    await this.enqueue(() => this.deliver());

    return this.messageIds[this.messageIds.length - 1] ?? '';
  }

  async abort(): Promise<void> {
    this.stopTimer();
    await this.ops;

    if (this.config.deleteOnAbort && this.channel.deleteMessage) {
      for (const id of this.messageIds) {
        try {
          await this.channel.deleteMessage(this.channelId, id);
        } catch {}
      }
    }
  }

  private stopTimer(): void {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private enqueue(op: () => Promise<void>): Promise<void> {
    const next = this.ops.then(op);
    this.ops = next.catch(() => {});
    return next;
  }

  private get draftActive(): boolean {
    return this.draftIdValue !== null && !this.draftFailed;
  }

  private async sendNew(segment: Segment, text: string): Promise<void> {
    const msgId = await this.channel.sendText(this.channelId, this.format(text), {
      replyTo: this.replySent ? undefined : this.replyTo,
      format: 'markdown',
      ...(this.target.topicId ? { topicId: this.target.topicId } : {}),
    });
    this.replySent = true;
    segment.messageId = msgId;
    segment.lastSentText = text;
    this.trackMessageId(msgId);
  }

  private async edit(segment: Segment, messageId: string, text: string): Promise<void> {
    await this.channel.editText(
      this.channelId,
      messageId,
      this.format(text),
      ...(this.target.topicId ? [{ topicId: this.target.topicId }] : [])
    );
    segment.lastSentText = text;
  }

  private commit(segment: Segment, text: string): void {
    this.undelivered.push({ segment, text });
    void this.enqueue(() => this.deliver()).catch(() => {});
  }

  /** Sends what is not delivered yet. What fails stays first in line for the next call. */
  private async deliver(): Promise<void> {
    for (let next = this.undelivered[0]; next; next = this.undelivered[0]) {
      const { segment, text } = next;
      if (this.draftActive || !segment.messageId) await this.sendNew(segment, text);
      else if (text !== segment.lastSentText) await this.edit(segment, segment.messageId, text);
      this.undelivered.shift();
    }
  }

  private trackMessageId(id: string): void {
    if (id && !this.messageIds.includes(id)) {
      this.messageIds.push(id);
    }
  }

  private scheduleNext(): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      void this.flush().then(() => this.scheduleNext());
    }, this.config.flushInterval);
  }

  private async flush(): Promise<void> {
    if (this.flushing || this.stopped) return;

    const text = this.buffer;
    const segment = this.segment;
    if (text.length === 0) return;

    const hasMessage = segment.messageId !== null || segment.lastSentText !== '';
    if (!hasMessage && this.config.minInitialChars && text.length < this.config.minInitialChars) {
      return;
    }
    if (text.length < this.config.minChunkSize) return;
    if (text === segment.lastSentText) return;

    this.flushing = true;
    try {
      await this.enqueue(() => this.sendUpdate(segment, text));
    } finally {
      this.flushing = false;
    }
  }

  /** Whether the full text of the segment is in line already, so a part of it must not follow. */
  private outdated(segment: Segment): boolean {
    return this.stopped || segment !== this.segment;
  }

  private async sendUpdate(segment: Segment, text: string): Promise<void> {
    if (this.outdated(segment)) return;

    if (this.draftActive) {
      try {
        await this.channel.sendDraft!(this.channelId, this.draftIdValue!, this.format(text), {
          format: 'markdown',
          ...(this.target.topicId ? { topicId: this.target.topicId } : {}),
          ...(this.target.canStop ? { canStop: true } : {}),
        });
        segment.lastSentText = text;
      } catch {
        this.draftFailed = true;
      }
      return;
    }

    try {
      await this.deliver();
      if (this.outdated(segment)) return;
      if (!segment.messageId) await this.sendNew(segment, text);
      else await this.edit(segment, segment.messageId, text);
    } catch {}
  }
}
