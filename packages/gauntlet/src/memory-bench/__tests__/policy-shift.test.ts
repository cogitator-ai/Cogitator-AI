import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { policyShiftBenchmark } from '../policy-shift.js';

it('runs both policy directions from the same priors and only learns from earlier requests', async () => {
  const trials = await policyShiftBenchmark();
  expect(trials).toHaveLength(4);
  for (const initial of ['standard', 'review']) {
    const [control, treatment] = trials.filter((trial) => trial.initial === initial);
    expect(control.feedback).toBe(false);
    expect(treatment.feedback).toBe(true);
    expect(new Set([...control.before, ...control.after]).size).toBe(1);
    expect(treatment.before[0]).toBe(control.before[0]);
    expect(treatment.before.at(-1)).toBe(initial);
    expect(treatment.after[0]).toBe(initial);
    expect(treatment.recovery).toBeGreaterThan(0);
    expect(treatment.after.at(-1)).not.toBe(initial);
    expect(treatment.afterSuccesses).toBe(18 - treatment.recovery!);
  }
  const accepted = (feedback: boolean) =>
    trials
      .filter((trial) => trial.feedback === feedback)
      .reduce((n, trial) => n + trial.beforeSuccesses + trial.afterSuccesses, 0);
  expect(accepted(false)).toBe(24);
  expect(accepted(true)).toBeGreaterThan(accepted(false));
});

it(
  'runs the offline benchmark in isolation and rejects unrelated CLI flags',
  { timeout: 30000 },
  () => {
    const cli = fileURLToPath(new URL('../cli.ts', import.meta.url));
    const run = (...options: string[]) =>
      spawnSync(process.execPath, ['--import', 'tsx', cli, '--policy-shift', ...options], {
        encoding: 'utf8',
        timeout: 12000,
      });
    const report = run();
    expect(report.status, report.stderr).toBe(0);
    expect(JSON.parse(report.stdout)).toHaveLength(4);
    const conflict = run('--estimate');
    expect(conflict.status).toBe(64);
    expect(conflict.stderr).toContain('Run --policy-shift on its own');
  }
);
