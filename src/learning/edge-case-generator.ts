// ============================================================
// Wallet Agentic - Edge Case Generator
// Generates new test variations based on failure patterns
// ============================================================

import { FailurePattern, EdgeCaseScenario, TestResult } from '../core/types.js';

/**
 * Recognised error categories and the keywords that identify them.
 */
const ERROR_CATEGORIES = {
  insufficientBalance: ['insufficient balance', 'not enough funds', 'balance too low', 'underflow'],
  timeout: ['timeout', 'timed out', 'deadline exceeded'],
  noteConsumption: ['note consumption', 'note not consumed', 'note stuck', 'consume failed'],
  nonce: ['nonce', 'nonce conflict', 'invalid nonce', 'stale nonce'],
  proving: ['proving', 'proof generation', 'prover', 'proof verification'],
  network: ['connection', 'network', 'rpc', 'unreachable', 'econnrefused'],
} as const;

type ErrorCategory = keyof typeof ERROR_CATEGORIES;

export class EdgeCaseGenerator {
  /**
   * Analyze failure patterns and generate new test scenarios that target
   * the root causes. Each recognised error category maps to a set of
   * boundary-pushing scenarios.
   */
  generateFromFailures(failures: FailurePattern[]): EdgeCaseScenario[] {
    const categoryMap = this.analyzeErrorPatterns(failures);
    const scenarios: EdgeCaseScenario[] = [];

    for (const [, edgeCases] of categoryMap) {
      scenarios.push(...edgeCases);
    }

    return scenarios;
  }

  /**
   * Inspect raw test results for borderline metrics (very fast / slow
   * proving, near-zero balances, etc.) and create scenarios that push
   * those boundaries further.
   */
  generateFromResults(results: TestResult[]): EdgeCaseScenario[] {
    const scenarios: EdgeCaseScenario[] = [];

    // --- Proving-time outliers ---
    const provingTimes = results
      .filter((r) => r.provingDuration !== undefined && r.provingDuration > 0)
      .map((r) => ({ scenarioId: r.scenarioId, duration: r.provingDuration! }));

    if (provingTimes.length > 0) {
      const sorted = [...provingTimes].sort((a, b) => a.duration - b.duration);
      const fastest = sorted[0];
      const slowest = sorted[sorted.length - 1];
      const mean = provingTimes.reduce((s, v) => s + v.duration, 0) / provingTimes.length;

      // If the slowest is more than 2x the mean, stress it further
      if (slowest.duration > mean * 2) {
        scenarios.push({
          baseScenarioId: slowest.scenarioId,
          variation: 'extended-proving-stress',
          parameters: {
            reason: 'Slowest proving time was >2x average',
            originalDuration: slowest.duration,
            meanDuration: mean,
            stressMultiplier: 2,
          },
        });
      }

      // Generate a rapid-succession proving scenario based on the fastest
      scenarios.push({
        baseScenarioId: fastest.scenarioId,
        variation: 'rapid-fire-proving',
        parameters: {
          reason: 'Test proving under rapid successive invocations',
          originalDuration: fastest.duration,
          rapidCount: 5,
        },
      });
    }

    // --- Near-zero / borderline balances ---
    const balanceResults = results.filter(
      (r) => r.balanceAfter !== undefined && r.balanceAfter !== null,
    );

    for (const result of balanceResults) {
      const balanceAfter = BigInt(result.balanceAfter!);
      if (balanceAfter >= 0n && balanceAfter <= 100n) {
        scenarios.push({
          baseScenarioId: result.scenarioId,
          variation: 'near-zero-balance',
          parameters: {
            reason: 'Balance dropped to near-zero after transaction',
            balanceAfter: result.balanceAfter,
            testAmount: 1, // try sending 1 unit
          },
        });
      }
    }

    // --- Latency outliers ---
    const durations = results
      .filter((r) => r.duration > 0)
      .map((r) => ({ scenarioId: r.scenarioId, duration: r.duration }));

    if (durations.length >= 3) {
      const sorted = [...durations].sort((a, b) => a.duration - b.duration);
      const p95Index = Math.floor(sorted.length * 0.95);
      const p95 = sorted[p95Index];

      if (p95) {
        scenarios.push({
          baseScenarioId: p95.scenarioId,
          variation: 'latency-boundary',
          parameters: {
            reason: 'Scenario at 95th-percentile latency — push timeout boundary',
            observedLatency: p95.duration,
            reducedTimeout: Math.round(p95.duration * 1.1), // only 10% headroom
          },
        });
      }
    }

    return scenarios;
  }

  // -------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------

  /**
   * Classify each failure into an error category and produce a map of
   * category -> generated edge case scenarios.
   */
  private analyzeErrorPatterns(failures: FailurePattern[]): Map<string, EdgeCaseScenario[]> {
    const categoryMap = new Map<string, EdgeCaseScenario[]>();

    for (const failure of failures) {
      const category = this.classifyError(failure.errorMessage);
      if (!category) continue;

      const existing = categoryMap.get(category) ?? [];
      const newScenarios = this.scenariosForCategory(category, failure);

      // Avoid duplicating variations for the same base scenario
      for (const scenario of newScenarios) {
        const isDuplicate = existing.some(
          (e) =>
            e.baseScenarioId === scenario.baseScenarioId &&
            e.variation === scenario.variation,
        );
        if (!isDuplicate) {
          existing.push(scenario);
        }
      }

      categoryMap.set(category, existing);
    }

    return categoryMap;
  }

  /**
   * Match an error message against known categories.
   */
  private classifyError(errorMessage: string): ErrorCategory | null {
    const lower = errorMessage.toLowerCase();
    for (const [category, keywords] of Object.entries(ERROR_CATEGORIES)) {
      if (keywords.some((kw) => lower.includes(kw))) {
        return category as ErrorCategory;
      }
    }
    return null;
  }

  /**
   * For a given error category, return a list of edge-case scenarios
   * designed to stress that specific area.
   */
  private scenariosForCategory(
    category: ErrorCategory,
    failure: FailurePattern,
  ): EdgeCaseScenario[] {
    const base = failure.scenarioId;

    switch (category) {
      case 'insufficientBalance':
        return [
          {
            baseScenarioId: base,
            variation: 'exact-balance-send',
            parameters: {
              reason: 'Send the exact account balance (zero remainder)',
              sendPercentage: 100,
            },
          },
          {
            baseScenarioId: base,
            variation: 'one-unit-over-balance',
            parameters: {
              reason: 'Attempt to send 1 unit more than available',
              overageUnits: 1,
            },
          },
          {
            baseScenarioId: base,
            variation: 'near-dust-amount',
            parameters: {
              reason: 'Send the smallest possible amount',
              sendAmount: 1,
            },
          },
        ];

      case 'timeout':
        return [
          {
            baseScenarioId: base,
            variation: 'rapid-fire-transactions',
            parameters: {
              reason: 'Submit multiple transactions in quick succession',
              transactionCount: 5,
              delayBetweenMs: 100,
            },
          },
          {
            baseScenarioId: base,
            variation: 'extended-timeout',
            parameters: {
              reason: 'Retry with a longer timeout to see if it eventually succeeds',
              timeoutMultiplier: 3,
            },
          },
        ];

      case 'noteConsumption':
        return [
          {
            baseScenarioId: base,
            variation: 'multi-note-consume',
            parameters: {
              reason: 'Consume multiple notes in a single transaction',
              noteCount: 3,
            },
          },
          {
            baseScenarioId: base,
            variation: 'consume-then-send',
            parameters: {
              reason: 'Consume a note and immediately send funds before sync',
              skipSync: true,
            },
          },
        ];

      case 'nonce':
        return [
          {
            baseScenarioId: base,
            variation: 'parallel-sends-same-account',
            parameters: {
              reason: 'Fire parallel transactions from the same account',
              parallelCount: 3,
            },
          },
          {
            baseScenarioId: base,
            variation: 'stale-state-send',
            parameters: {
              reason: 'Send without syncing state first',
              skipSync: true,
            },
          },
        ];

      case 'proving':
        return [
          {
            baseScenarioId: base,
            variation: 'large-asset-list',
            parameters: {
              reason: 'Prove a transaction with many distinct assets',
              assetCount: 10,
            },
          },
          {
            baseScenarioId: base,
            variation: 'back-to-back-proofs',
            parameters: {
              reason: 'Request proofs back-to-back without delay',
              proofCount: 3,
              delayBetweenMs: 0,
            },
          },
        ];

      case 'network':
        return [
          {
            baseScenarioId: base,
            variation: 'retry-after-disconnect',
            parameters: {
              reason: 'Retry the scenario after a simulated disconnect',
              retryCount: 3,
              retryDelayMs: 2000,
            },
          },
        ];
    }
  }
}
