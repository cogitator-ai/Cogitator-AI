import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LocalWorkspace } from '../workspace/local-workspace';
import { openWorktree, type SubagentWorktree } from '../subagents/worktree';
import { git, gitRepo } from './helpers/subagents';

describe('the worktree of an isolated subagent', () => {
  let base: string;
  let repo: string;
  let workspace: LocalWorkspace;

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'subagent-worktree-')));
    repo = join(base, 'repo');
    gitRepo(repo, {
      'README.md': 'hello\n',
      '.gitignore': 'dist/\n',
      'apps/web/page.txt': 'page\n',
    });
    workspace = new LocalWorkspace({ root: repo });
  });

  afterEach(async () => {
    await workspace.dispose();
    rmSync(base, { recursive: true, force: true });
  });

  const open = async (
    name = 'editor',
    key = 'run-1',
    from: LocalWorkspace = workspace
  ): Promise<SubagentWorktree> => {
    const opened = await openWorktree(from, name, key);
    if ('problem' in opened) throw new Error(opened.problem);
    return opened;
  };
  const branches = () => git(repo, 'branch', '--list', 'cogitator/*', '--format=%(refname:short)');

  it('is made from the current commit, apart from the repository and out of its status', async () => {
    writeFileSync(join(repo, 'README.md'), 'changed, not committed\n');
    const opened = await open('docs:Code Writer!');
    expect(opened.path).toMatch(/\/repo\/\.cogitator\/worktrees\/docs-Code-Writer-[0-9a-f]{10}$/);
    expect(branches()).toBe(opened.branch);
    expect(opened.workspace.root).toBe(opened.path);
    expect(readFileSync(join(opened.path, 'README.md'), 'utf8')).toBe('hello\n');
    expect(git(repo, 'status', '--porcelain')).toBe('M README.md');
    await opened.close();
  });

  it('opens at the place of the workspace in its repository', async () => {
    const web = new LocalWorkspace({ root: join(repo, 'apps/web') });
    const opened = await open('editor', 'run-1', web);
    expect(opened.workspace.root).toBe(join(opened.path, 'apps/web'));
    expect(await opened.workspace.read('page.txt')).toBe('page\n');
    await opened.close();
  });

  it.each<[string, (path: string) => void]>([
    [
      'an ignored file',
      (path) => {
        mkdirSync(join(path, 'dist'));
        writeFileSync(join(path, 'dist/out.js'), 'built');
      },
    ],
    [
      'a commit',
      (path) => {
        writeFileSync(join(path, 'NEW.md'), 'new');
        git(path, 'add', 'NEW.md');
        git(path, 'commit', '-q', '-m', 'work');
      },
    ],
    [
      'a new file the settings of the repository hide',
      (path) => {
        git(path, 'config', 'status.showUntrackedFiles', 'no');
        writeFileSync(join(path, 'NEW.md'), 'new');
      },
    ],
    [
      'a commit on its branch, with the first commit checked out again',
      (path) => {
        const start = git(path, 'rev-parse', 'HEAD');
        writeFileSync(join(path, 'NEW.md'), 'new');
        git(path, 'add', 'NEW.md');
        git(path, 'commit', '-q', '-m', 'work');
        git(path, 'checkout', '-q', '--detach', start);
      },
    ],
  ])('stays with its branch when the subagent left %s', async (_label, change) => {
    const opened = await open();
    change(opened.path);
    expect(await opened.close()).toEqual({ kept: true });
    expect(existsSync(opened.path)).toBe(true);
    expect(branches()).toBe(opened.branch);
  });

  it('is the same one for the same delegation, its earlier commits still counted as work', async () => {
    const first = await open();
    writeFileSync(join(first.path, 'NEW.md'), 'new');
    git(first.path, 'add', 'NEW.md');
    git(first.path, 'commit', '-q', '-m', 'work');
    await first.release();
    const other = await open('editor', 'run-2');
    expect(other.path).not.toBe(first.path);

    const again = await open();
    expect(again.path).toBe(first.path);
    expect(readFileSync(join(again.path, 'NEW.md'), 'utf8')).toBe('new');
    expect(await again.close()).toEqual({ kept: true });
    expect(await other.close()).toEqual({ kept: false });
  });

  it('is not made without a local workspace in a git repository', async () => {
    mkdirSync(join(base, 'plain'));
    const plain = new LocalWorkspace({ root: join(base, 'plain') });
    expect(await openWorktree(plain, 'editor', 'k')).toEqual({
      problem: expect.stringContaining('needs a git repository'),
    });
    expect(await openWorktree(undefined, 'editor', 'k')).toEqual({
      problem: expect.stringContaining('needs a local workspace'),
    });
    expect(existsSync(join(base, 'plain/.cogitator'))).toBe(false);
  });
});
