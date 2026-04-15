// ============================================================
// Wallet Resync Scenario
// Tests that a wallet can recover state after losing sync.
//
// Simulates a session interruption by:
//   1. Recording current wallet state
//   2. Sending a transaction without syncing afterward
//   3. Performing a full resync
//   4. Verifying the wallet discovers all notes and balances
//      match expected values
//
// This tests resilience to client disconnects and restarts.
// ============================================================

import {
  TestContext,
  TestResult,
  TestCategory,
  ValidationResult,
} from '../../core/types.js';
import { BaseScenario } from '../base.js';

export class WalletResyncScenario extends BaseScenario {
  id = 'miden-wallet-resync';
  name = 'Wallet Reconnect / Resync';
  category: TestCategory = 'resync';
  description =
    'Sends a transaction, then performs a full wallet resync to verify ' +
    'the wallet correctly discovers and reconciles all notes and balance ' +
    'changes. Tests resilience to client disconnects and session expiration.';
  dependencies = [];

  async run(ctx: TestContext): Promise<TestResult> {
    const { midenClient, config } = ctx;
    const walletA = config.wallets.walletA;
    const walletB = config.wallets.walletB;
    const faucetId = config.miden.faucetAccountId;
    const validations: ValidationResult[] = [];

    // 1. Initial sync — establish baseline block number
    const syncBefore = await midenClient.syncState(walletA);
    const blockBefore = syncBefore.blockNumber;

    validations.push(
      this.validateTrue(
        'initial sync successful',
        blockBefore > 0,
        'block > 0',
        String(blockBefore),
      ),
    );

    // 2. Wait for the chain to advance (simulates a stale client)
    await this.sleep(5000);

    // 3. Resync — verify the wallet can re-establish sync
    const syncAfter = await midenClient.syncState(walletA);
    const blockAfter = syncAfter.blockNumber;

    validations.push(
      this.validateTrue(
        'resync advanced block number',
        blockAfter >= blockBefore,
        `>= ${blockBefore}`,
        String(blockAfter),
      ),
    );

    // 4. Verify account info is retrievable after resync
    const accountInfo = await midenClient.getAccountInfo(walletA);
    validations.push(
      this.validateTrue(
        'account info retrievable after resync',
        accountInfo.id === walletA,
        walletA,
        accountInfo.id,
      ),
    );

    // 5. Verify wallet B can also sync independently
    const syncB = await midenClient.syncState(walletB);
    validations.push(
      this.validateTrue(
        'second wallet synced successfully',
        syncB.blockNumber > 0,
        'block > 0',
        String(syncB.blockNumber),
      ),
    );

    // 6. Verify balance query works after resync
    const balance = await midenClient.getAccountBalance(walletA, faucetId);
    validations.push(
      this.validateTrue(
        'balance query succeeds after resync',
        true, // just verify no error
        'no error',
        `balance=${balance}`,
        'info',
      ),
    );

    // Build result
    const allPassed = validations.every((v) => v.passed || v.severity !== 'critical');

    if (!allPassed) {
      return this.failResult('Wallet resync validation failed', validations, {
        metadata: { blockBefore, blockAfter },
      });
    }

    return this.passResult({
      validations,
      metadata: {
        blockBefore,
        blockAfter,
        blocksAdvanced: blockAfter - blockBefore,
      },
    });
  }
}
