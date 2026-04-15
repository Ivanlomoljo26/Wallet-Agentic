// ============================================================
// Faucet / Wallet Funding Verification Scenario
// Verifies pre-funded wallets have accessible state on-chain
// ============================================================

import { TestContext, TestResult, TestCategory, ValidationResult } from '../../core/types.js';
import { BaseScenario } from '../base.js';

export class FaucetRequestScenario extends BaseScenario {
  id = 'miden-faucet-request';
  name = 'Wallet Funding Verification';
  category: TestCategory = 'faucet';
  description =
    'Verifies that the pre-funded test wallets are accessible on-chain, ' +
    'can be synced, and respond to balance and account info queries.';

  async run(ctx: TestContext): Promise<TestResult> {
    const { midenClient, config } = ctx;
    const walletA = config.wallets.walletA;
    const faucetId = config.miden.faucetAccountId;
    const validations: ValidationResult[] = [];

    // 1. Sync wallet state
    const syncResult = await midenClient.syncState(walletA);
    validations.push(
      this.validateTrue(
        'wallet sync successful',
        syncResult.blockNumber > 0,
        'block > 0',
        String(syncResult.blockNumber),
      ),
    );

    // 2. Query account info
    const accountInfo = await midenClient.getAccountInfo(walletA);
    validations.push(
      this.validateTrue(
        'account info retrievable',
        accountInfo.id === walletA,
        walletA,
        accountInfo.id,
      ),
    );

    // 3. Query balance (informational — pre-funded wallets should have tokens)
    const balance = await midenClient.getAccountBalance(walletA, faucetId);
    validations.push(
      this.validateTrue(
        'balance query succeeds',
        true, // no error thrown = success
        'no error',
        `balance=${balance}`,
        'info',
      ),
    );

    // 4. Verify block number is current
    const blockNumber = await midenClient.getBlockNumber();
    validations.push(
      this.validateTrue(
        'block number query succeeds',
        blockNumber > 0,
        '> 0',
        String(blockNumber),
      ),
    );

    // Build result
    const allPassed = validations.every((v) => v.passed || v.severity !== 'critical');

    if (!allPassed) {
      return this.failResult('Wallet funding verification failed', validations, {
        metadata: { blockNumber, balance: balance.toString() },
      });
    }

    return this.passResult({
      validations,
      metadata: {
        blockNumber,
        balance: balance.toString(),
        accountId: walletA,
      },
    });
  }
}
