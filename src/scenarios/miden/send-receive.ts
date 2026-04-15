// ============================================================
// Send-Receive Scenario
// Wallet A sends tokens to Wallet B -> note created -> B consumes -> verify
// ============================================================

import {
  TestContext,
  TestResult,
  TestCategory,
  ValidationResult,
  MidenTransactionRequest,
} from '../../core/types.js';
import { BaseScenario } from '../base.js';

const SEND_AMOUNT = BigInt(500);

export class SendReceiveScenario extends BaseScenario {
  id = 'miden-send-receive';
  name = 'Send and Receive Tokens';
  category: TestCategory = 'send-receive';
  description =
    'Wallet A sends tokens to Wallet B via the Miden CLI. Verifies the transaction ' +
    'is proven and submitted, an output note is created, and B can consume it.';
  dependencies = ['miden-faucet-request'];

  async run(ctx: TestContext): Promise<TestResult> {
    const { midenClient, config } = ctx;
    const walletA = config.wallets.walletA;
    const walletB = config.wallets.walletB;
    const faucetId = config.miden.faucetAccountId;
    const validations: ValidationResult[] = [];

    // 1. Sync state before transaction
    await midenClient.syncState(walletA);

    // 2. A sends transaction to B
    const txRequest: MidenTransactionRequest = {
      senderAccountId: walletA,
      targetAccountId: walletB,
      assets: [{ faucetId, amount: SEND_AMOUNT }],
      noteType: 'public',
      provingMode: config.miden.provingMode,
    };

    const txResult = await midenClient.sendTransaction(txRequest);

    validations.push(
      this.validate('transaction committed', 'true', String(txResult.committed)),
    );
    validations.push(
      this.validate(
        'transaction ID returned',
        'true',
        String(txResult.transactionId.length > 0),
      ),
    );
    validations.push(
      this.validate(
        'output note created',
        'true',
        String(txResult.noteIds.length > 0),
      ),
    );
    validations.push(
      this.validateNumericRange(
        'proving duration within threshold',
        txResult.provingDuration,
        0,
        config.thresholds.provingTimeoutMs,
      ),
    );

    // 3. Wait for the note to be committed on-chain (1 block cycle)
    await this.sleep(5000);

    // 4. Sync and consume notes on Wallet B
    await midenClient.syncState(walletB);

    const consumeResult = await midenClient.consumeNotes(walletB);

    validations.push(
      this.validate(
        'recipient consumed notes',
        'true',
        String(consumeResult.consumedCount > 0),
      ),
    );

    // Build result
    const allPassed = validations.every((v) => v.passed || v.severity !== 'critical');

    if (!allPassed) {
      return this.failResult('One or more critical validations failed', validations, {
        transactionId: txResult.transactionId,
        noteIds: txResult.noteIds,
        metadata: {
          provingDuration: txResult.provingDuration,
          consumedCount: consumeResult.consumedCount,
        },
      });
    }

    return this.passResult({
      transactionId: txResult.transactionId,
      noteIds: txResult.noteIds,
      validations,
      metadata: {
        provingDuration: txResult.provingDuration,
        consumedCount: consumeResult.consumedCount,
        sendAmount: SEND_AMOUNT.toString(),
      },
    });
  }
}
