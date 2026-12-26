import { describe, it, expect } from 'vitest';
import { formatPrometheusMetrics, DurationHistogram, MetricsCollector } from '../metrics';
import type { QueueMetrics } from '../types';

const queue: QueueMetrics = {
  waiting: 10,
  active: 3,
  completed: 500,
  failed: 5,
  delayed: 2,
  depth: 12,
  workerCount: 4,
};

/** The samples and types of an exposition, without its help texts */
const lines = (output: string) =>
  output.split('\n').filter((line) => line !== '' && !line.startsWith('# HELP'));

describe('formatPrometheusMetrics', () => {
  it('exports every number of the queue as a gauge, also the retained job counts', () => {
    expect(lines(formatPrometheusMetrics(queue))).toEqual([
      '# TYPE cogitator_queue_depth gauge',
      'cogitator_queue_depth 12',
      '# TYPE cogitator_queue_waiting gauge',
      'cogitator_queue_waiting 10',
      '# TYPE cogitator_queue_active gauge',
      'cogitator_queue_active 3',
      '# TYPE cogitator_queue_completed gauge',
      'cogitator_queue_completed 500',
      '# TYPE cogitator_queue_failed gauge',
      'cogitator_queue_failed 5',
      '# TYPE cogitator_queue_delayed gauge',
      'cogitator_queue_delayed 2',
      '# TYPE cogitator_workers_total gauge',
      'cogitator_workers_total 4',
    ]);
  });

  it('labels every sample, escaping quotes, backslashes and newlines', () => {
    const output = formatPrometheusMetrics(queue, { region: 'eu', queue: 'a"b\\c\nd' });
    const samples = lines(output).filter((line) => !line.startsWith('#'));
    expect(samples).toHaveLength(7);
    expect(samples[0]).toBe('cogitator_queue_depth{region="eu",queue="a\\"b\\\\c\\nd"} 12');
    for (const sample of samples) expect(sample).toContain('{region="eu",queue=');
  });

  it('refuses a label name Prometheus cannot read', () => {
    expect(() => formatPrometheusMetrics(queue, { 'bad-name': 'x' })).toThrow(
      'Invalid Prometheus label name: bad-name'
    );
  });
});

describe('DurationHistogram', () => {
  it('counts observations into cumulative buckets, a bound included, until it is reset', () => {
    const histogram = new DurationHistogram('d', 'Durations');
    for (const seconds of [0.05, 0.5, 2, 400]) histogram.observe(seconds);

    expect(histogram.format({ job: 'x' })).toBe(
      [
        '# HELP d Durations',
        '# TYPE d histogram',
        'd_bucket{job="x",le="0.1"} 1',
        'd_bucket{job="x",le="0.25"} 1',
        'd_bucket{job="x",le="0.5"} 2',
        'd_bucket{job="x",le="1"} 2',
        'd_bucket{job="x",le="2.5"} 3',
        'd_bucket{job="x",le="5"} 3',
        'd_bucket{job="x",le="10"} 3',
        'd_bucket{job="x",le="30"} 3',
        'd_bucket{job="x",le="60"} 3',
        'd_bucket{job="x",le="120"} 3',
        'd_bucket{job="x",le="300"} 3',
        'd_bucket{job="x",le="+Inf"} 4',
        'd_sum{job="x"} 402.55',
        'd_count{job="x"} 4',
        '',
      ].join('\n')
    );

    histogram.reset();
    const samples = lines(histogram.format()).filter((line) => !line.startsWith('#'));
    expect(samples).toContain('d_bucket{le="+Inf"} 0');
    expect(samples.filter((line) => !line.endsWith(' 0'))).toEqual([]);
  });
});

describe('MetricsCollector', () => {
  const byType = (collector: MetricsCollector, labels?: Record<string, string>) =>
    lines(collector.format(queue, labels)).filter((line) =>
      /^(# TYPE )?cogitator_jobs?_\w+_total/.test(line)
    );

  it('counts jobs, failures, tokens and cost by type', () => {
    const collector = new MetricsCollector();
    collector.recordJob('agent', 500);
    collector.recordJob('workflow', 1000);
    collector.recordJob('agent', 300);
    collector.recordFailure('swarm');
    collector.recordFailure('swarm');
    collector.recordUsage('workflow', {
      inputTokens: 6,
      outputTokens: 4,
      totalTokens: 10,
      cost: 0.25,
    });
    collector.recordUsage('workflow', {
      inputTokens: 1,
      outputTokens: 1,
      totalTokens: 2,
      cost: 0.5,
    });
    collector.recordUsage('swarm', { totalTokens: 7, cost: 0.1 });

    expect(byType(collector, { cluster: 'main' })).toEqual([
      '# TYPE cogitator_jobs_by_type_total counter',
      'cogitator_jobs_by_type_total{cluster="main",type="agent"} 2',
      'cogitator_jobs_by_type_total{cluster="main",type="workflow"} 1',
      '# TYPE cogitator_jobs_failed_total counter',
      'cogitator_jobs_failed_total{cluster="main",type="swarm"} 2',
      '# TYPE cogitator_job_tokens_total counter',
      'cogitator_job_tokens_total{cluster="main",type="workflow"} 12',
      'cogitator_job_tokens_total{cluster="main",type="swarm"} 7',
      '# TYPE cogitator_job_input_tokens_total counter',
      'cogitator_job_input_tokens_total{cluster="main",type="workflow"} 7',
      '# TYPE cogitator_job_output_tokens_total counter',
      'cogitator_job_output_tokens_total{cluster="main",type="workflow"} 5',
      '# TYPE cogitator_job_cost_usd_total counter',
      'cogitator_job_cost_usd_total{cluster="main",type="workflow"} 0.75',
      'cogitator_job_cost_usd_total{cluster="main",type="swarm"} 0.1',
    ]);
    const output = collector.format(queue);
    expect(output).toContain('cogitator_queue_depth 12');
    expect(output).toContain('cogitator_job_duration_seconds_sum 1.8');
    expect(output).toContain('cogitator_job_duration_seconds_count 3');
  });

  it('leaves out a counter nothing was counted for', () => {
    expect(byType(new MetricsCollector())).toEqual([]);
  });
});
