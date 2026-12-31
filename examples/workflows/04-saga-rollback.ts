import assert from 'node:assert/strict';
import { Cogitator } from '@cogitator-ai/core';
import { WorkflowBuilder, WorkflowExecutor } from '@cogitator-ai/workflows';

interface OrderState {
  [key: string]: unknown;
  orderId: string;
}

async function main() {
  // In-memory services keep the example independent of models and external APIs.
  const stock = new Map([['item', 5]]);
  const balance = new Map([['customer', 100]]);
  const events: string[] = [];

  const workflow = new WorkflowBuilder<OrderState>('order-saga')
    .initialState({ orderId: 'order-1' })
    .addNode('reserve', {
      name: 'reserve',
      fn: async () => {
        stock.set('item', stock.get('item')! - 1);
        return { output: 1 };
      },
      config: {
        compensation: {
          compensate: async (_state, quantity) => {
            stock.set('item', stock.get('item')! + Number(quantity));
          },
        },
      },
    })
    .addNode(
      'charge',
      {
        name: 'charge',
        fn: async () => {
          balance.set('customer', balance.get('customer')! - 20);
          return { output: 20 };
        },
        config: {
          compensation: {
            compensate: async (_state, amount) => {
              balance.set('customer', balance.get('customer')! + Number(amount));
            },
          },
        },
      },
      { after: ['reserve'] }
    )
    .addNode(
      'ship',
      async () => {
        throw new Error('Shipping unavailable');
      },
      { after: ['charge'] }
    )
    .build();

  const runtime = new Cogitator({
    llm: { defaultProvider: 'ollama', providers: { ollama: { baseUrl: 'http://localhost:11434' } } },
  });
  const result = await new WorkflowExecutor(runtime).execute(workflow, {}, {
    onCompensationStart: (node) => {
      events.push(`start ${node}`);
      console.log(`Compensation started: ${node}`);
    },
    onCompensationComplete: (node) => {
      events.push(`complete ${node}`);
      console.log(`Compensation complete: ${node}`);
    },
  });

  assert.equal(result.error?.message, 'Shipping unavailable');
  assert.deepEqual(events, ['start charge', 'complete charge', 'start reserve', 'complete reserve']);
  assert.equal(stock.get('item'), 5);
  assert.equal(balance.get('customer'), 100);
  console.log('Stock and balance restored:', stock.get('item'), balance.get('customer'));
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
