// ============================================================
// Wallet Agentic - Statistical Anomaly Detection
// Compares current metrics against historical data
// ============================================================

import {
  DataStore,
  AnomalyReport,
  TestResult,
  TestRunSummary,
} from '../core/types.js';

/** Number of standard deviations from the mean to flag as anomalous. */
const DEFAULT_ANOMALY_THRESHOLD = 2;

export class AnomalyDetector {
  constructor(private store: DataStore) {}

  /**
   * Run all anomaly checks against the given test run summary.
   * Returns a (possibly empty) list of anomaly reports.
   */
  detectAnomalies(summary: TestRunSummary): AnomalyReport[] {
    const anomalies: AnomalyReport[] = [];

    anomalies.push(...this.checkLatencyAnomaly(summary.results));
    anomalies.push(...this.checkProvingTimeAnomaly(summary.results));
    anomalies.push(...this.checkFailurePatterns(summary.results));
    anomalies.push(...this.checkRegressions(summary.results));

    return anomalies;
  }

  // ----- Private anomaly checks -----

  /**
   * Flag any scenario whose transaction latency is anomalously high
   * compared to its own historical average.
   */
  private checkLatencyAnomaly(results: TestResult[]): AnomalyReport[] {
    const anomalies: AnomalyReport[] = [];

    for (const result of results) {
      if (result.status !== 'pass' && result.status !== 'fail') continue;

      const metrics = this.store.getMetricsForAnomaly(result.scenarioId);
      if (metrics.values.length < 3) continue; // not enough history

      if (this.isAnomaly(result.duration, metrics.mean, metrics.stdDev)) {
        anomalies.push({
          type: 'latency',
          severity: result.duration > metrics.mean + 3 * metrics.stdDev ? 'critical' : 'warning',
          description: `Latency anomaly in "${result.scenarioName}": ${result.duration}ms vs historical mean ${Math.round(metrics.mean)}ms (stddev ${Math.round(metrics.stdDev)}ms)`,
          scenarioId: result.scenarioId,
          currentValue: result.duration,
          historicalMean: metrics.mean,
          historicalStdDev: metrics.stdDev,
          recommendation: 'Investigate whether the Miden node or network conditions have degraded. Check if the scenario workload changed.',
        });
      }
    }

    return anomalies;
  }

  /**
   * Flag any scenario whose proving time is anomalously high.
   */
  private checkProvingTimeAnomaly(results: TestResult[]): AnomalyReport[] {
    const anomalies: AnomalyReport[] = [];

    for (const result of results) {
      if (result.provingDuration == null) continue;

      const history = this.store.getGasHistory(50);
      if (history.length < 3) continue;

      const values = history.map((h) => h.provingTime);
      const mean = values.reduce((s, v) => s + v, 0) / values.length;
      const stdDev = Math.sqrt(
        values.reduce((s, v) => s + (v - mean) ** 2, 0) / values.length,
      );

      if (this.isAnomaly(result.provingDuration, mean, stdDev)) {
        anomalies.push({
          type: 'proving_time',
          severity: result.provingDuration > mean + 3 * stdDev ? 'critical' : 'warning',
          description: `Proving time anomaly in "${result.scenarioName}": ${result.provingDuration}ms vs historical mean ${Math.round(mean)}ms`,
          scenarioId: result.scenarioId,
          currentValue: result.provingDuration,
          historicalMean: mean,
          historicalStdDev: stdDev,
          recommendation: 'Review proving workload. If using local proving, check CPU/memory. For delegated proving, verify the proving service health.',
        });
      }
    }

    return anomalies;
  }

  /**
   * Detect recurring failure patterns.
   * If the same scenario has failed repeatedly in recent history, flag it.
   */
  private checkFailurePatterns(results: TestResult[]): AnomalyReport[] {
    const anomalies: AnomalyReport[] = [];

    const failedResults = results.filter((r) => r.status === 'fail' || r.status === 'error');

    for (const result of failedResults) {
      const history = this.store.getScenarioHistory(result.scenarioId, 10);
      const recentFailures = history.filter(
        (h) => h.status === 'fail' || h.status === 'error',
      );

      // If more than half of recent runs have failed, this is a pattern.
      if (recentFailures.length >= 3) {
        anomalies.push({
          type: 'failure_pattern',
          severity: recentFailures.length >= 5 ? 'critical' : 'warning',
          description: `Recurring failure in "${result.scenarioName}": ${recentFailures.length} failures in last ${history.length} runs. Latest error: ${result.error ?? 'unknown'}`,
          scenarioId: result.scenarioId,
          currentValue: recentFailures.length,
          recommendation: 'This scenario has a persistent failure. Review the error pattern and check if a Miden protocol change or environment issue is the root cause.',
        });
      }
    }

    return anomalies;
  }

  /**
   * Check for regressions: scenarios that previously passed consistently
   * but are now failing.
   */
  private checkRegressions(results: TestResult[]): AnomalyReport[] {
    const anomalies: AnomalyReport[] = [];

    for (const result of results) {
      if (result.status !== 'fail' && result.status !== 'error') continue;

      const history = this.store.getScenarioHistory(result.scenarioId, 10);
      if (history.length < 5) continue;

      // Exclude the most recent result (current run) and check if all previous were passing.
      const previousRuns = history.slice(1);
      const previousPasses = previousRuns.filter((h) => h.status === 'pass');

      if (previousPasses.length === previousRuns.length) {
        anomalies.push({
          type: 'regression',
          severity: 'critical',
          description: `Regression detected in "${result.scenarioName}": previously passed ${previousRuns.length} consecutive runs but now ${result.status}. Error: ${result.error ?? 'unknown'}`,
          scenarioId: result.scenarioId,
          recommendation: 'This is a new failure in a previously stable scenario. Investigate recent changes to the Miden client, node configuration, or test environment.',
        });
      }
    }

    return anomalies;
  }

  // ----- Statistical helpers -----

  /**
   * Determine whether a value is anomalous given a historical mean and
   * standard deviation. A value is anomalous if it exceeds
   * `mean + threshold * stdDev`.
   */
  private isAnomaly(
    value: number,
    mean: number,
    stdDev: number,
    threshold: number = DEFAULT_ANOMALY_THRESHOLD,
  ): boolean {
    // Guard: if stdDev is effectively zero, any deviation is suspicious.
    if (stdDev < 1) {
      return Math.abs(value - mean) > mean * 0.5;
    }
    return value > mean + threshold * stdDev;
  }
}
