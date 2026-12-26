import * as fs from 'node:fs';
import type { AssertionFn } from './index';
import { isLowerBetter } from './direction';

export function noRegression(baselinePath: string, opts?: { tolerance?: number }): AssertionFn {
  return (aggregated, _stats) => {
    let baseline: Record<string, unknown>;
    try {
      const raw = fs.readFileSync(baselinePath, 'utf-8');
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new Error('not an object');
      }
      baseline = parsed as Record<string, unknown>;
    } catch {
      return {
        name: 'noRegression',
        passed: false,
        message: `Failed to read baseline file: ${baselinePath}`,
      };
    }

    const tolerance = opts?.tolerance ?? 0.05;
    let validated = 0;

    for (const [metric, baselineValue] of Object.entries(baseline)) {
      const agg = aggregated[metric];
      if (!agg) continue;

      validated++;
      const actual = agg.mean;

      if (typeof baselineValue !== 'number' || !Number.isFinite(baselineValue)) {
        return {
          name: 'noRegression',
          passed: false,
          message: `Baseline value of '${metric}' is ${JSON.stringify(baselineValue)}, not a finite number: save a new baseline`,
          actual,
        };
      }

      if (!Number.isFinite(actual)) {
        return {
          name: 'noRegression',
          passed: false,
          message:
            agg.count === 0
              ? `'${metric}' has no scored cases, every case errored or none reported what it measures (baseline ${baselineValue})`
              : `'${metric}' = ${actual} is not a finite number (baseline ${baselineValue})`,
          actual,
          expected: baselineValue,
        };
      }
      const lowerBetter = isLowerBetter(metric);

      if (lowerBetter) {
        const limit = baselineValue * (1 + tolerance);
        if (actual > limit) {
          return {
            name: 'noRegression',
            passed: false,
            message: `Regression in '${metric}': ${actual} > ${limit} (baseline ${baselineValue}, tolerance ${tolerance * 100}%)`,
            actual,
            expected: limit,
          };
        }
      } else {
        const limit = baselineValue * (1 - tolerance);
        if (actual < limit) {
          return {
            name: 'noRegression',
            passed: false,
            message: `Regression in '${metric}': ${actual} < ${limit} (baseline ${baselineValue}, tolerance ${tolerance * 100}%)`,
            actual,
            expected: limit,
          };
        }
      }
    }

    if (validated === 0) {
      return {
        name: 'noRegression',
        passed: false,
        message: 'No baseline metrics found in current results — cannot validate regression',
      };
    }

    return {
      name: 'noRegression',
      passed: true,
      message: 'All metrics within tolerance of baseline',
    };
  };
}
