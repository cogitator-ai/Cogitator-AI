import { EventEmitter } from 'node:events';

/** Stands in for the `ws` client: records what an adapter sends, and lets a test play the server */
export class FakeWebSocket extends EventEmitter {
  static readonly OPEN = 1;
  static last: FakeWebSocket;

  readyState = 0;
  closed = false;
  terminated = false;
  private messages: string[] = [];

  constructor(
    readonly url: string,
    readonly options: { headers?: Record<string, string> }
  ) {
    super();
    FakeWebSocket.last = this;
  }

  send(data: string): void {
    this.messages.push(data);
  }

  close(): void {
    this.closed = true;
  }

  terminate(): void {
    this.terminated = true;
  }

  /** The messages sent since the last call */
  sent(): Array<Record<string, unknown>> {
    return this.messages.splice(0).map((data) => JSON.parse(data) as Record<string, unknown>);
  }

  accept(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.emit('open');
  }

  receive(message: unknown): void {
    this.emit('message', Buffer.from(JSON.stringify(message)));
  }

  drop(code: number, reason = ''): void {
    this.readyState = 3;
    this.emit('close', code, Buffer.from(reason));
  }
}

export const fakeWsModule = { WebSocket: FakeWebSocket };
