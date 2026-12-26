import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const { home } = vi.hoisted(() => ({ home: { path: '' } }));

vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:os')>()),
  homedir: () => home.path,
}));

import { skillCommand } from '../commands/skill.js';

const NODE_MODULES = join(dirname(fileURLToPath(import.meta.url)), '../../node_modules');

let base: string;
let project: string;
let printed: string[];

const local = (...path: string[]) => join(project, 'skills', ...path);
const global = (...path: string[]) => join(home.path, '.cogitator', 'skills', ...path);

async function skill(...args: string[]): Promise<void> {
  printed.length = 0;
  for (const command of skillCommand.commands) command.setOptionValue('global', false);
  await skillCommand.parseAsync(args, { from: 'user' });
}

function source(name: string): string {
  const dir = join(base, 'downloads', name);
  mkdirSync(join(dir, 'node_modules', 'dep'), { recursive: true });
  writeFileSync(join(dir, 'skill.mjs'), 'export default {};\n');
  writeFileSync(join(dir, 'node_modules', 'dep', 'index.js'), '');
  return dir;
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'cli-skill-command-')));
  project = join(base, 'project');
  home.path = join(base, 'home');
  mkdirSync(project);
  mkdirSync(home.path);
  printed = [];
  vi.spyOn(process, 'cwd').mockReturnValue(project);
  vi.spyOn(console, 'log').mockImplementation(
    (...args: unknown[]) => void printed.push(args.map(String).join(' '))
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.exitCode = undefined;
  rmSync(base, { recursive: true, force: true });
});

describe('cogitator skill', () => {
  it.each([
    ['basic', 'A custom skill', undefined],
    ['device', 'Device control skill', undefined],
    ['api', 'API integration skill', 1],
  ])(
    'creates a skill from the %s template that passes its own validation',
    async (template, description, codeWithoutKey) => {
      symlinkSync(NODE_MODULES, join(project, 'node_modules'), 'junction');
      writeFileSync(join(project, 'package.json'), '{"type":"module"}');

      await skill('create', 'weather-api2', '--template', template);
      expect(readFileSync(local('weather-api2', 'skill.ts'), 'utf-8')).toContain(description);
      await skill('validate', 'skills/weather-api2');
      expect(process.exitCode).toBe(codeWithoutKey);

      process.exitCode = undefined;
      vi.stubEnv('WEATHER_API2_API_KEY', 'key');
      await skill('validate', 'skills/weather-api2');
      expect(printed.join('\n')).toContain('Skill is valid');
      expect(process.exitCode).toBeUndefined();
      await expect(skill('create', 'weather-api2')).rejects.toThrow('already exists');
    }
  );

  it('installs a copy without node_modules, here or for the user, and never over another', async () => {
    const from = source('weather');
    await skill('add', from);
    expect(readdirSync(local('weather'))).toEqual(['skill.mjs']);

    writeFileSync(local('weather', 'skill.mjs'), 'edited');
    await expect(skill('add', from)).rejects.toThrow('already exists');
    expect(readFileSync(local('weather', 'skill.mjs'), 'utf-8')).toBe('edited');

    await skill('add', from, '--global');
    expect(existsSync(global('weather', 'skill.mjs'))).toBe(true);

    await skill('list');
    expect(printed.join('\n')).toMatch(/weather.*local[\s\S]*weather.*global[\s\S]*2 skills found/);
  });

  it('refuses to install what is not a skill', async () => {
    mkdirSync(join(base, 'downloads', 'empty'), { recursive: true });
    await expect(skill('add', join(base, 'downloads', 'empty'))).rejects.toThrow('No skill.ts');
    await expect(skill('add', join(base, 'nowhere'))).rejects.toThrow('not a directory');
    await expect(skill('add', source('.hidden'))).rejects.toThrow('Invalid skill directory name');
    expect(existsSync(local())).toBe(false);
  });

  it('removes the one skill it was asked to, the local one first', async () => {
    const from = source('weather');
    await skill('add', from);
    await skill('add', from, '--global');
    await skill('add', source('lights'));

    await skill('remove', 'weather');
    expect(readdirSync(local())).toEqual(['lights']);
    expect(existsSync(global('weather'))).toBe(true);

    await expect(skill('remove', 'lights', '--global')).rejects.toThrow('not found');
    expect(readdirSync(local())).toEqual(['lights']);

    await skill('remove', 'weather', '--global');
    expect(existsSync(global('weather'))).toBe(false);
  });

  it('leaves a folder that is not a skill alone', async () => {
    mkdirSync(local('notes'), { recursive: true });
    writeFileSync(local('notes', 'todo.md'), 'mine');
    await expect(skill('remove', 'notes')).rejects.toThrow('not found');
    expect(readFileSync(local('notes', 'todo.md'), 'utf-8')).toBe('mine');
  });

  it('fails the validation of a broken skill and says why', async () => {
    mkdirSync(join(project, 'broken'));
    writeFileSync(join(project, 'broken', 'skill.mjs'), "export default { name: 'broken' };\n");
    await skill('validate', 'broken');
    expect(process.exitCode).toBe(1);
    expect(printed.join('\n')).toContain('Missing or invalid "version" field');

    writeFileSync(join(project, 'broken', 'skill.js'), "throw new Error('no key');\n");
    await expect(skill('validate', 'broken')).rejects.toThrow('Failed to load skill: no key');
    await expect(skill('validate')).rejects.toThrow('No skill.ts');
  });
});
