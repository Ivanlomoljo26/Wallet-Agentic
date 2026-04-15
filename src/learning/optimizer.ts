// ============================================================
// Wallet Agentic - Test Optimizer
// Optimizes test execution order based on historical data
// ============================================================

import { DataStore, TestScenario } from '../core/types.js';

/** Number of consecutive passes before a non-critical scenario can be skipped. */
const SKIP_THRESHOLD = 10;

/** Categories considered critical and never skippable. */
const CRITICAL_CATEGORIES = new Set(['faucet', 'send-receive', 'proving']);

export class TestOptimizer {
  constructor(private store: DataStore) {}

  /**
   * Reorder scenarios so the most valuable ones run first:
   *  1. Higher recent failure rate  (catch regressions early)
   *  2. Longer time since last run  (avoid coverage gaps)
   *  3. Dependency ordering          (prerequisites before dependents)
   */
  prioritizeScenarios(scenarios: TestScenario[]): TestScenario[] {
    // Build a score for each scenario
    const scored = scenarios.map((scenario) => {
      const history = this.store.getScenarioHistory(scenario.id, 20);
      const recentFailureRate = this.computeFailureRate(history.map((h) => h.status));
      const lastRunTimestamp = history.length > 0 ? history[0].timestamp.getTime() : 0;
      const timeSinceLastRun = lastRunTimestamp > 0 ? Date.now() - lastRunTimestamp : Infinity;

      return { scenario, recentFailureRate, timeSinceLastRun };
    });

    // Sort: highest failure rate first, then longest gap, then alphabetical for stability
    scored.sort((a, b) => {
      if (b.recentFailureRate !== a.recentFailureRate) {
        return b.recentFailureRate - a.recentFailureRate;
      }
      if (b.timeSinceLastRun !== a.timeSinceLastRun) {
        return b.timeSinceLastRun - a.timeSinceLastRun;
      }
      return a.scenario.id.localeCompare(b.scenario.id);
    });

    // Now enforce dependency ordering via a topological adjustment
    return this.topologicalSort(scored.map((s) => s.scenario));
  }

  /**
   * Decide whether a scenario can safely be skipped this run.
   * A scenario is skippable when it:
   *  - is NOT in a critical category, AND
   *  - has passed at least SKIP_THRESHOLD times in a row
   */
  shouldSkip(scenarioId: string): boolean {
    const history = this.store.getScenarioHistory(scenarioId, SKIP_THRESHOLD);
    if (history.length < SKIP_THRESHOLD) {
      return false; // not enough data to be confident
    }

    // Check if every recent run passed
    const allPassed = history.every((r) => r.status === 'pass');
    if (!allPassed) {
      return false;
    }

    // Never skip critical categories — we need the scenario's category,
    // but history only gives us TestResults which lack category.  Fall
    // back to a heuristic: if the scenario ID contains a critical keyword,
    // keep it.
    for (const keyword of CRITICAL_CATEGORIES) {
      if (scenarioId.toLowerCase().includes(keyword)) {
        return false;
      }
    }

    return true;
  }

  /**
   * Recommend a concurrency level based on historical execution times.
   * Shorter average durations -> higher concurrency.
   */
  getRecommendedConcurrency(scenarios: TestScenario[]): number {
    if (scenarios.length === 0) return 1;

    const durations: number[] = [];
    for (const scenario of scenarios) {
      const history = this.store.getScenarioHistory(scenario.id, 5);
      for (const result of history) {
        if (result.duration > 0) {
          durations.push(result.duration);
        }
      }
    }

    if (durations.length === 0) {
      // No historical data — conservative default
      return 2;
    }

    const avgDuration = durations.reduce((s, d) => s + d, 0) / durations.length;

    // Heuristic:
    //   avg < 2s   -> 6 parallel
    //   avg < 5s   -> 4 parallel
    //   avg < 15s  -> 3 parallel
    //   avg < 30s  -> 2 parallel
    //   avg >= 30s -> 1 (sequential)
    if (avgDuration < 2_000) return 6;
    if (avgDuration < 5_000) return 4;
    if (avgDuration < 15_000) return 3;
    if (avgDuration < 30_000) return 2;
    return 1;
  }

  // -------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------

  /** Compute a simple failure rate from a list of statuses. */
  private computeFailureRate(statuses: string[]): number {
    if (statuses.length === 0) return 0;
    const failures = statuses.filter((s) => s === 'fail' || s === 'error').length;
    return failures / statuses.length;
  }

  /**
   * Perform a stable topological sort that respects the dependencies
   * declared on each scenario while preserving the existing order as
   * much as possible.
   */
  private topologicalSort(scenarios: TestScenario[]): TestScenario[] {
    const idToScenario = new Map(scenarios.map((s) => [s.id, s]));
    const visited = new Set<string>();
    const result: TestScenario[] = [];

    const visit = (id: string) => {
      if (visited.has(id)) return;
      visited.add(id);
      const scenario = idToScenario.get(id);
      if (!scenario) return;

      for (const depId of scenario.dependencies) {
        visit(depId);
      }
      result.push(scenario);
    };

    for (const scenario of scenarios) {
      visit(scenario.id);
    }

    return result;
  }
}
