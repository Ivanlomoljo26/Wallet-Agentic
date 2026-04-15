// ============================================================
// Wallet Agentic - Failure Store
// Persists and analyzes failure patterns for learning
// ============================================================

import { DataStore, FailurePattern, TestResult } from '../core/types.js';
import { createHash } from 'crypto';

export class FailureStore {
  constructor(private store: DataStore) {}

  /**
   * Record a failure from a test result. If a matching pattern already
   * exists the counter is incremented; otherwise a new pattern is created.
   */
  recordFailure(result: TestResult): void {
    if (result.status !== 'fail' && result.status !== 'error') {
      return;
    }

    const errorMessage = result.error ?? 'Unknown error';
    const patternHash = this.hashPattern(result.scenarioId, errorMessage);
    const existingPatterns = this.store.getFailurePatterns(result.scenarioId);
    const existing = existingPatterns.find((p) => p.patternHash === patternHash);

    if (existing) {
      const updated: FailurePattern = {
        ...existing,
        count: existing.count + 1,
        lastSeen: new Date(),
        resolved: false, // re-opened if it was previously resolved
      };
      this.store.saveFailurePattern(updated);
    } else {
      const pattern: FailurePattern = {
        patternHash,
        errorMessage,
        scenarioId: result.scenarioId,
        count: 1,
        firstSeen: new Date(),
        lastSeen: new Date(),
        resolved: false,
      };
      this.store.saveFailurePattern(pattern);
    }
  }

  /**
   * Return failure patterns that have occurred at least `minCount` times.
   * Defaults to 2 so only genuinely recurring patterns are surfaced.
   */
  getRecurringFailures(minCount: number = 2): FailurePattern[] {
    const allPatterns = this.store.getFailurePatterns();
    return allPatterns
      .filter((p) => !p.resolved && p.count >= minCount)
      .sort((a, b) => b.count - a.count);
  }

  /**
   * Return failure patterns whose last occurrence was within the given
   * number of hours (defaults to 24).
   */
  getRecentFailures(hours: number = 24): FailurePattern[] {
    const cutoff = Date.now() - hours * 60 * 60 * 1000;
    const allPatterns = this.store.getFailurePatterns();
    return allPatterns
      .filter((p) => !p.resolved && p.lastSeen.getTime() >= cutoff)
      .sort((a, b) => b.lastSeen.getTime() - a.lastSeen.getTime());
  }

  /**
   * Mark a failure pattern as resolved so it no longer shows up in
   * recurring / recent queries (unless it re-occurs).
   */
  markResolved(patternHash: string): void {
    const allPatterns = this.store.getFailurePatterns();
    const pattern = allPatterns.find((p) => p.patternHash === patternHash);
    if (pattern) {
      this.store.saveFailurePattern({ ...pattern, resolved: true });
    }
  }

  /**
   * Check whether the error in a test result matches a known (unresolved)
   * failure pattern.
   */
  isKnownFailure(result: TestResult): boolean {
    if (!result.error) {
      return false;
    }
    const patternHash = this.hashPattern(result.scenarioId, result.error);
    const patterns = this.store.getFailurePatterns(result.scenarioId);
    return patterns.some((p) => p.patternHash === patternHash && !p.resolved);
  }

  // -------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------

  /**
   * Normalize the error message and produce a stable SHA-256 hash that
   * groups equivalent failures together regardless of minor textual
   * differences such as timestamps, memory addresses, or line numbers.
   */
  private hashPattern(scenarioId: string, errorMessage: string): string {
    const normalized = errorMessage
      .replace(/0x[0-9a-fA-F]+/g, '<hex>')       // hex addresses / ids
      .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}[.\dZ]*/g, '<timestamp>')
      .replace(/\d+\.\d+\.\d+\.\d+(:\d+)?/g, '<ip>')  // IP addresses
      .replace(/:\d+:\d+/g, ':<line>:<col>')     // file positions
      .replace(/after \d+m?s/gi, 'after <duration>') // timeout durations
      .replace(/\s+/g, ' ')                       // collapse whitespace
      .trim()
      .toLowerCase();

    return createHash('sha256')
      .update(`${scenarioId}::${normalized}`)
      .digest('hex')
      .slice(0, 16); // 16 hex chars is plenty for dedup
  }
}
