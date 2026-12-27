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
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { agentMemoryDir, agentMemorySection, agentMemoryTool } from '../subagents/memory';

let base: string;
let dir: string;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'subagent-memory-')));
  dir = join(base, 'memory', 'scribe');
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true });
});

describe('agentMemoryDir', () => {
  it('keeps the notes of each scope in a folder of their own, where Claude Code has them', () => {
    vi.stubEnv('CLAUDE_CONFIG_DIR', '/config/claude');
    expect(agentMemoryDir('project', 'scribe', '/repo')).toBe('/repo/.claude/agent-memory/scribe');
    expect(agentMemoryDir('local', 'scribe', '/repo')).toBe(
      '/repo/.claude/agent-memory-local/scribe'
    );
    expect(agentMemoryDir('user', 'scribe', '/repo')).toBe('/config/claude/agent-memory/scribe');
    expect(agentMemoryDir('project', 'docs:scribe', '/repo')).toBe(
      '/repo/.claude/agent-memory/docs.scribe'
    );
  });

  it.each(['..', '../other', '.hidden', 'a:..'])('refuses the name %j', (name) => {
    expect(() => agentMemoryDir('project', name, '/repo')).toThrow('its own folder');
  });
});

describe('agentMemorySection', () => {
  const index = (content: string) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'MEMORY.md'), content);
  };

  it('says where the notes go when there are none yet', async () => {
    const section = await agentMemorySection(dir);
    expect(section).toContain(dir);
    expect(section).toContain('MEMORY.md is empty so far.');
  });

  it('holds the first 200 lines of MEMORY.md', async () => {
    index(Array.from({ length: 300 }, (_, i) => `- note ${i + 1}`).join('\n'));
    const section = await agentMemorySection(dir);
    expect(section).toContain('Current MEMORY.md:\n- note 1\n');
    expect(section).toContain('- note 200\n');
    expect(section).not.toContain('- note 201');
  });

  it('holds nothing of a file a link leads to', async () => {
    writeFileSync(join(base, 'secret'), 'TOKEN=abc');
    mkdirSync(dir, { recursive: true });
    symlinkSync(join(base, 'secret'), join(dir, 'MEMORY.md'));
    expect(await agentMemorySection(dir)).toContain('MEMORY.md is empty so far.');
  });

  it('holds at most 25 KB of MEMORY.md', async () => {
    index(`${'a'.repeat(25 * 1024 - 1)}bc`);
    const section = await agentMemorySection(dir);
    expect(section).toContain('ab\n');
    expect(section).not.toContain('bc');
  });
});

describe('agentMemoryTool', () => {
  const context = { agentId: 'a', runId: 'r', signal: new AbortController().signal };
  const memory = (args: {
    action: 'list' | 'read' | 'write' | 'append';
    path?: string;
    content?: string;
  }) => agentMemoryTool(dir).execute(args, context);

  it('writes, appends whole lines, reads and lists the notes of its folder', async () => {
    expect(await memory({ action: 'list' })).toBe('The memory folder is empty');
    await memory({ action: 'append', content: '- first' });
    await memory({ action: 'append', content: '- second\n' });
    await memory({ action: 'write', path: 'topics/build.md', content: 'pnpm' });
    await memory({ action: 'write', path: 'topics/build.md', content: 'pnpm build' });
    expect(await memory({ action: 'read' })).toBe('- first\n- second\n');
    expect(await memory({ action: 'read', path: 'topics/build.md' })).toBe('pnpm build');
    expect(await memory({ action: 'list' })).toBe('MEMORY.md\ntopics/build.md');
  });

  it('makes nothing when it reads a note that is not there', async () => {
    expect(await memory({ action: 'read', path: 'fresh/x.md' })).toContain('does not exist yet');
    expect(existsSync(dir)).toBe(false);
  });

  it.each(['../escape.md', '/etc/hosts', '.', 'a/../../escape.md'])(
    'refuses the path %j outside its folder',
    async (path) => {
      await expect(memory({ action: 'write', path, content: 'x' })).rejects.toThrow(
        'outside the memory folder'
      );
      await expect(memory({ action: 'read', path })).rejects.toThrow('outside the memory folder');
    }
  );

  it('never follows a symbolic link out of its folder', async () => {
    const outside = join(base, 'outside');
    mkdirSync(dir, { recursive: true });
    mkdirSync(outside);
    writeFileSync(join(outside, 'x.md'), 'private');
    symlinkSync(outside, join(dir, 'notes'));
    symlinkSync(join(outside, 'x.md'), join(dir, 'link.md'));

    for (const path of ['notes/deep/x.md', 'notes/x.md', 'link.md']) {
      await expect(memory({ action: 'write', path, content: 'leak' })).rejects.toThrow(
        'outside the memory folder'
      );
      await expect(memory({ action: 'read', path })).rejects.toThrow('outside the memory folder');
    }
    expect(readdirSync(outside)).toEqual(['x.md']);
    expect(readFileSync(join(outside, 'x.md'), 'utf8')).toBe('private');
    expect(await memory({ action: 'list' })).toBe('The memory folder is empty');
  });

  it('refuses a memory folder that is a link itself', async () => {
    const outside = join(base, 'outside');
    mkdirSync(join(base, 'memory'));
    mkdirSync(outside);
    writeFileSync(join(outside, 'MEMORY.md'), 'private');
    symlinkSync(outside, dir);
    for (const action of ['list', 'read', 'append'] as const) {
      await expect(memory({ action, content: 'x' })).rejects.toThrow('outside the memory folder');
    }
  });

  it('refuses a folder above it that leads out of the project, not one that stays inside', async () => {
    const project = join(base, 'project');
    const outside = join(base, 'outside');
    mkdirSync(join(project, '.claude'), { recursive: true });
    mkdirSync(join(project, 'notes'));
    mkdirSync(join(outside, 'scribe'), { recursive: true });
    writeFileSync(join(outside, 'scribe', 'MEMORY.md'), 'private');
    symlinkSync(outside, join(project, '.claude', 'agent-memory'));
    symlinkSync(join(project, 'notes'), join(project, '.claude', 'agent-memory-local'));
    const led = agentMemoryDir('project', 'scribe', project);
    const notes = agentMemoryTool(led, project);
    for (const action of ['list', 'read', 'write', 'append'] as const) {
      await expect(notes.execute({ action, content: 'x' }, context)).rejects.toThrow(
        'outside the memory folder'
      );
    }
    expect(await agentMemorySection(led, project)).toContain('MEMORY.md is empty so far.');
    expect(readFileSync(join(outside, 'scribe', 'MEMORY.md'), 'utf8')).toBe('private');
    const local = agentMemoryTool(agentMemoryDir('local', 'scribe', project), project);
    await local.execute({ action: 'write', content: 'kept' }, context);
    expect(readFileSync(join(project, 'notes', 'scribe', 'MEMORY.md'), 'utf8')).toBe('kept');
  });

  it('refuses to write or read a note past 256 KB', async () => {
    const most = 'x'.repeat(256 * 1024);
    await memory({ action: 'write', path: 'big.md', content: most });
    expect(await memory({ action: 'read', path: 'big.md' })).toBe(most);
    await expect(memory({ action: 'write', path: 'big.md', content: `${most}x` })).rejects.toThrow(
      'at most'
    );
    await memory({ action: 'append', path: 'big.md', content: 'y' });
    expect(await memory({ action: 'read', path: 'big.md' })).toContain('is larger than');
  });
});
