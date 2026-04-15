// ============================================================
// Wallet Agentic - Threshold-Based Latency Validation
// Validates timing metrics against configured thresholds
// ============================================================

import { ValidationResult } from '../core/types.js';

export interface LatencyThresholds {
  txLatencyMs: number;
  noteConsumptionTimeoutMs: number;
  provingTimeoutMs: number;
}

export class LatencyValidator {
  constructor(private thresholds: LatencyThresholds) {}

  /**
   * Validate that a transaction's end-to-end latency is within threshold.
   */
  validateTransactionLatency(latencyMs: number): ValidationResult {
    const passed = latencyMs <= this.thresholds.txLatencyMs;
    return {
      check: 'transaction_latency_threshold',
      passed,
      expected: `<= ${this.thresholds.txLatencyMs}ms`,
      actual: `${latencyMs}ms`,
      severity: passed ? 'info' : 'warning',
    };
  }

  /**
   * Validate that note consumption completed within threshold.
   */
  validateNoteConsumption(consumptionMs: number): ValidationResult {
    const passed = consumptionMs <= this.thresholds.noteConsumptionTimeoutMs;
    return {
      check: 'note_consumption_threshold',
      passed,
      expected: `<= ${this.thresholds.noteConsumptionTimeoutMs}ms`,
      actual: `${consumptionMs}ms`,
      severity: passed ? 'info' : 'warning',
    };
  }

  /**
   * Validate that proof generation completed within threshold.
   */
  validateProvingTime(provingMs: number): ValidationResult {
    const passed = provingMs <= this.thresholds.provingTimeoutMs;
    return {
      check: 'proving_time_threshold',
      passed,
      expected: `<= ${this.thresholds.provingTimeoutMs}ms`,
      actual: `${provingMs}ms`,
      severity: passed ? 'info' : 'warning',
    };
  }
}
