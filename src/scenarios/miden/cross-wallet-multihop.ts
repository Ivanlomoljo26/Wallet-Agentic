// ============================================================
// Cross-Wallet Multi-Hop Transaction Scenario
// Tests a chain of transactions: A → B → C
// Verifies that funds can be relayed across wallets and all
// intermediate notes are properly consumed.
// ============================================================

import {
  TestContext,
  TestResult,
  TestCategory,
  ValidationResult,
  MidenTransactionRequest,
} from '../../core/types.js';
import { BaseScenario } from '../base.js';

const HOP_AMOUNT = BigInt(200);

export class CrossWalletMultihopScenario extends BaseScenario {
  id = 'miden-cross-wallet-multihop';
  name = 'Cross-Wallet Multi-Hop Transaction';
  category: TestCategory = 'cross-wallet';
  description =
    'Sends funds A → B → C in a relay pattern. Verifies each hop creates ' +
    'and consumes notes correctly, and final balances are consistent across ' +
    'all three wallets.';
  dependencies = ['miden-faucet-request'];

  async run(ctx: TestContext): Promise<TestResult> {
    const { midenClient, monitor, config } = ctx;
    const walletA = config.wallets.walletA;
    const walletB = config.wallets.walletB;
    const walletC = config.wallets.walletC;
    const faucetId = config.miden.faucetAccountId;
    const validations: ValidationResult[] = [];
    const allNoteIds: string[] = [];

    // 1. Record pre-balances
    const balanceABefore = await midenClient.getAccountBalance(walletA, faucetId);
    const balanceBBefore = await midenClient.getAccountBalance(walletB, faucetId);
    const balanceCBefore = await midenClient.getAccountBalance(walletC, faucetId);

    validations.push(
      this.validateTrue(
        'wallet A has sufficient balance for multi-hop',
        balanceABefore >= HOP_AMOUNT,
        `>= ${HOP_AMOUNT}`,
        balanceABefore.toString(),
      ),
    );

    // 2. Hop 1: A → B
    const hop1Request: MidenTransactionRequest = {
      senderAccountId: walletA,
      targetAccountId: walletB,
      assets: [{ faucetId, amount: HOP_AMOUNT }],
      noteType: 'public',
      provingMode: config.miden.provingMode,
    };

    const hop1Result = await midenClient.sendTransaction(hop1Request);
    allNoteIds.push(...hop1Result.noteIds);

    validations.push(
      this.validate('hop 1 (A→B) committed', 'true', String(hop1Result.committed)),
    );

    // Wait for hop 1 to confirm
    const hop1Tracking = await monitor.trackTransaction(
      hop1Result.transactionId,
      config.thresholds.txLatencyMs,
    );
    validations.push(
      this.validate('hop 1 confirmed', 'confirmed', hop1Tracking.status),
    );

    // Sync B to discover the incoming note
    await midenClient.syncState(walletB);

    // If there's a note to consume, wait for it
    if (hop1Result.noteIds[0]) {
      await monitor.trackNoteConsumption(
        hop1Result.noteIds[0],
        config.thresholds.noteConsumptionTimeoutMs,
      );
    }

    // 3. Hop 2: B → C
    // B now has the funds from A, relay them to C
    const hop2Request: MidenTransactionRequest = {
      senderAccountId: walletB,
      targetAccountId: walletC,
      assets: [{ faucetId, amount: HOP_AMOUNT }],
      noteType: 'public',
      provingMode: config.miden.provingMode,
    };

    const hop2Result = await midenClient.sendTransaction(hop2Request);
    allNoteIds.push(...hop2Result.noteIds);

    validations.push(
      this.validate('hop 2 (B→C) committed', 'true', String(hop2Result.committed)),
    );

    // Wait for hop 2 to confirm
    const hop2Tracking = await monitor.trackTransaction(
      hop2Result.transactionId,
      config.thresholds.txLatencyMs,
    );
    validations.push(
      this.validate('hop 2 confirmed', 'confirmed', hop2Tracking.status),
    );

    // Sync C to discover the incoming note
    await midenClient.syncState(walletC);

    // Wait for note consumption
    if (hop2Result.noteIds[0]) {
      await monitor.trackNoteConsumption(
        hop2Result.noteIds[0],
        config.thresholds.noteConsumptionTimeoutMs,
      );
    }

    // 4. Verify final balances
    await midenClient.syncState(walletA);
    await midenClient.syncState(walletB);
    await midenClient.syncState(walletC);

    const balanceAAfter = await midenClient.getAccountBalance(walletA, faucetId);
    const balanceBAfter = await midenClient.getAccountBalance(walletB, faucetId);
    const balanceCAfter = await midenClient.getAccountBalance(walletC, faucetId);

    // A should have decreased by HOP_AMOUNT
    const expectedA = balanceABefore - HOP_AMOUNT;
    validations.push(
      this.validate('wallet A decreased by hop amount', expectedA.toString(), balanceAAfter.toString()),
    );

    // B should be unchanged (received from A, sent to C)
    validations.push(
      this.validate('wallet B balance unchanged (relay)', balanceBBefore.toString(), balanceBAfter.toString()),
    );

    // C should have increased by HOP_AMOUNT
    const expectedC = balanceCBefore + HOP_AMOUNT;
    validations.push(
      this.validate('wallet C increased by hop amount', expectedC.toString(), balanceCAfter.toString()),
    );

    // 5. Verify conservation of value (no value created or destroyed)
    const totalBefore = balanceABefore + balanceBBefore + balanceCBefore;
    const totalAfter = balanceAAfter + balanceBAfter + balanceCAfter;
    validations.push(
      this.validate(
        'total value conserved across all wallets',
        totalBefore.toString(),
        totalAfter.toString(),
      ),
    );

    // Build result
    const allPassed = validations.every((v) => v.passed || v.severity !== 'critical');

    if (!allPassed) {
      return this.failResult('Multi-hop transaction validation failed', validations, {
        noteIds: allNoteIds,
        balanceBefore: balanceABefore.toString(),
        balanceAfter: balanceAAfter.toString(),
        metadata: {
          hop1TxId: hop1Result.transactionId,
          hop2TxId: hop2Result.transactionId,
          hop1Latency: hop1Tracking.latency,
          hop2Latency: hop2Tracking.latency,
          balancesBefore: {
            A: balanceABefore.toString(),
            B: balanceBBefore.toString(),
            C: balanceCBefore.toString(),
          },
          balancesAfter: {
            A: balanceAAfter.toString(),
            B: balanceBAfter.toString(),
            C: balanceCAfter.toString(),
          },
        },
      });
    }

    return this.passResult({
      noteIds: allNoteIds,
      balanceBefore: balanceABefore.toString(),
      balanceAfter: balanceAAfter.toString(),
      validations,
      metadata: {
        hop1TxId: hop1Result.transactionId,
        hop2TxId: hop2Result.transactionId,
        hop1Latency: hop1Tracking.latency,
        hop2Latency: hop2Tracking.latency,
        totalHops: 2,
        balancesBefore: {
          A: balanceABefore.toString(),
          B: balanceBBefore.toString(),
          C: balanceCBefore.toString(),
        },
        balancesAfter: {
          A: balanceAAfter.toString(),
          B: balanceBAfter.toString(),
          C: balanceCAfter.toString(),
        },
      },
    });
  }
}
