import { Cogitator, createCodeModeTool, tool } from '@cogitator-ai/core';
import { z } from 'zod';
import { header, section } from '../_shared/setup.js';
import {
  SandboxManager,
  NativeSandboxExecutor,
  parseMemory,
  cpusToNanoCpus,
} from '@cogitator-ai/sandbox';

async function main() {
  header('05 — Sandbox Execution: Docker, WASM & Native');

  section('1. Native executor (always available)');

  const native = new NativeSandboxExecutor();
  await native.connect();

  const nativeResult = await native.execute(
    { command: ['echo', 'Hello from native sandbox!'] },
    { type: 'native', timeout: 5000 }
  );

  if (nativeResult.success) {
    console.log('  stdout:', nativeResult.data.stdout.trim());
    console.log('  exitCode:', nativeResult.data.exitCode);
    console.log('  duration:', nativeResult.data.duration, 'ms');
  }

  section('2. SandboxManager with fallback');

  const manager = new SandboxManager({
    defaults: {
      timeout: 10_000,
      resources: { memory: '256MB', cpus: 0.5 },
      network: { mode: 'none' },
    },
    pool: { maxSize: 3, idleTimeoutMs: 30_000 },
  });

  await manager.initialize();

  const dockerAvailable = await manager.isDockerAvailable();
  const wasmAvailable = await manager.isWasmAvailable();
  console.log('  Docker available:', dockerAvailable);
  console.log('  WASM available:', wasmAvailable);

  const result = await manager.execute(
    {
      command: ['node', '-e', 'console.log(JSON.stringify({ sum: 2 + 2 }))'],
      env: { NODE_ENV: 'sandbox' },
    },
    {
      type: dockerAvailable ? 'docker' : 'native',
      image: 'node:22',
    }
  );

  if (result.success) {
    console.log('  output:', result.data.stdout.trim());
    console.log('  exit:', result.data.exitCode);
  } else {
    console.log('  error:', result.error);
  }

  section('3. Utility functions');

  console.log('  parseMemory("256MB"):', parseMemory('256MB'), 'bytes');
  console.log('  parseMemory("1GB"):', parseMemory('1GB'), 'bytes');
  console.log('  cpusToNanoCpus(0.5):', cpusToNanoCpus(0.5), 'nanocpus');

  section('4. Timeout handling');

  const timeoutResult = await manager.execute(
    { command: ['sleep', '30'], timeout: 500 },
    { type: 'native' }
  );

  if (timeoutResult.success) {
    console.log('  timedOut:', timeoutResult.data.timedOut);
    console.log('  exitCode:', timeoutResult.data.exitCode);
  }

  await manager.shutdown();
  if (dockerAvailable) {
    section('5. Code Mode in a disposable container');
    const runtime = new Cogitator({});
    const orders = tool({
      name: 'orders',
      description: 'Read orders by region',
      parameters: z.strictObject({ region: z.enum(['east', 'west']) }),
      execute: async ({ region }) => [{ region, count: region === 'east' ? 3 : 5 }],
    });
    const mode = createCodeModeTool({
      tools: [orders],
      authorize: (name) => name === 'orders',
      limits: { maxCalls: 2, timeoutMs: 15_000 },
    });
    try {
      const result = await runtime.invokeTool(mode, {
        code: 'const rows = await Promise.all(["east","west"].map(region => tools.orders({region}))); return rows.flat().reduce((sum, row) => sum + row.count, 0);',
      });
      if (result.error) throw new Error(result.error);
      console.log(result.result);
    } finally {
      await runtime.close();
    }
  }
  console.log('\n  Sandbox manager shut down.');
}

main().catch(console.error);
