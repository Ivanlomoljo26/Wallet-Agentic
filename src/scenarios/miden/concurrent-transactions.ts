// ============================================================
// Concurrent State Queries Scenario
// Fire multiple state queries simultaneously across wallets
// ============================================================

import {
  TestContext,
  TestResult,
  TestCategory,
  ValidationResult,
} from '../../core/types.js';
import { BaseScenario } from '../base.js';

const CONCURRENT_COUNT = 3;

export class ConcurrentTransactionsScenario extends BaseScenario {
  id = 'miden-concurrent-transactions';
  name = 'Concurrent State Queries';
  category: TestCategory = 'concurrent';
  description =
    'Fires multiple state sync and balance queries simultaneously across all ' +
    'test wallets and verifies that all succeed with consistent results.';

  async run(ctx: TestContext): Promise<TestResult> {
    const { midenClient, config } = ctx;
    const faucetId = config.miden.faucetAccountId;
    const validations: ValidationResult[] = [];

    const targets = [config.wallets.walletA, config.wallets.walletB, config.wallets.walletC];

    // 1. Fire concurrent sync requests for all wallets
    const syncPromises = targets
      .slice(0, CONCURRENT_COUNT)
      .map((target) => midenClient.syncState(target));

    const syncResults = await Promise.allSettled(syncPromises);

    let syncSuccessCount = 0;
    const syncErrors: string[] = [];
    const blockNumbers: number[] = [];

    for (let i = 0; i < syncResults.length; i++) {
      const result = syncResults[i];
      if (result.status === 'fulfilled') {
        syncSuccessCount++;
        blockNumbers.push(result.value.blockNumber);
      } else {
        syncErrors.push(result.reason?.message ?? String(result.reason));
      }
    }

    validations.push(
      this.validate(
        'all concurrent syncs succeeded',
        String(CONCURRENT_COUNT),
        String(syncSuccessCount),
      ),
    );

    // 2. Verify all wallets see the same block number
    const uniqueBlocks = new Set(blockNumbers);
    validations.push(
      this.validateTrue(
        'all wallets see consistent block number',
        uniqueBlocks.size <= 1,
        '1 unique block',
        `${uniqueBlocks.size} unique blocks: ${[...uniqueBlocks].join(', ')}`,
        'warning',
      ),
    );

    // 3. Fire concurrent balance queries
    const balancePromises = targets
      .slice(0, CONCURRENT_COUNT)
      .map((target) => midenClient.getAccountBalance(target, faucetId));

    const balanceResults = await Promise.allSettled(balancePromises);

    let balanceSuccessCount = 0;
    for (const result of balanceResults) {
      if (result.status === 'fulfilled') {
        balanceSuccessCount++;
      }
    }

    validations.push(
      this.validate(
        'all concurrent balance queries succeeded',
        String(CONCURRENT_COUNT),
        String(balanceSuccessCount),
      ),
    );

    // 4. Fire concurrent account info queries
    const infoPromises = targets
      .slice(0, CONCURRENT_COUNT)
      .map((target) => midenClient.getAccountInfo(target));

    const infoResults = await Promise.allSettled(infoPromises);

    let infoSuccessCount = 0;
    for (const result of infoResults) {
      if (result.status === 'fulfilled') {
        infoSuccessCount++;
      }
    }

    validations.push(
      this.validate(
        'all concurrent account info queries succeeded',
        String(CONCURRENT_COUNT),
        String(infoSuccessCount),
      ),
    );

    const allPassed = validations.every((v) => v.passed || v.severity !== 'critical');

    if (!allPassed) {
      return this.failResult('Concurrent state query test failed', validations, {
        metadata: {
          concurrentCount: CONCURRENT_COUNT,
          syncSuccessCount,
          balanceSuccessCount,
          infoSuccessCount,
          syncErrors,
          blockNumbers,
        },
      });
    }

    return this.passResult({
      validations,
      metadata: {
        concurrentCount: CONCURRENT_COUNT,
        syncSuccessCount,
        balanceSuccessCount,
        infoSuccessCount,
        blockNumbers,
      },
    });
  }
}
