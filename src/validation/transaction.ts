// ============================================================
// Wallet Agentic - Transaction Result Validation
// Validates transaction tracking results against expectations
// ============================================================

import { TransactionTrackingResult, ValidationResult } from '../core/types.js';

export class TransactionValidator {
  /**
   * Assert that the transaction reached "confirmed" status.
   */
  validateCommitted(tracking: TransactionTrackingResult): ValidationResult {
    const passed = tracking.status === 'confirmed';
    return {
      check: 'tx_committed',
      passed,
      expected: 'confirmed',
      actual: tracking.status,
      severity: passed ? 'info' : 'critical',
    };
  }

  /**
   * Assert that transaction latency is within a threshold.
   */
  validateLatency(
    tracking: TransactionTrackingResult,
    thresholdMs: number,
  ): ValidationResult {
    const passed = tracking.latency <= thresholdMs;
    return {
      check: 'tx_latency',
      passed,
      expected: `<= ${thresholdMs}ms`,
      actual: `${tracking.latency}ms`,
      severity: passed ? 'info' : 'warning',
    };
  }

  /**
   * Assert that the expected number of notes were created.
   */
  validateNoteCreated(
    noteIds: string[],
    expectedCount: number,
  ): ValidationResult {
    const passed = noteIds.length === expectedCount;
    return {
      check: 'notes_created',
      passed,
      expected: `${expectedCount} note(s)`,
      actual: `${noteIds.length} note(s)`,
      severity: passed ? 'info' : 'critical',
    };
  }

  /**
   * Assert that proving time is within a threshold for the given mode.
   */
  validateProvingTime(
    provingDuration: number,
    thresholdMs: number,
    mode: string,
  ): ValidationResult {
    const passed = provingDuration <= thresholdMs;
    return {
      check: `proving_time_${mode}`,
      passed,
      expected: `<= ${thresholdMs}ms (${mode})`,
      actual: `${provingDuration}ms`,
      severity: passed ? 'info' : 'warning',
    };
  }
}
