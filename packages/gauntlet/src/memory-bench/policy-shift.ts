import {
  InMemoryAdapter,
  MemoryItems,
  MemoryRetriever,
  type MemoryFeedback,
} from '@cogitator-ai/memory';

const routes = ['standard', 'review'] as const;
type Route = (typeof routes)[number];

export interface PolicyTrial {
  initial: Route;
  feedback: boolean;
  before: Route[];
  after: Route[];
  beforeSuccesses: number;
  afterSuccesses: number;
  /** Requests rejected before the first accepted request under the new rule. */
  recovery: number | null;
}

const at = (day: number) => new Date(Date.UTC(2026, 0, 1 + day));
const alternate = (route: Route) => (route === 'standard' ? 'review' : 'standard');

/**
 * A deterministic agent always tries the top procedure. The service accepts one route at a
 * time. Only a completed request can inform the next ranking, even on the day the rule changes.
 */
async function runArm(initial: Route, feedback: boolean): Promise<PolicyTrial> {
  const adapter = new InMemoryAdapter();
  const connected = await adapter.connect();
  if (!connected.success) throw new Error(connected.error);
  try {
    const items = new MemoryItems({ adapter });
    const scope = { agentId: 'refunds', userId: 'customer' };
    const procedures = await items.write(
      routes.map((route, index) => ({
        scope,
        content: `Submit a refund request using the ${route} route.`,
        kind: 'instruction' as const,
        trust: 'system' as const,
        confidence: 1,
        evidence: [],
        sessionAt: at(index),
        saidAt: at(index),
        recordedAt: at(index),
      }))
    );
    const retriever = new MemoryRetriever();
    const outcomes: MemoryFeedback[] = [];
    const phase = async (required: Route, requests: number) => {
      const choices: Route[] = [];
      for (let i = 0; i < requests; i++) {
        const day = 2 + outcomes.length;
        const anchor = at(day);
        const { hits } = await retriever.retrieve({
          history: [],
          input: 'Which route should I use to submit a refund request?',
          items,
          scope,
          anchor,
          ...(feedback && { feedback: outcomes }),
        });
        const chosen = hits[0];
        if (chosen?.kind !== 'item' || hits.length !== routes.length) {
          throw new Error('Expected both refund routes in memory');
        }
        const itemId = chosen.hit.item.id;
        const route = routes[procedures.findIndex((item) => item.id === itemId)];
        if (!route) throw new Error('Unknown refund route');
        choices.push(route);
        outcomes.push({
          scope,
          itemId,
          at: anchor,
          runId: `request-${day}`,
          outcome: route === required ? 'helpful' : 'harmful',
        });
      }
      return choices;
    };
    const before = await phase(initial, 6);
    const next = alternate(initial);
    const after = await phase(next, 18);
    const first = after.indexOf(next);
    return {
      initial,
      feedback,
      before,
      after,
      beforeSuccesses: before.filter((choice) => choice === initial).length,
      afterSuccesses: after.filter((choice) => choice === next).length,
      recovery: first === -1 ? null : first,
    };
  } finally {
    await adapter.disconnect();
  }
}

/** Both policy directions, each with fresh stores for the control and the treatment. */
export async function policyShiftBenchmark(): Promise<PolicyTrial[]> {
  return Promise.all(routes.flatMap((initial) => [runArm(initial, false), runArm(initial, true)]));
}
