import { afterEach, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { c as createTar } from 'tar';
import { downloadTemplate, prepareTemplate, templateArchive } from '../kit/remote.js';
import { createFromTemplate } from '../kit/starter.js';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'cca-remote-'));
  roots.push(root);
  return root;
}

/** A GitHub archive: everything under one top directory, the way codeload serves it. */
async function archive(
  build: (root: string) => void,
  rename: (path: string) => string = (path) => path
): Promise<Buffer> {
  const staging = tempRoot();
  const top = 'acme-templates-1a2b3c4';
  mkdirSync(join(staging, top), { recursive: true });
  build(join(staging, top));
  const file = join(staging, 'archive.tgz');
  await createTar(
    {
      gzip: true,
      file,
      cwd: staging,
      portable: true,
      onWriteEntry: (entry) => (entry.path = rename(entry.path)),
    },
    [top]
  );
  return readFileSync(file);
}

function serve(body: Buffer, requests: string[] = []): typeof fetch {
  return async (input) => {
    requests.push(String(input));
    return new Response(new Uint8Array(body), {
      headers: { 'content-length': String(body.length) },
    });
  };
}

function write(root: string, path: string, content: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

describe('github: templates', () => {
  it('extracts a directory of the repository, leaving links out', async () => {
    const body = await archive((root) => {
      write(root, 'README.md', '# all templates');
      write(
        root,
        'bots/support/package.json',
        JSON.stringify({ name: 'support', dependencies: { '@cogitator-ai/core': 'workspace:*' } })
      );
      write(root, 'bots/support/src/index.ts', 'export {};\n');
      write(root, 'bots/other/package.json', '{}');
      symlinkSync('/etc/passwd', join(root, 'bots/support/passwd'));
    });
    const requests: string[] = [];
    const directory = join(tempRoot(), 'bot');

    const result = await downloadTemplate(
      { owner: 'acme', repo: 'templates', path: 'bots/support', ref: 'v2' },
      directory,
      { fetch: serve(body, requests) }
    );

    expect(requests).toEqual(['https://codeload.github.com/acme/templates/tar.gz/v2']);
    expect(result.files).toEqual(['package.json', 'src/index.ts']);
    expect(result.skipped).toEqual(['passwd']);
    expect(existsSync(join(directory, 'passwd'))).toBe(false);
    expect(existsSync(join(directory, 'README.md'))).toBe(false);
    expect(readFileSync(join(directory, 'src/index.ts'), 'utf-8')).toBe('export {};\n');

    const prepared = prepareTemplate(directory, { name: 'bot' });
    const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf-8'));
    expect(manifest.name).toBe('bot');
    expect(manifest.dependencies['@cogitator-ai/core']).toMatch(/^\^\d/);
    expect(prepared.rewritten).toEqual(['@cogitator-ai/core']);
  });

  it('writes nothing outside the directory, whatever the archive names its files', async () => {
    const root = tempRoot();
    const body = await archive(
      (staging) => {
        write(staging, 'package.json', '{}');
        write(staging, 'climbs', 'x');
        write(staging, 'absolute', 'x');
      },
      (path) =>
        path
          .replace(/climbs$/, '../../escaped.txt')
          .replace(/absolute$/, `/${join(root, 'escaped.txt')}`)
    );

    await downloadTemplate({ owner: 'acme', repo: 'templates' }, join(root, 'nested', 'bot'), {
      fetch: serve(body),
    });

    expect(readdirSync(root)).toEqual(['nested']);
    expect(readdirSync(join(root, 'nested'))).toEqual(['bot']);
    expect(existsSync(join(root, 'nested', 'bot', 'package.json'))).toBe(true);
  });

  it('refuses an archive over 100 MB before it reads it', async () => {
    let read = false;
    const huge = new ReadableStream<Uint8Array>(
      {
        pull: (controller) => {
          read = true;
          controller.close();
        },
      },
      { highWaterMark: 0 }
    );
    await expect(
      downloadTemplate({ owner: 'acme', repo: 'templates' }, join(tempRoot(), 'bot'), {
        fetch: async () =>
          new Response(huge, { headers: { 'content-length': String(100 * 1024 * 1024 + 1) } }),
      })
    ).rejects.toMatchObject({ code: 'TEMPLATE_TOO_LARGE' });
    expect(read).toBe(false);
  });

  it('fails on an archive that is cut short instead of keeping part of a template', async () => {
    const body = await archive((root) => {
      write(root, 'package.json', '{}');
      write(root, 'data.txt', randomBytes(64 * 1024).toString('hex'));
    });

    await expect(
      downloadTemplate({ owner: 'acme', repo: 'templates' }, join(tempRoot(), 'bot'), {
        fetch: serve(body.subarray(0, body.length / 2)),
      })
    ).rejects.toThrow();
  });

  it('sends a token to the GitHub API only, for private repositories', () => {
    expect(templateArchive({ owner: 'acme', repo: 'private', ref: 'a/b' }, 'ghp_x')).toEqual({
      url: 'https://api.github.com/repos/acme/private/tarball/a%2Fb',
      headers: { authorization: 'Bearer ghp_x', accept: 'application/vnd.github+json' },
    });
    expect(templateArchive({ owner: 'acme', repo: 'public' })).toEqual({
      url: 'https://codeload.github.com/acme/public/tar.gz/HEAD',
      headers: {},
    });
  });

  it('becomes a project with the package manager of its lockfile and the steps to run it', async () => {
    const body = await archive((root) => {
      write(
        root,
        'package.json',
        JSON.stringify({
          scripts: { start: 'node index.js' },
          dependencies: { '@cogitator-ai/core': 'workspace:*' },
        })
      );
      write(root, 'yarn.lock', '');
      write(root, '.env.example', 'KEY=\n');
    });
    const result = await createFromTemplate(
      { owner: 'acme', repo: 'templates' },
      {
        directory: join(tempRoot(), 'bot'),
        name: 'bot',
        packageManager: 'pnpm',
        install: false,
        git: false,
        fetch: serve(body),
      }
    );
    expect(result.packageManager).toBe('yarn');
    expect(result.nextSteps.map((step) => step.command).slice(1)).toEqual([
      'yarn install',
      'cp .env.example .env',
      'yarn start',
    ]);
    expect(result.notes.join('\n')).toMatch(/yarn lockfile[\s\S]*Pinned @cogitator-ai\/core/);
  });

  it('refuses packages of the template monorepo and leaves nothing behind', async () => {
    const body = await archive((root) => {
      write(
        root,
        'package.json',
        JSON.stringify({
          name: 'x',
          dependencies: { '@acme/ui': 'workspace:*', lodash: 'catalog:' },
        })
      );
    });
    const directory = join(tempRoot(), 'bot');
    const create = () =>
      createFromTemplate(
        { owner: 'acme', repo: 'templates' },
        {
          directory,
          name: 'bot',
          packageManager: 'pnpm',
          install: false,
          git: false,
          fetch: serve(body),
        }
      );

    await expect(create()).rejects.toThrow('@acme/ui@workspace:*, lodash@catalog:');
    expect(existsSync(directory)).toBe(false);

    mkdirSync(directory);
    await expect(create()).rejects.toThrow('@acme/ui@workspace:*');
    expect(readdirSync(directory)).toEqual([]);

    writeFileSync(join(directory, 'notes.txt'), 'mine');
    await expect(create()).rejects.toThrow('is not empty');
    expect(readdirSync(directory)).toEqual(['notes.txt']);
  });

  it('names a missing repository, path or ref', async () => {
    const notFound: typeof fetch = async () => new Response('', { status: 404 });
    await expect(
      downloadTemplate({ owner: 'acme', repo: 'nope' }, join(tempRoot(), 'x'), { fetch: notFound })
    ).rejects.toThrow(
      'github:acme/nope was not found: check the repository and the ref, and set GITHUB_TOKEN'
    );
    const body = await archive((root) => write(root, 'package.json', '{}'));
    await expect(
      downloadTemplate(
        { owner: 'acme', repo: 'templates', path: 'missing' },
        join(tempRoot(), 'y'),
        { fetch: serve(body) }
      )
    ).rejects.toThrow('has no files under missing');
    const bare = await archive((root) => write(root, 'README.md', '# docs'));
    const directory = join(tempRoot(), 'z');
    await downloadTemplate({ owner: 'acme', repo: 'templates' }, directory, { fetch: serve(bare) });
    expect(() => prepareTemplate(directory, { name: 'z' })).toThrow(
      'no package.json at its root (it has README.md)'
    );
  });
});
