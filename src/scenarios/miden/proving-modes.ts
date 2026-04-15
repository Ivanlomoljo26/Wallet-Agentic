import { BaseScenario } from '../base.js';
import {
  TestContext,
  TestResult,
  TestCategory,
  ValidationResult,
  ProvingMode,
} from '../../core/types.js';

/**
 * Scenario: Compare local vs delegated proving.
 *
 * Steps:
 *  1. Run a standard send transaction with local proving — measure proving time
 *  2. Run the same transaction with delegated proving — measure proving time
 *  3. Validate: both produce valid proofs
 *  4. Compare proving times and proof sizes
 */
export class ProvingModesScenario extends BaseScenario {
  id = 'miden-proving-modes';
  name = 'Local vs Delegated Proving';
  category: TestCategory = 'proving';
  description =
    'Compare local and delegated ZK proving for the same transaction type';
  dependencies = [];

  async run(ctx: TestContext): Promise<TestResult> {
    const { midenClient, config } = ctx;
    const validations: ValidationResult[] = [];

    const provingResults: Record<
      string,
      { duration: number; proofSize: number; verified: boolean }
    > = {};

    const modes: ProvingMode[] = ['local', 'delegated'];
    const dummyTxId = `proving-test-${Date.now().toString(36)}`;

    for (const mode of modes) {
      // Test proving simulation for each mode
      const provingDetail = await midenClient.proveTransaction(dummyTxId, mode);

      provingResults[mode] = {
        duration: provingDetail.provingDuration,
        proofSize: provingDetail.proofSize,
        verified: provingDetail.verified,
      };

      validations.push(
        this.validateTrue(
          `${mode} proving: proof verified`,
          provingDetail.verified,
          'true',
          String(provingDetail.verified),
        ),
      );

      validations.push(
        this.validateNumericRange(
          `${mode} proving: duration within threshold`,
          provingDetail.provingDuration,
          0,
          config.thresholds.provingTimeoutMs,
          'warning',
        ),
      );

      validations.push(
        this.validateTrue(
          `${mode} proving: non-zero proof size`,
          provingDetail.proofSize > 0,
          '> 0',
          String(provingDetail.proofSize),
        ),
      );
    }

    // Compare the two modes
    const localResult = provingResults['local'];
    const delegatedResult = provingResults['delegated'];

    if (localResult && delegatedResult) {
      const speedup = localResult.duration / delegatedResult.duration;
      validations.push(
        this.validateTrue(
          'delegated proving faster than local',
          delegatedResult.duration <= localResult.duration,
          'delegated <= local',
          `local=${localResult.duration}ms, delegated=${delegatedResult.duration}ms, ratio=${speedup.toFixed(2)}`,
          'info',
        ),
      );
    }

    const allPassed = validations.every((v) => v.passed || v.severity !== 'critical');
    const provingDuration = localResult?.duration ?? delegatedResult?.duration ?? 0;

    const result: Partial<TestResult> = {
      provingDuration,
      validations,
      metadata: {
        localProvingMs: localResult?.duration ?? null,
        delegatedProvingMs: delegatedResult?.duration ?? null,
        localProofSize: localResult?.proofSize ?? null,
        delegatedProofSize: delegatedResult?.proofSize ?? null,
      },
    };

    if (!allPassed) {
      const failed = validations.filter((v) => !v.passed).map((v) => v.check).join(', ');
      return this.failResult(`Validation failed: ${failed}`, validations, result);
    }

    return this.passResult(result);
  }
}
