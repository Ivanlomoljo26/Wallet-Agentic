// ============================================================
// Failed Transaction Scenario
// Intentional failure cases: insufficient balance, invalid account
// ============================================================

import {
  TestContext,
  TestResult,
  TestCategory,
  ValidationResult,
  MidenTransactionRequest,
} from '../../core/types.js';
import { BaseScenario } from '../base.js';

// 15 bytes but with invalid version bits and suffix constraints violated
const INVALID_ACCOUNT_ID = '0xDEADBEEFDEADBEEFDEADBEEFDEADBE';

export class FailedTransactionScenario extends BaseScenario {
  id = 'miden-failed-transaction';
  name = 'Failed Transaction Handling';
  category: TestCategory = 'failed-tx';
  description =
    'Sends intentionally invalid transactions (insufficient balance, invalid account) and verifies that errors are returned cleanly with no state changes.';

  async run(ctx: TestContext): Promise<TestResult> {
    const { midenClient, config } = ctx;
    const walletA = config.wallets.walletA;
    const walletB = config.wallets.walletB;
    const faucetId = config.miden.faucetAccountId;
    const validations: ValidationResult[] = [];

    // Record state before any attempts
    const balanceBefore = await midenClient.getAccountBalance(walletA, faucetId);
    const accountInfoBefore = await midenClient.getAccountInfo(walletA);

    // ------------------------------------------------------------------
    // Test 1: Insufficient balance
    // ------------------------------------------------------------------
    const absurdAmount = balanceBefore + BigInt(999_999_999);

    const insufficientRequest: MidenTransactionRequest = {
      senderAccountId: walletA,
      targetAccountId: walletB,
      assets: [{ faucetId, amount: absurdAmount }],
      noteType: 'public',
      provingMode: config.miden.provingMode,
    };

    let insufficientFailed = false;
    let insufficientError = '';
    try {
      await midenClient.sendTransaction(insufficientRequest);
    } catch (err: any) {
      insufficientFailed = true;
      insufficientError = err.message ?? String(err);
    }

    validations.push(
      this.validate('insufficient balance rejected', 'true', String(insufficientFailed)),
    );
    validations.push(
      this.validate(
        'insufficient balance error message present',
        'true',
        String(insufficientError.length > 0),
        'info',
      ),
    );

    // ------------------------------------------------------------------
    // Test 2: Invalid account ID
    // ------------------------------------------------------------------
    const invalidAccountRequest: MidenTransactionRequest = {
      senderAccountId: walletA,
      targetAccountId: INVALID_ACCOUNT_ID,
      assets: [{ faucetId, amount: BigInt(1) }],
      noteType: 'public',
      provingMode: config.miden.provingMode,
    };

    let invalidFailed = false;
    let invalidError = '';
    try {
      await midenClient.sendTransaction(invalidAccountRequest);
    } catch (err: any) {
      invalidFailed = true;
      invalidError = err.message ?? String(err);
    }

    validations.push(
      this.validate('invalid account rejected', 'true', String(invalidFailed)),
    );
    validations.push(
      this.validate(
        'invalid account error message present',
        'true',
        String(invalidError.length > 0),
        'info',
      ),
    );

    // ------------------------------------------------------------------
    // Verify no state changes occurred
    // ------------------------------------------------------------------
    const balanceAfter = await midenClient.getAccountBalance(walletA, faucetId);
    const accountInfoAfter = await midenClient.getAccountInfo(walletA);

    validations.push(
      this.validate(
        'balance unchanged after failures',
        balanceBefore.toString(),
        balanceAfter.toString(),
      ),
    );
    validations.push(
      this.validate(
        'nonce unchanged after failures',
        accountInfoBefore.nonce.toString(),
        accountInfoAfter.nonce.toString(),
      ),
    );

    // Build result
    const allPassed = validations.every((v) => v.passed || v.severity !== 'critical');

    if (!allPassed) {
      return this.failResult('Failed transaction handling did not behave as expected', validations, {
        balanceBefore: balanceBefore.toString(),
        balanceAfter: balanceAfter.toString(),
        metadata: { insufficientError, invalidError },
      });
    }

    return this.passResult({
      balanceBefore: balanceBefore.toString(),
      balanceAfter: balanceAfter.toString(),
      validations,
      metadata: { insufficientError, invalidError },
    });
  }
}
