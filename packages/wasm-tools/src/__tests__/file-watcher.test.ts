import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { FileWatcher } from '../manager/file-watcher.js';

const chokidar = vi.hoisted(() => ({ watch: vi.fn() }));
vi.mock('chokidar', () => ({ default: chokidar }));

class FakeFsWatcher extends EventEmitter {
  close = vi.fn(async () => undefined);
}

describe('FileWatcher', () => {
  let source: FakeFsWatcher;
  let watcher: FileWatcher;
  const callbacks = { onAdd: vi.fn(), onChange: vi.fn(), onUnlink: vi.fn(), onError: vi.fn() };

  beforeEach(() => {
    vi.useFakeTimers();
    source = new FakeFsWatcher();
    chokidar.watch.mockReturnValue(source);
    watcher = new FileWatcher(100);
    watcher.watch('plugins', callbacks);
  });

  afterEach(async () => {
    await watcher.close();
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('refuses a second watch until it is closed', async () => {
    expect(() => watcher.watch('other', callbacks)).toThrow('Watcher already started');
    await watcher.close();
    expect(source.close).toHaveBeenCalledTimes(1);
    expect(() => watcher.watch('other', callbacks)).not.toThrow();
  });

  it('reports a burst of events of one file once, after it went quiet', () => {
    source.emit('add', 'a.wasm');
    vi.advanceTimersByTime(60);
    source.emit('change', 'a.wasm');
    source.emit('add', 'b.wasm');
    vi.advanceTimersByTime(60);
    expect(callbacks.onChange).not.toHaveBeenCalled();

    vi.advanceTimersByTime(40);
    expect(callbacks.onChange.mock.calls).toEqual([['a.wasm']]);
    expect(callbacks.onAdd.mock.calls).toEqual([['b.wasm']]);
  });

  it('reports a deletion at once and drops the event that was waiting for the file', () => {
    source.emit('add', 'a.wasm');
    source.emit('unlink', 'a.wasm');
    expect(callbacks.onUnlink.mock.calls).toEqual([['a.wasm']]);

    vi.advanceTimersByTime(1_000);
    expect(callbacks.onAdd).not.toHaveBeenCalled();
  });

  it('reports nothing after close', async () => {
    source.emit('add', 'a.wasm');
    await watcher.close();
    vi.advanceTimersByTime(1_000);
    expect(callbacks.onAdd).not.toHaveBeenCalled();
  });

  it('hands over errors of the watch as Error objects', () => {
    const error = new Error('EMFILE');
    source.emit('error', error);
    source.emit('error', 'gone');
    expect(callbacks.onError.mock.calls).toEqual([[error], [new Error('gone')]]);
  });
});
