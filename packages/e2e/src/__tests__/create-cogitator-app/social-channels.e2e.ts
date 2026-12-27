import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatProject, scaffold, type ChannelKind } from 'create-cogitator-app';
import {
  cogitatorDependencies,
  exec,
  hasBinary,
  installArgs,
  mustExec,
  packWorkspace,
  runArgs,
  useTarballs,
} from '../../helpers/scaffold-harness';

/**
 * A messaging bot on Bluesky, Threads, GitHub, email, Microsoft Teams and WebChat
 * (the GitHub and Teams webhooks served on the WebChat port), generated, installed from the workspace
 * tarballs the way npm would ship them, and checked: it typechecks, lints,
 * passes its own tests and builds.
 */
const root = mkdtempSync(join(tmpdir(), 'cca-social-'));
const dir = join(root, 'social-bot');
let available = false;
let scripts: Record<string, string> = {};

/**
 * Smaller bots that serve webhooks without WebChat: GitHub's on the Teams port, and Teams
 * alone on its own port. Each is generated and typechecked against the packages installed for
 * the large bot, which has every package they need.
 */
const webhookBots = [
  { name: 'github-teams-bot', channels: ['github', 'teams'] as const },
  { name: 'teams-bot', channels: ['teams'] as const },
];

async function generate(name: string, channels: readonly ChannelKind[]): Promise<string> {
  const directory = join(root, name);
  await scaffold(
    {
      name,
      preset: 'channels',
      app: 'channels',
      channels: [...channels],
      memory: 'sqlite',
      features: [],
      provider: 'ollama',
      model: 'qwen3.5:4b',
      packageManager: 'pnpm',
    },
    { directory, install: false, git: false }
  );
  return directory;
}

function packagesOf(directory: string): string[] {
  const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf-8')) as {
    dependencies: Record<string, string>;
    devDependencies: Record<string, string>;
  };
  return Object.keys({ ...manifest.dependencies, ...manifest.devDependencies });
}

beforeAll(async () => {
  available = await hasBinary('pnpm');
  if (!available) return;
  await generate('social-bot', ['bluesky', 'threads', 'github', 'email', 'teams', 'webchat']);
  useTarballs(dir, 'pnpm', await packWorkspace(cogitatorDependencies(dir)));
  await mustExec('pnpm', installArgs('pnpm'), {
    cwd: dir,
    timeoutMs: 900_000,
    env: { CI: '1' },
  });
  const formatted = await formatProject(dir);
  if (formatted.status === 'failed') throw formatted.error;
  scripts = (
    JSON.parse(readFileSync(join(dir, 'package.json'), 'utf-8')) as {
      scripts: Record<string, string>;
    }
  ).scripts;
}, 2_000_000);

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('a generated bot on Bluesky, Threads, GitHub, email, Teams and WebChat', () => {
  for (const script of ['typecheck', 'lint', 'test', 'build']) {
    it(`runs ${script}`, async (context) => {
      if (!available) return context.skip('pnpm is not installed');
      if (!scripts[script]) return context.skip(`the project has no ${script} script`);
      const [command, args] = runArgs('pnpm', script);
      const result = await exec(command, args, { cwd: dir, env: { CI: '1' }, timeoutMs: 600_000 });
      expect(result.code, result.output.split('\n').slice(-40).join('\n')).toBe(0);
    }, 620_000);
  }
});

describe('generated bots that serve webhooks without WebChat', () => {
  for (const bot of webhookBots) {
    it(`typechecks ${bot.channels.join(' and ')}`, async (context) => {
      if (!available) return context.skip('pnpm is not installed');
      const directory = await generate(bot.name, bot.channels);
      expect(packagesOf(dir)).toEqual(expect.arrayContaining(packagesOf(directory)));
      symlinkSync(join(dir, 'node_modules'), join(directory, 'node_modules'), 'junction');
      const tsc = join(directory, 'node_modules', 'typescript', 'bin', 'tsc');
      const result = await exec(process.execPath, [tsc, '--noEmit'], {
        cwd: directory,
        timeoutMs: 600_000,
      });
      expect(result.code, result.output.split('\n').slice(-40).join('\n')).toBe(0);
    }, 620_000);
  }
});
