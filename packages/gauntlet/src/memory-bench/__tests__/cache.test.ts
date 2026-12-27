import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cachedDownload } from '../cache.js';

let dir: string;
let server: Server | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'memory-bench-cache-'));
  vi.stubEnv('MEMORY_BENCH_CACHE', dir);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  server?.closeAllConnections();
  await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)));
  server = undefined;
  rmSync(dir, { recursive: true, force: true });
});

async function serve(listener: RequestListener): Promise<string> {
  const started = createServer(listener);
  server = started;
  await new Promise<void>((resolve) => started.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(started.address() as AddressInfo).port}/data.json`;
}

const kept = () => readdirSync(join(dir, 'datasets'));

describe('cachedDownload', () => {
  it('downloads a file once', async () => {
    let requests = 0;
    const url = await serve((_request, response) => {
      requests++;
      response.end('[1,2]');
    });
    const path = await cachedDownload(url, 'one.json');
    expect(readFileSync(path, 'utf8')).toBe('[1,2]');
    expect(await cachedDownload(url, 'one.json')).toBe(path);
    expect(requests).toBe(1);
    expect(kept()).toEqual(['one.json']);
  });

  it('keeps nothing of a download the server cut, so the next run asks again', async () => {
    let cut = true;
    const url = await serve((_request, response) => {
      response.writeHead(200, { 'content-length': '5' });
      if (cut) response.write('[1', () => response.destroy());
      else response.end('[1,2]');
    });
    await expect(cachedDownload(url, 'one.json')).rejects.toThrow();
    expect(kept()).toEqual([]);
    cut = false;
    expect(readFileSync(await cachedDownload(url, 'one.json'), 'utf8')).toBe('[1,2]');
  });

  it('never takes an error page for the dataset', async () => {
    const url = await serve((_request, response) => {
      response.writeHead(503).end('try later');
    });
    await expect(cachedDownload(url, 'one.json')).rejects.toThrow('HTTP 503');
    expect(kept()).toEqual([]);
  });
});
