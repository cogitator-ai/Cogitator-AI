import type { Section } from './types';

export const agents: Section = {
  id: 'agents',
  title: 'Agents & Tools',
  icon: '🤖',
  description:
    'Cache expensive tools, pause for approval, hand conversations between agents, keep long chats inside the context window, fall back to another model, give tools per-request deps, load skills from SKILL.md.',
  recipes: [
    {
      id: 'tool-caching',
      title: 'Cache Tool Results',
      difficulty: 'easy',
      time: '5 min',
      problem:
        'A tool calls a slow or paid API, and agents keep asking for the same thing. You want repeated calls served from a cache with a TTL.',
      points: [
        'Wrap a tool with `withCache()` (exact matching, TTL, size limit)',
        'Inspect hit rate, invalidate one entry, warm the cache up front',
      ],
      file: 'tool-caching.ts',
      code: `import { tool, withCache } from '@cogitator-ai/core';
import { z } from 'zod';

let apiCalls = 0;

const weatherLookup = tool({
  name: 'weather_lookup',
  description: 'Get current weather for a city',
  parameters: z.object({ city: z.string().describe('City name') }),
  execute: async ({ city }) => {
    apiCalls++;
    return { city, temperature: 12, condition: 'Overcast', fetchedAt: new Date().toISOString() };
  },
});

const cachedWeather = withCache(weatherLookup, {
  strategy: 'exact',
  ttl: '5m',
  storage: 'memory',
  maxSize: 50,
  onHit: (_key, params) => console.log('cache hit', params),
  onMiss: (_key, params) => console.log('cache miss', params),
});

const context = { agentId: 'demo', runId: 'cache-demo', signal: new AbortController().signal };

await cachedWeather.execute({ city: 'London' }, context);
await cachedWeather.execute({ city: 'London' }, context);
console.log('API calls:', apiCalls);

const stats = cachedWeather.cache.stats();
console.log(\`hits=\${stats.hits} misses=\${stats.misses} hitRate=\${(stats.hitRate * 100).toFixed(0)}%\`);

await cachedWeather.cache.invalidate({ city: 'London' });
await cachedWeather.execute({ city: 'London' }, context);
console.log('API calls after invalidate:', apiCalls);

await cachedWeather.cache.warmup([
  {
    params: { city: 'Paris' },
    result: { city: 'Paris', temperature: 14, condition: 'Light Rain', fetchedAt: new Date().toISOString() },
  },
]);
const paris = await cachedWeather.execute({ city: 'Paris' }, context);
console.log(\`Paris (from warmup): \${paris.temperature}°C, API calls still \${apiCalls}\`);

await cachedWeather.cache.clear();`,
      install: 'pnpm add @cogitator-ai/core zod',
      env: [],
      run: 'npx tsx tool-caching.ts',
      repoRun: 'npx tsx examples/core/03-tool-caching.ts',
      example: 'core/03-tool-caching.ts',
      docs: [
        {
          href: '/docs/tools/tool-caching',
          label: 'Tool Caching',
        },
      ],
    },
    {
      id: 'approvals',
      title: 'Human Approval for Tools',
      difficulty: 'medium',
      time: '10 min',
      problem:
        'Small refunds can go through automatically, but anything over $100 needs a person to approve it — without blocking a server thread while they decide.',
      points: [
        'Mark a tool with `requiresApproval` (a boolean or a function of the arguments)',
        "Get `status: 'paused'` and `pendingApprovals` from the run",
        'Continue later with `cog.resume()` — approve per call or decline all',
      ],
      file: 'approvals.ts',
      code: `import { Agent, Cogitator, tool } from '@cogitator-ai/core';
import { z } from 'zod';

const apiKey = process.env.GOOGLE_API_KEY;
if (!apiKey) throw new Error('Set GOOGLE_API_KEY');

const orders: Record<string, { total: number; refunded: number }> = {
  'A-1001': { total: 340, refunded: 0 },
  'A-1002': { total: 25, refunded: 0 },
};

const refund = tool({
  name: 'refund_order',
  description: 'Refund part or all of an order to the customer.',
  parameters: z.object({
    order: z.string().describe('Order id, e.g. "A-1001"'),
    amount: z.number().positive().describe('Amount in dollars'),
  }),
  requiresApproval: ({ amount }) => amount > 100,
  sideEffects: ['external'],
  execute: async ({ order, amount }) => {
    const record = orders[order];
    if (!record) throw new Error(\`No order \${order}\`);
    record.refunded += amount;
    return { order, refunded: amount, totalRefunded: record.refunded };
  },
});

const cog = new Cogitator({
  llm: { providers: { google: { apiKey } } },
  memory: { adapter: 'memory' },
});

const support = new Agent({
  name: 'support',
  model: 'google/gemini-3.5-flash-lite',
  instructions: 'You are a support agent. Refund orders with refund_order when asked. Answer briefly.',
  tools: [refund],
  temperature: 0.2,
});

const threadId = 'ticket-7731';

const paused = await cog.run(support, {
  input: 'Order A-1001 arrived broken, please refund all $340.',
  threadId,
});
console.log(paused.status);
for (const call of paused.pendingApprovals ?? []) {
  console.log(\`waiting: \${call.toolName}(\${JSON.stringify(call.arguments)})\`);
}

if (paused.status === 'paused') {
  const approved = await cog.resume(support, threadId, {
    decisions: Object.fromEntries(
      (paused.pendingApprovals ?? []).map((call) => [call.toolCallId, { approved: true as const }])
    ),
  });
  console.log(approved.status, approved.output);
}

const declinedRun = await cog.run(support, {
  input: 'Also refund $200 of order A-1001 for shipping.',
  threadId,
});
if (declinedRun.status === 'paused') {
  const declined = await cog.resume(support, threadId, {
    defaultDecision: { approved: false, reason: 'refunds over $100 need photos of the damage' },
  });
  console.log(declined.output);
}

await cog.close();`,
      install: 'pnpm add @cogitator-ai/core zod',
      env: ['GOOGLE_API_KEY'],
      run: 'GOOGLE_API_KEY=your-key npx tsx approvals.ts',
      repoRun: 'npx tsx examples/core/14-approvals.ts',
      notes: [
        {
          type: 'info',
          text: 'Resuming needs the thread, so configure `memory`. A durable adapter (Redis, Postgres) lets another process or a later request resume the run.',
        },
      ],
      example: 'core/14-approvals.ts',
      docs: [
        {
          href: '/docs/tools/approvals',
          label: 'Tool Approvals',
        },
      ],
    },
    {
      id: 'handoffs',
      title: 'Agent Handoffs',
      difficulty: 'medium',
      time: '10 min',
      problem:
        'A front-desk agent should route each customer to the right specialist — billing or tech support — and let that specialist answer.',
      points: [
        'List specialists in `handoffs` on the triage agent',
        'Follow the route with `onHandoff` and read `result.finalAgent`',
      ],
      file: 'handoffs.ts',
      code: `import { Agent, Cogitator, tool } from '@cogitator-ai/core';
import { z } from 'zod';

const apiKey = process.env.GOOGLE_API_KEY;
if (!apiKey) throw new Error('Set GOOGLE_API_KEY');

const invoices: Record<string, { amount: number; status: 'paid' | 'due' }> = {
  'INV-204': { amount: 129, status: 'due' },
};

const lookupInvoice = tool({
  name: 'lookup_invoice',
  description: 'Look up an invoice by its number.',
  parameters: z.object({ invoice: z.string().describe('Invoice number, e.g. "INV-204"') }),
  execute: async ({ invoice }) => invoices[invoice] ?? { error: \`No invoice \${invoice}\` },
});

const serviceStatus = tool({
  name: 'service_status',
  description: 'Current status of the service and known incidents.',
  parameters: z.object({}),
  execute: async () => ({ status: 'degraded', incident: 'Login emails are delayed by ~10 minutes' }),
});

const cog = new Cogitator({
  llm: { providers: { google: { apiKey } } },
  memory: { adapter: 'memory' },
});

const billing = new Agent({
  name: 'billing',
  description: 'Invoices, payments and refunds',
  model: 'google/gemini-3.5-flash-lite',
  instructions: 'You are the billing specialist. Use lookup_invoice. Answer in two sentences at most.',
  tools: [lookupInvoice],
});

const techSupport = new Agent({
  name: 'tech_support',
  description: 'Login problems, outages and bugs',
  model: 'google/gemini-3.5-flash-lite',
  instructions: 'You are technical support. Check service_status first. Answer in two sentences at most.',
  tools: [serviceStatus],
});

const triage = new Agent({
  name: 'triage',
  model: 'google/gemini-3.5-flash-lite',
  instructions:
    'You greet customers and hand the conversation over to the right specialist. Never answer billing or technical questions yourself.',
  handoffs: [billing, techSupport],
  temperature: 0,
});

for (const input of [
  'How much do I owe on invoice INV-204?',
  "I can't log in, the email with the code never arrives.",
]) {
  const result = await cog.run(triage, {
    input,
    onHandoff: ({ from, to, reason }) => console.log(\`\${from} -> \${to}\${reason ? \` (\${reason})\` : ''}\`),
  });
  console.log(\`\${result.finalAgent ?? 'triage'}: \${result.output}\`);
}

await cog.close();`,
      install: 'pnpm add @cogitator-ai/core zod',
      env: ['GOOGLE_API_KEY'],
      run: 'GOOGLE_API_KEY=your-key npx tsx handoffs.ts',
      repoRun: 'npx tsx examples/core/15-handoffs.ts',
      example: 'core/15-handoffs.ts',
      docs: [
        {
          href: '/docs/core/agents',
          label: 'Agents',
        },
      ],
    },
    {
      id: 'context-manager',
      title: 'Long Conversations',
      difficulty: 'medium',
      time: '10 min',
      problem:
        'A conversation has outgrown the model’s context window. You want to know how full it is and compress it before the request fails.',
      points: [
        'Measure usage with `checkState()`',
        'Compare the `truncate` and `sliding-window` strategies with `compress()`',
        'Look up a model’s window with `getModelContextLimit()`',
      ],
      file: 'context-manager.ts',
      code: `import { ContextManager } from '@cogitator-ai/core';
import type { Message } from '@cogitator-ai/types';

const MODEL = 'ollama:llama3.1:8b';

function longConversation(turns: number): Message[] {
  const messages: Message[] = [{ role: 'system', content: 'You are a senior software engineer.' }];
  for (let i = 0; i < turns; i++) {
    messages.push({ role: 'user', content: \`Turn \${i + 1}: tell me about distributed systems. \${'x'.repeat(200)}\` });
    messages.push({ role: 'assistant', content: \`Turn \${i + 1}: here is what I know. \${'x'.repeat(200)}\` });
  }
  return messages;
}

const conversation = longConversation(80);

for (const strategy of ['truncate', 'sliding-window'] as const) {
  const manager = new ContextManager({
    strategy,
    compressionThreshold: 0.3,
    outputReserve: 0.15,
    windowSize: 10,
  });

  const before = manager.checkState(conversation, MODEL);
  console.log(\`\${strategy}: \${before.utilizationPercent.toFixed(1)}% of the window used, needs compression: \${before.needsCompression}\`);

  const result = await manager.compress(conversation, MODEL);
  const savings = (1 - result.compressedTokens / result.originalTokens) * 100;
  console.log(
    \`  \${conversation.length} -> \${result.messages.length} messages, \` +
      \`\${result.originalTokens} -> \${result.compressedTokens} tokens (\${savings.toFixed(1)}% saved)\`
  );
}

const limits = new ContextManager({ strategy: 'truncate' });
console.log('gemini-3.8-flash window:', limits.getModelContextLimit('google:gemini-3.8-flash'));`,
      install: 'pnpm add @cogitator-ai/core @cogitator-ai/types',
      env: [],
      run: 'npx tsx context-manager.ts',
      repoRun: 'npx tsx examples/core/04-context-manager.ts',
      example: 'core/04-context-manager.ts',
      docs: [
        {
          href: '/docs/advanced/context-management',
          label: 'Context Management',
        },
      ],
    },
    {
      id: 'model-registry',
      title: 'Model Registry & Pricing',
      difficulty: 'easy',
      time: '5 min',
      problem:
        'You want to pick a model by capability and price — tool support, vision, context size — and estimate what a run will cost.',
      points: [
        'Look up a model and its pricing with `getModel()` and `getPrice()`',
        'Filter with `listModels()`',
        'Work offline from the built-in models and the bundled LiteLLM copy, refresh with `initializeModels()`',
      ],
      file: 'model-registry.ts',
      code: `import { getModel, getModelRegistry, getPrice, initializeModels, listModels, shutdownModels } from '@cogitator-ai/models';

const claude = getModel('claude-sonnet-5-6');
console.log(\`\${claude?.displayName}: \${claude?.contextWindow} tokens, $\${claude?.pricing.input}/M input\`);

const price = getPrice('gpt-6-luna');
if (price) {
  const cost = (50_000 / 1_000_000) * price.input + (10_000 / 1_000_000) * price.output;
  console.log(\`50k in + 10k out on GPT-6 Luna: $\${cost.toFixed(4)}\`);
}

const cheapToolModels = listModels({
  supportsTools: true,
  maxPricePerMillion: 2,
  excludeDeprecated: true,
});
for (const model of cheapToolModels.slice(0, 5)) {
  console.log(\`  \${model.id} (\${model.provider})\`);
}

const visionModels = listModels({ supportsVision: true, minContextWindow: 200_000, excludeDeprecated: true });
console.log(\`Vision models with 200k+ context: \${visionModels.length}, for example\`, visionModels.slice(0, 5).map((model) => model.id).join(', '));

console.log('Priced offline:', getPrice('deepseek/deepseek-flash'));

await initializeModels();
console.log('Models after initializeModels():', getModelRegistry().getModelCount());

shutdownModels();`,
      install: 'pnpm add @cogitator-ai/models',
      env: [],
      run: 'npx tsx model-registry.ts',
      repoRun: 'npx tsx examples/core/13-model-registry.ts',
      example: 'core/13-model-registry.ts',
      docs: [
        {
          href: '/docs/core/model-registry',
          label: 'Model Registry',
        },
      ],
    },
    {
      id: 'decision-models',
      title: 'Typed Decisions with Probabilities',
      difficulty: 'easy',
      time: '5 min',
      problem:
        'You need a yes or no, one of a few options or a level on a scale, with how sure the model is, and you do not want to parse prose to get it.',
      points: [
        '`cog.decide()` asks a decision model typed questions about a state: `noul` (yes or no), `choice` and `score`',
        "Answers are typed by the questions, so `answers.team.choice` is `'billing' | 'technical' | 'sales'`",
        'Probabilities come with every answer, and `threshold` decides when a yes or no answer is true',
        '`decisionTool()` gives an agent the same questions as a tool',
      ],
      file: 'decisions.ts',
      code: `import { Agent, Cogitator, decisionTool } from '@cogitator-ai/core';

const cog = new Cogitator({
  llm: { providers: { openrouter: { apiKey: process.env.OPENROUTER_API_KEY! } } },
});

const JEV = 'openrouter/typesafe/jev-1.13';

const questions = {
  team: {
    type: 'choice',
    instructions: 'Which team should answer this message?',
    criteria: {
      billing: 'Payments, invoices and refunds',
      technical: 'Bugs, errors and how the product works',
      sales: 'Plans, pricing and buying more',
    },
  },
  spam: {
    type: 'noul',
    instructions: 'Is this message spam?',
    criteria: { true: 'Advertising, scams or nonsense', false: 'A real customer writing in' },
  },
  urgency: {
    type: 'score',
    instructions: 'How urgently should the team answer?',
    criteria: ['can wait', 'this week', 'today'],
  },
} as const;

const triage = await cog.decide({
  model: JEV,
  state: 'I was charged twice for my subscription this month, can you refund one?',
  questions,
});

if (triage.answers.spam.value) {
  console.log(\`Spam (p = \${triage.answers.spam.probability.toFixed(2)})\`);
} else {
  console.log(\`To \${triage.answers.team.choice}, urgency level \${triage.answers.urgency.score}\`);
}
console.log(\`Cost: $\${triage.usage.cost.toFixed(6)}\`);

const routeTicket = decisionTool(cog, {
  name: 'route_ticket',
  description: 'Decide which team answers a support message',
  model: JEV,
  questions: { team: questions.team },
});

const support = new Agent({
  name: 'support-lead',
  model: 'openrouter/anthropic/claude-sonnet-5.6',
  instructions: 'Route each message with route_ticket, then say in one sentence which team takes it and why.',
  tools: [routeTicket],
});

const run = await cog.run(support, { input: 'The app crashes every time I open the settings page.' });
console.log(run.output);

await cog.close();`,
      install: 'pnpm add @cogitator-ai/core',
      env: ['OPENROUTER_API_KEY'],
      run: 'npx tsx decisions.ts',
      repoRun: 'npx tsx examples/core/16-decisions.ts',
      notes: [
        {
          type: 'info',
          text: "TypeSafe's Jev answers on OpenRouter's Decisions API for $0.042 per million input tokens with free output. A chat agent on a decision model fails at once with `CONFIGURATION_ERROR`.",
        },
      ],
      example: 'core/16-decisions.ts',
      docs: [
        {
          href: '/docs/core/decisions',
          label: 'Decision Models',
        },
      ],
    },
    {
      id: 'tool-results',
      title: 'Structured Tool Results',
      difficulty: 'easy',
      time: '5 min',
      problem:
        'Your tools return structured data, documents and long logs, and you want the model to read them well without one huge result filling its context.',
      points: [
        'Return `json` and `resource` parts with `toolContent()`, the application keeps the values',
        "Cap what the model reads with `limits.maxToolResultLength` or a tool's `maxResultLength`, start and end are kept",
        'Turn names from data into ones every provider accepts with `normalizeToolName()`',
      ],
      file: 'tool-results.ts',
      code: `import { Agent, Cogitator, normalizeToolName, tool, toolContent } from '@cogitator-ai/core';
import { z } from 'zod';

const cog = new Cogitator({ limits: { maxToolResultLength: 20_000 } });

const lookupOrder = tool({
  name: normalizeToolName('orders.lookup'),
  description: 'Look up an order by its id',
  parameters: z.object({ id: z.string() }),
  execute: async ({ id }) =>
    toolContent(
      { type: 'json', value: { id, status: 'shipped', carrier: 'DHL' } },
      { type: 'resource', uri: \`file:///orders/\${id}.md\`, mediaType: 'text/markdown', text: 'Fragile, handle with care.' }
    ),
});

const readLog = tool({
  name: 'read_log',
  description: 'Read the full deploy log',
  parameters: z.object({}),
  maxResultLength: 4_000,
  execute: async () => \`\${'step ok\\n'.repeat(10_000)}deploy finished: 3 warnings\`,
});

const agent = new Agent({
  name: 'support',
  model: 'ollama/qwen3.5:0.8b',
  instructions: 'Use your tools before you answer.',
  tools: [lookupOrder, readLog],
});

const result = await cog.run(agent, {
  input: 'Who ships order A-17, and how did the last deploy end?',
  onToolResult: (call) => console.log(\`\${call.name}: the application got the whole result\`),
});
console.log(result.output);

await cog.close();`,
      install: 'pnpm add @cogitator-ai/core zod',
      setup: 'ollama pull qwen3.5:0.8b',
      env: [],
      run: 'npx tsx tool-results.ts',
      repoRun: 'npx tsx examples/core/18-tool-contract.ts',
      notes: [
        {
          type: 'info',
          text: '`tool()` throws for a name a provider would refuse, such as `orders.lookup`, and suggests one that fits.',
        },
      ],
      example: 'core/18-tool-contract.ts',
      docs: [
        {
          href: '/docs/core/tools',
          label: 'Tools',
        },
      ],
    },
    {
      id: 'model-fallback',
      title: 'Fall Back to Another Model',
      difficulty: 'easy',
      time: '5 min',
      problem:
        'Your provider has an outage, the account runs out of credits or a model is retired, and every run fails with it. You want the turn answered by another model instead.',
      points: [
        'List `fallbackModels` on the agent: a failing turn moves to the next one',
        'Rate limits are retried first, an exhausted quota or a missing model moves at once',
        'A circuit breaker skips a model that keeps failing, `onModelFallback` reports each move',
      ],
      file: 'model-fallback.ts',
      code: `import { Agent, Cogitator } from '@cogitator-ai/core';

const cog = new Cogitator({
  llm: { modelCircuitBreaker: { failureThreshold: 3, resetTimeout: 60_000 } },
});

const agent = new Agent({
  name: 'support',
  model: 'ollama/retired-model:7b',
  fallbackModels: ['ollama/qwen3.5:0.8b'],
  instructions: 'Answer in one short sentence.',
});

const result = await cog.run(agent, {
  input: 'What is a circuit breaker in software?',
  onModelFallback: ({ from, to, error }) => console.log(\`\${from} failed (\${error.message}), using \${to}\`),
});
console.log(result.modelUsed, result.output);

await cog.close();`,
      install: 'pnpm add @cogitator-ai/core',
      setup: 'ollama pull qwen3.5:0.8b',
      env: [],
      run: 'npx tsx model-fallback.ts',
      repoRun: 'npx tsx examples/core/19-model-fallback.ts',
      notes: [
        {
          type: 'info',
          text: 'A stream moves only before its first token. When every model fails, the run ends with `LLM_UNAVAILABLE` (or the error code every model failed with) and the failures in `details.attempts`.',
        },
      ],
      example: 'core/19-model-fallback.ts',
      docs: [
        {
          href: '/docs/core/llm-backends#fallback-models',
          label: 'Fallback Models',
        },
      ],
    },
    {
      id: 'tool-deps',
      title: 'Give Tools Per-Request Dependencies',
      difficulty: 'easy',
      time: '5 min',
      problem:
        "One agent serves many users, and its tools need each request's database client or signed-in user. Putting them in the prompt leaks them to the model, closures do not work for a shared agent.",
      points: [
        'Pass `deps` to `run()`, read them as `context.deps` in the tool',
        '`ToolContext<Deps>` and `new Agent<Deps>` check both sides at compile time',
        'deps never reach the model, memory, spans or paused checkpoints',
      ],
      file: 'tool-deps.ts',
      code: `import { Agent, Cogitator, tool, type ToolContext } from '@cogitator-ai/core';
import { z } from 'zod';

interface ShopDeps {
  orders: Map<string, string[]>;
  userId: string;
}

const listOrders = tool({
  name: 'list_orders',
  description: "List the signed-in customer's orders",
  parameters: z.object({}),
  execute: async (_params, { deps }: ToolContext<ShopDeps>) => deps.orders.get(deps.userId) ?? [],
});

const agent = new Agent<ShopDeps>({
  name: 'shop',
  model: 'ollama/qwen3.5:0.8b',
  instructions: 'You do not know any order until you call list_orders. Call it before every answer.',
  tools: [listOrders],
});

const cog = new Cogitator();
const orders = new Map([['alice', ['A-1 shipped']], ['bob', ['B-7 packing']]]);

for (const userId of ['alice', 'bob']) {
  const result = await cog.run(agent, {
    input: 'Check my orders with list_orders and tell me their status.',
    deps: { orders, userId },
  });
  console.log(userId, result.output);
}

await cog.close();`,
      install: 'pnpm add @cogitator-ai/core zod',
      setup: 'ollama pull qwen3.5:0.8b',
      env: [],
      run: 'npx tsx tool-deps.ts',
      repoRun: 'npx tsx examples/core/20-tool-deps.ts',
      notes: [
        {
          type: 'tip',
          text: 'A paused run keeps no deps in its checkpoint: pass them again to `cog.resume(agent, checkpoint, { deps, decisions })`.',
        },
      ],
      example: 'core/20-tool-deps.ts',
      docs: [
        {
          href: '/docs/core/agents#dependencies-for-tools',
          label: 'Dependencies for Tools',
        },
      ],
    },
    {
      id: 'agent-skills',
      title: 'Give an Agent Skills from SKILL.md',
      difficulty: 'easy',
      time: '10 min',
      problem:
        'You keep instructions for recurring tasks (release notes, reviews, deploys) as Agent Skills folders, and want an agent to load one only when a task needs it instead of carrying them all in its prompt.',
      points: [
        '`SkillRegistry` finds `SKILL.md` folders in `dirs`, the workspace, the project and the home folder',
        'The model sees names and descriptions, `use_skill` loads the instructions and lists the files',
        '`todos: true` adds `write_todos`, the list is kept in the thread and returned as `result.todos`',
      ],
      file: 'agent-skills.ts',
      code: `import { Agent, Cogitator, SkillRegistry } from '@cogitator-ai/core';

const agent = new Agent({
  name: 'release-manager',
  model: 'ollama/qwen3.5:0.8b',
  instructions: 'You prepare releases. Activate the matching skill before you work on a task.',
  skills: [new SkillRegistry({ dirs: ['./skills'] })],
  todos: true,
});

const cog = new Cogitator({ memory: { adapter: 'memory' } });
const result = await cog.run(agent, {
  input: 'Activate the release-notes skill with use_skill, then write release notes for 2.1.0.',
  threadId: 'release-2.1.0',
  onToolCall: (call) => console.log(call.name, call.arguments),
});

console.log(result.output);
console.log(result.todos);
await cog.close();`,
      install: 'pnpm add @cogitator-ai/core',
      setup: 'ollama pull qwen3.5:0.8b',
      env: [],
      run: 'npx tsx agent-skills.ts',
      repoRun: 'npx tsx examples/core/23-skills-and-todos.ts',
      extra: [
        {
          title: 'skills/release-notes/SKILL.md',
          language: 'bash',
          code: `mkdir -p skills/release-notes
cat > skills/release-notes/SKILL.md <<'EOF'
---
name: release-notes
description: Write release notes for a new version from a list of changes. Use when asked for release notes or a changelog entry.
---

Sort every change into Added, Changed or Fixed, one line per change, in the past tense.
EOF`,
        },
      ],
      notes: [
        {
          type: 'tip',
          text: 'Mark rarely used tools `deferred: true`: their schemas stay out of the requests until the model finds them with `tool_search`.',
        },
      ],
      example: 'core/23-skills-and-todos.ts',
      docs: [
        { href: '/docs/core/skills', label: 'Skills' },
        { href: '/docs/core/todos', label: 'Todo Lists' },
        { href: '/docs/tools/tool-search', label: 'Tool Search' },
      ],
    },
  ],
};
