import { FileRunStore } from '../../manager/run-store';

/** Rewrites the file of each run as fast as it can, with a large state, until it is killed. */
const [directory, ...ids] = process.argv.slice(2);
const store = new FileRunStore({ directory, cacheTTL: 0 });

const write = (id: string, round: number) =>
  store.save({
    id,
    workflowName: 'publish',
    status: round % 2 ? 'running' : 'waiting',
    state: { notes: 'x'.repeat(2_000), round },
    currentNodes: [],
    completedNodes: [],
    failedNodes: [],
    startedAt: Date.now(),
    priority: 0,
    tags: [],
  });

async function rewrite(id: string): Promise<never> {
  for (let round = 1; ; round++) await write(id, round);
}

await Promise.all(ids.map((id) => write(id, 0)));
process.stdout.write('READY\n');
await Promise.all(ids.map(rewrite));
