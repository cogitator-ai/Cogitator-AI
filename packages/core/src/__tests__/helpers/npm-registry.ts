import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** A registry that serves packages from memory, as npm's registry API does */
export function npmRegistry(): {
  server: Server;
  url: () => string;
  /**
   * Packs `dir` as a version of `name` and gives the link of its tarball. `described` replaces
   * hashes in the full metadata `npm view` reads, not in the short one `npm pack` checks against
   */
  publish: (
    dir: string,
    name: string,
    version: string,
    described?: Record<string, string | undefined>
  ) => string;
} {
  const packages = new Map<
    string,
    {
      versions: Record<string, { name: string; version: string; dist: Record<string, unknown> }>;
      described: Record<string, Record<string, string | undefined>>;
      tarballs: Map<string, Buffer>;
    }
  >();
  const server = createServer((request, response) => {
    const path = decodeURIComponent((request.url ?? '/').split('?')[0] ?? '/').slice(1);
    for (const [name, entry] of packages) {
      if (path === name) {
        const short = request.headers.accept?.includes('install-v1') ?? false;
        const versions = Object.entries(entry.versions).map(([version, meta]) => [
          version,
          short ? meta : { ...meta, dist: { ...meta.dist, ...entry.described[version] } },
        ]);
        response.setHeader('content-type', 'application/json');
        response.end(
          JSON.stringify({
            name,
            'dist-tags': { latest: versions.at(-1)?.[0] },
            versions: Object.fromEntries(versions),
          })
        );
        return;
      }
      const tarball = entry.tarballs.get(path);
      if (tarball) {
        response.setHeader('content-type', 'application/octet-stream');
        response.end(tarball);
        return;
      }
    }
    response.statusCode = 404;
    response.end('{}');
  });
  const url = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    server,
    url,
    publish(dir, name, version, described = {}) {
      const stage = mkdtempSync(join(tmpdir(), 'cog-pack-'));
      cpSync(dir, join(stage, 'package'), { recursive: true });
      writeFileSync(join(stage, 'package', 'package.json'), JSON.stringify({ name, version }));
      const file = join(stage, 'package.tgz');
      execFileSync('tar', ['-czf', file, '-C', stage, 'package']);
      const bytes = readFileSync(file);
      rmSync(stage, { recursive: true, force: true });
      const entry = packages.get(name) ?? {
        versions: {},
        described: {},
        tarballs: new Map<string, Buffer>(),
      };
      const tarballPath = `${name}/-/${name.split('/').pop()}-${version}.tgz`;
      entry.tarballs.set(tarballPath, bytes);
      entry.versions[version] = {
        name,
        version,
        dist: {
          tarball: `${url()}/${tarballPath}`,
          integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
          shasum: createHash('sha1').update(bytes).digest('hex'),
        },
      };
      entry.described[version] = described;
      packages.set(name, entry);
      return `${url()}/${tarballPath}`;
    },
  };
}
