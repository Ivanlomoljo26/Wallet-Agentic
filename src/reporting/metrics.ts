// ============================================================
// Wallet Agentic - Metrics Aggregator
// Aggregates and compares metrics from test results
// ============================================================

import { TestResult, TestRunSummary } from '../core/types.js';

export interface AggregatedMetrics {
  totalDuration: number;
  avgLatency: number;
  avgProvingTime: number;
  minProvingTime: number;
  maxProvingTime: number;
  passRate: number;
  byCategory: Map<string, CategoryMetrics>;
}

export interface CategoryMetrics {
  passed: number;
  total: number;
  avgLatency: number;
}

export interface RunComparison {
  passRateDelta: number;
  latencyDelta: number;
  provingTimeDelta: number;
  newFailures: string[];
  fixedFailures: string[];
}

export class MetricsAggregator {
  /**
   * Compute aggregate metrics across all results in a single run.
   */
  aggregateResults(results: TestResult[]): AggregatedMetrics {
    if (results.length === 0) {
      return {
        totalDuration: 0,
        avgLatency: 0,
        avgProvingTime: 0,
        minProvingTime: 0,
        maxProvingTime: 0,
        passRate: 0,
        byCategory: new Map(),
      };
    }

    // Total wall-clock duration (sum of individual durations)
    const totalDuration = results.reduce((s, r) => s + r.duration, 0);

    // Latency (all results that completed)
    const latencies = results.filter((r) => r.duration > 0).map((r) => r.duration);
    const avgLatency =
      latencies.length > 0
        ? latencies.reduce((s, d) => s + d, 0) / latencies.length
        : 0;

    // Proving times
    const provingTimes = results
      .filter((r) => r.provingDuration !== undefined && r.provingDuration > 0)
      .map((r) => r.provingDuration!);

    const avgProvingTime =
      provingTimes.length > 0
        ? provingTimes.reduce((s, d) => s + d, 0) / provingTimes.length
        : 0;
    const minProvingTime = provingTimes.length > 0 ? Math.min(...provingTimes) : 0;
    const maxProvingTime = provingTimes.length > 0 ? Math.max(...provingTimes) : 0;

    // Pass rate
    const passed = results.filter((r) => r.status === 'pass').length;
    const passRate = passed / results.length;

    // Per-category breakdown
    const byCategory = this.buildCategoryMap(results);

    return {
      totalDuration,
      avgLatency,
      avgProvingTime,
      minProvingTime,
      maxProvingTime,
      passRate,
      byCategory,
    };
  }

  /**
   * Compare two consecutive run summaries and surface the deltas.
   */
  compareToPrevious(current: TestRunSummary, previous: TestRunSummary): RunComparison {
    const currentPassRate =
      current.totalScenarios > 0 ? current.passed / current.totalScenarios : 0;
    const previousPassRate =
      previous.totalScenarios > 0 ? previous.passed / previous.totalScenarios : 0;

    const passRateDelta = currentPassRate - previousPassRate;
    const latencyDelta = current.avgLatency - previous.avgLatency;
    const provingTimeDelta = current.avgProvingTime - previous.avgProvingTime;

    // Failures that are new (present now, not before)
    const currentFailedIds = new Set(
      current.results
        .filter((r) => r.status === 'fail' || r.status === 'error')
        .map((r) => r.scenarioId),
    );
    const previousFailedIds = new Set(
      previous.results
        .filter((r) => r.status === 'fail' || r.status === 'error')
        .map((r) => r.scenarioId),
    );

    const newFailures = [...currentFailedIds].filter((id) => !previousFailedIds.has(id));
    const fixedFailures = [...previousFailedIds].filter((id) => !currentFailedIds.has(id));

    return {
      passRateDelta,
      latencyDelta,
      provingTimeDelta,
      newFailures,
      fixedFailures,
    };
  }

  // -------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------

  private buildCategoryMap(results: TestResult[]): Map<string, CategoryMetrics> {
    const groups = new Map<string, TestResult[]>();

    for (const r of results) {
      const category =
        (r.metadata?.category as string) ?? this.inferCategory(r.scenarioId);
      const list = groups.get(category) ?? [];
      list.push(r);
      groups.set(category, list);
    }

    const categoryMap = new Map<string, CategoryMetrics>();

    for (const [category, group] of groups) {
      const passed = group.filter((r) => r.status === 'pass').length;
      const latencies = group.filter((r) => r.duration > 0).map((r) => r.duration);
      const avgLatency =
        latencies.length > 0
          ? latencies.reduce((s, d) => s + d, 0) / latencies.length
          : 0;

      categoryMap.set(category, { passed, total: group.length, avgLatency });
    }

    return categoryMap;
  }

  private inferCategory(scenarioId: string): string {
    const id = scenarioId.toLowerCase();
    if (id.includes('faucet')) return 'faucet';
    if (id.includes('send') || id.includes('receive')) return 'send-receive';
    if (id.includes('stuck')) return 'stuck-notes';
    if (id.includes('ntl') || id.includes('missing-note')) return 'ntl';
    if (id.includes('cross-wallet') || id.includes('multihop')) return 'cross-wallet';
    if (id.includes('resync') || id.includes('reconnect')) return 'resync';
    if (id.includes('note') || id.includes('consumption')) return 'note-consumption';
    if (id.includes('fail')) return 'failed-tx';
    if (id.includes('concurrent')) return 'concurrent';
    if (id.includes('network') || id.includes('switch')) return 'network-switch';
    if (id.includes('prov')) return 'proving';
    return 'edge-case';
  }
}
