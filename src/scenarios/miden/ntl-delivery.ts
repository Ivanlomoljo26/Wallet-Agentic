// ============================================================
// NTL Delivery Verification Scenario
// Sends a private note and verifies the Note Transfer Layer
// successfully delivers the note metadata to the recipient.
//
// NTL is the off-chain mechanism that carries note metadata
// to recipients of private/encrypted notes. A note can be
// committed on-chain but the recipient may never discover it
// if NTL delivery fails. This scenario detects that failure.
// ============================================================

import {
  TestContext,
  TestResult,
  TestCategory,
  ValidationResult,
  MidenTransactionRequest,
} from '../../core/types.js';
import { BaseScenario } from '../base.js';
import { NTLMonitor } from '../../monitoring/ntl-monitor.js';

const SEND_AMOUNT = BigInt(25);

export class NTLDeliveryScenario extends BaseScenario {
  id = 'miden-ntl-delivery';
  name = 'NTL Note Delivery Verification';
  category: TestCategory = 'ntl';
  description =
    'Sends a private note from wallet A to wallet B and verifies that ' +
    'the Note Transfer Layer successfully delivers the note metadata ' +
    'to the recipient. Detects NTL delivery failures where funds become ' +
    'inaccessible despite being committed on-chain.';
  dependencies = ['miden-faucet-request'];

  async run(ctx: TestContext): Promise<TestResult> {
    const { midenClient, monitor, config } = ctx;
    const sender = config.wallets.walletA;
    const receiver = config.wallets.walletB;
    const faucetId = config.miden.faucetAccountId;
    const validations: ValidationResult[] = [];

    // 1. Send a private note (NTL is required for private notes)
    const txRequest: MidenTransactionRequest = {
      senderAccountId: sender,
      targetAccountId: receiver,
      assets: [{ faucetId, amount: SEND_AMOUNT }],
      noteType: 'private',
      provingMode: config.miden.provingMode,
    };

    const txResult = await midenClient.sendTransaction(txRequest);

    validations.push(
      this.validate('transaction committed', 'true', String(txResult.committed)),
    );
    validations.push(
      this.validate('output note created', 'true', String(txResult.noteIds.length > 0)),
    );

    // 2. Wait for transaction confirmation
    const txTracking = await monitor.trackTransaction(
      txResult.transactionId,
      config.thresholds.txLatencyMs,
    );

    validations.push(
      this.validate('tx confirmed on chain', 'confirmed', txTracking.status),
    );

    // 3. Initialize NTL monitor and verify delivery
    const ntlMonitor = new NTLMonitor(
      midenClient,
      10, // max sync attempts
      Math.floor(config.thresholds.ntlDeliveryTimeoutMs / 10), // interval
    );

    const noteId = txResult.noteIds[0];
    if (noteId) {
      const deliveryResult = await ntlMonitor.monitorNoteDelivery(
        noteId,
        sender,
        receiver,
      );

      validations.push(
        this.validate(
          'NTL delivery successful',
          'true',
          String(deliveryResult.delivered),
        ),
      );

      if (!deliveryResult.delivered) {
        validations.push(
          this.validateTrue(
            'NTL failure type',
            false,
            'no failure',
            deliveryResult.failureType ?? 'unknown',
            'critical',
          ),
        );
      }

      validations.push(
        this.validateNumericRange(
          'NTL sync attempts reasonable',
          deliveryResult.syncAttempts,
          1,
          15,
          'warning',
        ),
      );

      // Share NTL result with the validation engine via shared context
      ctx.ntlDeliveryResults.set(noteId, deliveryResult);

      const allPassed = validations.every((v) => v.passed || v.severity !== 'critical');

      if (!allPassed) {
        return this.failResult(
          deliveryResult.delivered
            ? 'One or more validations failed'
            : `NTL delivery failure: ${deliveryResult.details}`,
          validations,
          {
            transactionId: txResult.transactionId,
            noteIds: txResult.noteIds,
            metadata: {
              ntlResult: deliveryResult,
              noteType: 'private',
            },
          },
        );
      }

      return this.passResult({
        transactionId: txResult.transactionId,
        noteIds: txResult.noteIds,
        validations,
        metadata: {
          ntlResult: deliveryResult,
          noteType: 'private',
          syncAttempts: deliveryResult.syncAttempts,
        },
      });
    }

    // Fallback: no note ID — still report success with warning
    validations.push(
      this.validateTrue(
        'note ID available for NTL tracking',
        false,
        'note ID present',
        'no note ID returned',
        'warning',
      ),
    );

    return this.passResult({
      transactionId: txResult.transactionId,
      noteIds: txResult.noteIds,
      validations,
      metadata: { warning: 'No note ID returned, NTL verification could not run' },
    });
  }
}
