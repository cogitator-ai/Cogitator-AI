import { expect, it } from 'vitest';
import { runMemoryBench } from '../cli.js';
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

it('prints only the policy report and rejects unrelated CLI flags', async () => {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const run = (...args: string[]) =>
    runMemoryBench(
      ['--policy-shift', ...args],
      (line) => stdout.push(line),
      (line) => stderr.push(line)
    );

  expect(await run()).toBe(0);
  expect(stderr).toEqual([]);
  expect(JSON.parse(stdout.join('\n'))).toHaveLength(4);
  stdout.length = 0;
  expect(await run('--estimate')).toBe(64);
  expect(stdout).toEqual([]);
  expect(stderr.join('\n')).toContain('Run --policy-shift on its own');
});
