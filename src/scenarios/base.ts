// ============================================================
// Base Scenario - Abstract base class for all test scenarios
// ============================================================

import {
  TestScenario,
  TestContext,
  TestResult,
  TestCategory,
  ValidationResult,
} from '../core/types.js';

export abstract class BaseScenario implements TestScenario {
  abstract id: string;
  abstract name: string;
  abstract category: TestCategory;
  abstract description: string;
  requiresBrowser = false;
  dependencies: string[] = [];

  /** Subclasses implement this with the actual test logic. */
  abstract run(ctx: TestContext): Promise<TestResult>;

  /** Entry point called by the runner -- wraps run() with timing and error handling. */
  async execute(ctx: TestContext): Promise<TestResult> {
    const start = Date.now();
    try {
      const result = await this.run(ctx);
      result.duration = Date.now() - start;
      result.timestamp = new Date();
      return result;
    } catch (error: any) {
      return this.errorResult(error, Date.now() - start);
    }
  }

  // ------------------------------------------------------------------
  // Result helpers
  // ------------------------------------------------------------------

  protected passResult(partial: Partial<TestResult> = {}): TestResult {
    return {
      scenarioId: this.id,
      scenarioName: this.name,
      status: 'pass',
      duration: 0,
      validations: [],
      metadata: {},
      timestamp: new Date(),
      ...partial,
    };
  }

  protected failResult(
    message: string,
    validations: ValidationResult[],
    partial: Partial<TestResult> = {},
  ): TestResult {
    return {
      scenarioId: this.id,
      scenarioName: this.name,
      status: 'fail',
      duration: 0,
      error: message,
      validations,
      metadata: {},
      timestamp: new Date(),
      ...partial,
    };
  }

  protected errorResult(error: Error, duration: number): TestResult {
    return {
      scenarioId: this.id,
      scenarioName: this.name,
      status: 'error',
      duration,
      error: error.message,
      errorStack: error.stack,
      validations: [],
      metadata: {},
      timestamp: new Date(),
    };
  }

  protected skipResult(reason: string): TestResult {
    return {
      scenarioId: this.id,
      scenarioName: this.name,
      status: 'skip',
      duration: 0,
      error: reason,
      validations: [],
      metadata: {},
      timestamp: new Date(),
    };
  }

  // ------------------------------------------------------------------
  // Validation helper
  // ------------------------------------------------------------------

  protected validate(
    check: string,
    expected: string,
    actual: string,
    severity: 'critical' | 'warning' | 'info' = 'critical',
  ): ValidationResult {
    return {
      check,
      passed: expected === actual,
      expected,
      actual,
      severity,
    };
  }

  protected validateTrue(
    check: string,
    condition: boolean,
    expected: string,
    actual: string,
    severity: 'critical' | 'warning' | 'info' = 'critical',
  ): ValidationResult {
    return { check, passed: condition, expected, actual, severity };
  }

  protected validateNumericRange(
    check: string,
    value: number,
    min: number,
    max: number,
    severity: 'critical' | 'warning' | 'info' = 'warning',
  ): ValidationResult {
    return {
      check,
      passed: value >= min && value <= max,
      expected: `${min}–${max}`,
      actual: String(value),
      severity,
    };
  }

  /** Sleep for the given number of milliseconds. */
  protected sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
