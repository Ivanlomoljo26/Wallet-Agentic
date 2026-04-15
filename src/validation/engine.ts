// ============================================================
// Wallet Agentic - Unified Validation Engine
// Runs all validation rules against scenario results and
// returns findings sorted by severity.
//
// Each rule implements the ValidationRule interface. The engine
// collects all findings and applies them post-run for anomaly
// detection, stuck note alerts, and regression tracking.
// ============================================================

import {
  DataStore,
  TestResult,
  TestRunSummary,
  AnomalyReport,
  MidenClient,
  TrackedNote,
  NTLDeliveryResult,
  NoteStatus,
} from '../core/types.js';

// --- Finding types ---

export type FindingSeverity = 'critical' | 'high' | 'medium' | 'low';

export interface Finding {
  rule: string;
  severity: FindingSeverity;
  message: string;
  context: Record<string, unknown>;
  remediation?: string;
  scenarioId?: string;
}

// --- Validation context ---

export interface ValidationContext {
  runSummary: TestRunSummary;
  results: TestResult[];
  store: DataStore;
  trackedNotes?: Map<string, TrackedNote>;
  ntlDeliveryResults?: Map<string, NTLDeliveryResult>;
  stuckNoteThresholdMs: number;
  provingBaselineLookbackDays: number;
}

// --- Rule interface ---

interface ValidationRule {
  name: string;
  severity: FindingSeverity;
  validate(ctx: ValidationContext): Finding[];
}

// --- Rules ---

class StuckNoteRule implements ValidationRule {
  name = 'stuck_note_consuming_stage';
  severity: FindingSeverity = 'high';

  validate(ctx: ValidationContext): Finding[] {
    const findings: Finding[] = [];

    if (!ctx.trackedNotes) return findings;

    for (const [noteId, tracked] of ctx.trackedNotes) {
      if (tracked.currentStatus === 'processing') {
        const processingStart = tracked.stateHistory.find(
          (t) => t.toState === 'processing',
        );
        if (processingStart) {
          const elapsed = Date.now() - processingStart.timestamp;
          if (elapsed > ctx.stuckNoteThresholdMs) {
            findings.push({
              rule: this.name,
              severity: 'high',
              message:
                `Note ${noteId} stuck in consuming stage (Processing) ` +
                `for ${(elapsed / 1000).toFixed(0)}s ` +
                `(threshold: ${(ctx.stuckNoteThresholdMs / 1000).toFixed(0)}s). ` +
                `The consuming transaction may have failed silently.`,
              context: {
                noteId,
                processingDurationMs: elapsed,
                threshold: ctx.stuckNoteThresholdMs,
                createdByTx: tracked.createdByTx,
                scenarioId: tracked.scenarioId,
              },
              remediation:
                'Check node logs for the consuming transaction. ' +
                'Verify the transaction was not rejected. ' +
                'If confirmed stuck, the note may need to be re-consumed.',
              scenarioId: tracked.scenarioId,
            });
          }
        }
      }

      if (tracked.currentStatus === 'invalid') {
        findings.push({
          rule: this.name,
          severity: 'critical',
          message:
            `Note ${noteId} entered Invalid state — ` +
            `this indicates a corrupted or orphaned note.`,
          context: {
            noteId,
            stateHistory: tracked.stateHistory,
            createdByTx: tracked.createdByTx,
          },
          remediation:
            'Investigate the note creation transaction for correctness. ' +
            'Check if the note script or metadata was malformed.',
          scenarioId: tracked.scenarioId,
        });
      }
    }

    return findings;
  }
}

class MissingNoteRule implements ValidationRule {
  name = 'missing_note_ntl_failure';
  severity: FindingSeverity = 'critical';

  validate(ctx: ValidationContext): Finding[] {
    const findings: Finding[] = [];

    if (!ctx.ntlDeliveryResults) return findings;

    for (const [noteId, delivery] of ctx.ntlDeliveryResults) {
      if (!delivery.delivered) {
        findings.push({
          rule: this.name,
          severity: 'critical',
          message:
            `Note ${noteId} is confirmed on-chain but was NOT discovered ` +
            `by the recipient after ${delivery.syncAttempts} sync attempts. ` +
            `Failure type: ${delivery.failureType}. ` +
            `Funds may be inaccessible.`,
          context: {
            noteId,
            failureType: delivery.failureType,
            syncAttempts: delivery.syncAttempts,
            details: delivery.details,
          },
          remediation:
            'Investigate NTL infrastructure. ' +
            'Verify the note metadata was propagated correctly. ' +
            'Check if recipient can manually import note data.',
        });
      }
    }

    return findings;
  }
}

class ProvingRegressionRule implements ValidationRule {
  name = 'proving_time_regression';
  severity: FindingSeverity = 'medium';
  private regressionThreshold = 2.0; // 2x baseline

  validate(ctx: ValidationContext): Finding[] {
    const findings: Finding[] = [];

    const provingResults = ctx.results.filter(
      (r) => r.provingDuration != null && r.provingDuration > 0,
    );

    if (provingResults.length === 0) return findings;

    // Get historical proving baseline
    const history = ctx.store.getGasHistory(50);
    if (history.length < 5) return findings; // Not enough baseline

    const historicalTimes = history.map((h) => h.provingTime);
    const mean =
      historicalTimes.reduce((s, v) => s + v, 0) / historicalTimes.length;

    if (mean === 0) return findings;

    // Check current run's proving times
    const currentTimes = provingResults.map((r) => r.provingDuration!);
    const sorted = [...currentTimes].sort((a, b) => a - b);
    const p95Index = Math.floor(sorted.length * 0.95);
    const currentP95 = sorted[Math.min(p95Index, sorted.length - 1)];

    if (currentP95 > mean * this.regressionThreshold) {
      findings.push({
        rule: this.name,
        severity: 'medium',
        message:
          `Proving time regression detected. ` +
          `Current P95: ${currentP95.toFixed(0)}ms. ` +
          `Historical average: ${mean.toFixed(0)}ms. ` +
          `Ratio: ${(currentP95 / mean).toFixed(1)}x`,
        context: {
          currentP95,
          historicalMean: mean,
          ratio: currentP95 / mean,
          sampleCount: currentTimes.length,
          baselineCount: historicalTimes.length,
        },
        remediation:
          'Review proving workload. If using local proving, check CPU/memory. ' +
          'For delegated proving, verify the proving service health and load.',
      });
    }

    return findings;
  }
}

class BalanceConsistencyRule implements ValidationRule {
  name = 'balance_consistency';
  severity: FindingSeverity = 'critical';

  validate(ctx: ValidationContext): Finding[] {
    const findings: Finding[] = [];

    for (const result of ctx.results) {
      if (result.status === 'skip') continue;

      // Check if balance before/after are available
      const before = result.balanceBefore;
      const after = result.balanceAfter;

      if (before == null || after == null) continue;

      // For failed transactions, balance should not change
      if (result.scenarioId.includes('failed')) {
        if (before !== after) {
          findings.push({
            rule: this.name,
            severity: 'critical',
            message:
              `Balance changed during failed transaction scenario "${result.scenarioName}". ` +
              `Before: ${before}, After: ${after}. ` +
              `Failed transactions must not alter account state.`,
            context: {
              scenarioId: result.scenarioId,
              balanceBefore: before,
              balanceAfter: after,
            },
            scenarioId: result.scenarioId,
          });
        }
      }
    }

    return findings;
  }
}

class NodeSyncLagRule implements ValidationRule {
  name = 'node_sync_lag';
  severity: FindingSeverity = 'medium';

  validate(ctx: ValidationContext): Finding[] {
    const findings: Finding[] = [];

    // Check for scenarios that timed out (likely due to sync lag)
    const timeoutResults = ctx.results.filter(
      (r) =>
        r.status === 'error' &&
        r.error &&
        (r.error.toLowerCase().includes('timeout') ||
          r.error.toLowerCase().includes('timed out')),
    );

    if (timeoutResults.length >= 2) {
      findings.push({
        rule: this.name,
        severity: 'medium',
        message:
          `${timeoutResults.length} scenarios timed out in this run. ` +
          `This may indicate node sync lag or network connectivity issues. ` +
          `Affected: ${timeoutResults.map((r) => r.scenarioId).join(', ')}`,
        context: {
          timeoutCount: timeoutResults.length,
          affectedScenarios: timeoutResults.map((r) => r.scenarioId),
        },
        remediation:
          'Check Miden node health and sync status. ' +
          'Verify network connectivity and RPC endpoint responsiveness. ' +
          'Consider increasing timeout thresholds if the node is under load.',
      });
    }

    return findings;
  }
}

class FailureRateRule implements ValidationRule {
  name = 'high_failure_rate';
  severity: FindingSeverity = 'high';

  validate(ctx: ValidationContext): Finding[] {
    const findings: Finding[] = [];
    const { runSummary } = ctx;

    if (runSummary.totalScenarios === 0) return findings;

    const failureRate =
      (runSummary.failed + runSummary.errors) / runSummary.totalScenarios;

    if (failureRate > 0.5) {
      findings.push({
        rule: this.name,
        severity: 'high',
        message:
          `High failure rate: ${(failureRate * 100).toFixed(0)}% of scenarios failed. ` +
          `${runSummary.failed} failures + ${runSummary.errors} errors out of ${runSummary.totalScenarios} total.`,
        context: {
          failureRate,
          failed: runSummary.failed,
          errors: runSummary.errors,
          total: runSummary.totalScenarios,
        },
        remediation:
          'This failure rate suggests a systemic issue. ' +
          'Check if the Miden node is running, the faucet is accessible, ' +
          'and the test wallets have sufficient funds.',
      });
    }

    return findings;
  }
}

class ConcurrencyConflictRule implements ValidationRule {
  name = 'concurrency_conflict';
  severity: FindingSeverity = 'high';

  validate(ctx: ValidationContext): Finding[] {
    const findings: Finding[] = [];

    const concurrentResults = ctx.results.filter((r) =>
      r.scenarioId.includes('concurrent'),
    );

    for (const result of concurrentResults) {
      if (result.status !== 'pass') continue;

      // Check for nonce conflicts in metadata
      const errors = result.metadata?.errors as string[] | undefined;
      if (errors && errors.length > 0) {
        const nonceErrors = errors.filter(
          (e) =>
            e.toLowerCase().includes('nonce') ||
            e.toLowerCase().includes('conflict'),
        );

        if (nonceErrors.length > 0) {
          findings.push({
            rule: this.name,
            severity: 'high',
            message:
              `Nonce/state conflicts detected during concurrent transactions: ` +
              `${nonceErrors.length} conflict(s). ` +
              `This may indicate a race condition in the Miden client.`,
            context: {
              scenarioId: result.scenarioId,
              conflictErrors: nonceErrors,
              totalErrors: errors.length,
            },
            remediation:
              'Review Miden client nonce management for concurrent transactions. ' +
              'Consider implementing a transaction queue or nonce reservation.',
            scenarioId: result.scenarioId,
          });
        }
      }
    }

    return findings;
  }
}

// --- Engine ---

const SEVERITY_ORDER: Record<FindingSeverity, number> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
};

export class ValidationEngine {
  private rules: ValidationRule[] = [
    new StuckNoteRule(),
    new MissingNoteRule(),
    new ProvingRegressionRule(),
    new BalanceConsistencyRule(),
    new NodeSyncLagRule(),
    new FailureRateRule(),
    new ConcurrencyConflictRule(),
  ];

  /**
   * Run all validation rules against the given context.
   * Returns findings sorted by severity (critical first).
   */
  validate(ctx: ValidationContext): Finding[] {
    const findings: Finding[] = [];

    for (const rule of this.rules) {
      try {
        const ruleFindings = rule.validate(ctx);
        findings.push(...ruleFindings);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        findings.push({
          rule: rule.name,
          severity: 'low',
          message: `Validation rule "${rule.name}" threw: ${msg}`,
          context: { error: msg },
        });
      }
    }

    return findings.sort(
      (a, b) =>
        (SEVERITY_ORDER[b.severity] ?? 0) - (SEVERITY_ORDER[a.severity] ?? 0),
    );
  }

  /**
   * Convert findings to AnomalyReport format for compatibility
   * with the existing reporting pipeline.
   */
  findingsToAnomalies(findings: Finding[]): AnomalyReport[] {
    return findings.map((f) => ({
      type: this.mapRuleToAnomalyType(f.rule),
      severity: f.severity === 'critical' || f.severity === 'high' ? 'critical' : 'warning',
      description: f.message,
      scenarioId: f.scenarioId,
      recommendation: f.remediation ?? 'Investigate the finding.',
    }));
  }

  private mapRuleToAnomalyType(
    rule: string,
  ): AnomalyReport['type'] {
    if (rule.includes('stuck') || rule.includes('missing')) return 'note_stuck';
    if (rule.includes('proving')) return 'proving_time';
    if (rule.includes('balance') || rule.includes('failure_rate')) return 'failure_pattern';
    if (rule.includes('sync') || rule.includes('timeout')) return 'latency';
    if (rule.includes('regression') || rule.includes('concurrency')) return 'regression';
    return 'failure_pattern';
  }
}
