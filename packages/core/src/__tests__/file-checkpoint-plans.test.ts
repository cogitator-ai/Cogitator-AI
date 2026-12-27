import { describe, expect, it } from 'vitest';
import {
  FILE_CHECKPOINT_AT_KEY,
  FILE_CHECKPOINT_KEY,
  type MemoryEntry,
  type Workspace,
} from '@cogitator-ai/types';
import {
  checkpointAt,
  checkpointsOn,
  fileRestorePlan,
  forkPointMetadata,
  takeFileCheckpoint,
} from '../cogitator/file-checkpoints';

const reference = (snapshotId: string) => ({ snapshotId, workspaceId: 'w', root: '/r' });

function entry(id: string, role: 'user' | 'assistant', snapshotId?: string): MemoryEntry {
  return {
    id,
    threadId: 't',
    message: { role, content: id },
    tokenCount: 1,
    createdAt: new Date(0),
    ...(snapshotId && { metadata: { [FILE_CHECKPOINT_KEY]: reference(snapshotId) } }),
  };
}

describe('the checkpoint of a user message', () => {
  const place = { entryId: 'u1', threadId: 't', runId: 'r' };
  const workspaceOf = (snapshot?: Workspace['snapshot']) =>
    ({ id: 'w', root: '/r', ...(snapshot && { snapshot }) }) as Workspace;

  it('is a snapshot within the limits set, that says what it belongs to', async () => {
    const asked: unknown[] = [];
    const workspace = workspaceOf(async (options) => {
      asked.push(options);
      return { id: 's1' } as Awaited<ReturnType<NonNullable<Workspace['snapshot']>>>;
    });
    const settings = { exclude: ['dist'], maxFileBytes: 0 };

    expect(await takeFileCheckpoint(workspace, settings, place)).toEqual(reference('s1'));
    expect(asked).toEqual([{ label: 'u1', ...settings, metadata: place }]);
  });
});

describe('the copy of the point a thread is forked at', () => {
  const branch = [entry('u1', 'user', 's1'), entry('a1', 'assistant')];
  const next = entry('u2', 'user', 's2');

  it('names the checkpoint of the message after it, which the fork does not copy', () => {
    expect(forkPointMetadata(branch, checkpointAt([...branch, next], 1))).toEqual({
      pointMetadata: { [FILE_CHECKPOINT_AT_KEY]: { ...reference('s2'), entryId: 'u2' } },
    });
  });

  it('names none that holds other files, or that the fork copies with its message', () => {
    expect(forkPointMetadata(branch, checkpointAt(branch, 1))).toEqual({});
    expect(forkPointMetadata(branch, checkpointAt(branch, 0))).toEqual({});
    expect(forkPointMetadata(branch, undefined)).toEqual({});
  });
});

describe('the snapshots of a branch', () => {
  it('are named once each, in order, with one more at the end', () => {
    const branch = [
      entry('u1', 'user', 's1'),
      entry('u2', 'user', 's2'),
      entry('u3', 'user', 's1'),
    ];
    const ids = (also?: string) =>
      checkpointsOn(branch, also ? reference(also) : undefined).map((each) => each.snapshotId);
    expect(ids()).toEqual(['s1', 's2']);
    expect(ids('s2')).toEqual(['s1', 's2']);
    expect(ids('s3')).toEqual(['s1', 's2', 's3']);
  });
});

describe('the restore of files at a point', () => {
  const branch = [entry('u1', 'user', 's1'), entry('a1', 'assistant')];

  it('is refused for a workspace that cannot restore', () => {
    const workspace = { id: 'remote', root: '/r' } as Workspace;
    expect(() => fileRestorePlan(branch, 1, { workspace })).toThrow(
      'Workspace remote cannot restore snapshots'
    );
  });

  it('is not planned from agents known only by their ids', () => {
    expect(() => fileRestorePlan(branch, 1, { agents: ['coder'] })).toThrow(
      'Restoring files needs the workspace'
    );
  });
});
