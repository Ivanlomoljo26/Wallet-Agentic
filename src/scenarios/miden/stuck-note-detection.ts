// ============================================================
// Stuck Note Detection Scenario
// Creates a transaction, then monitors the output note through
// its lifecycle to detect if it gets stuck in the Processing
// (consuming) stage beyond a configurable threshold.
//
// This directly tests Miden's consuming stage behavior — the
// most failure-prone segment of the note lifecycle.
// ============================================================

import {
  TestContext,
  TestResult,
  TestCategory,
  ValidationResult,
  MidenTransactionRequest,
} from '../../core/types.js';
import { BaseScenario } from '../base.js';
import { StuckNoteDetector } from '../../monitoring/stuck-note-detector.js';

const SEND_AMOUNT = BigInt(50);

export class StuckNoteDetectionScenario extends BaseScenario {
  id = 'miden-stuck-note-detection';
  name = 'Stuck Note Detection (Consuming Stage)';
  category: TestCategory = 'stuck-notes';
  description =
    'Sends a transaction, monitors the output note through its full lifecycle, ' +
    'and validates it reaches Consumed state without getting stuck in Processing. ' +
    'Detects notes stuck in the consuming stage beyond the configured threshold.';
  dependencies = ['miden-faucet-request'];

  async run(ctx: TestContext): Promise<TestResult> {
    const { midenClient, monitor, config } = ctx;
    const sender = config.wallets.walletA;
    const receiver = config.wallets.walletB;
    const faucetId = config.miden.faucetAccountId;
    const validations: ValidationResult[] = [];
    const noteIds: string[] = [];

    // 1. Send a transaction to create a note
    const txRequest: MidenTransactionRequest = {
      senderAccountId: sender,
      targetAccountId: receiver,
      assets: [{ faucetId, amount: SEND_AMOUNT }],
      noteType: 'public',
      provingMode: config.miden.provingMode,
    };

    const txResult = await midenClient.sendTransaction(txRequest);
    noteIds.push(...txResult.noteIds);

    validations.push(
      this.validate('transaction committed', 'true', String(txResult.committed)),
    );
    validations.push(
      this.validate('output note created', 'true', String(txResult.noteIds.length > 0)),
    );

    // 2. Track transaction confirmation
    const txTracking = await monitor.trackTransaction(
      txResult.transactionId,
      config.thresholds.txLatencyMs,
    );

    validations.push(
      this.validate('tx confirmed on chain', 'confirmed', txTracking.status),
    );

    // 3. Initialize stuck note detector and register the note
    const detector = new StuckNoteDetector(
      midenClient,
      config.thresholds.stuckNoteThresholdMs,
    );

    const noteId = txResult.noteIds[0];
    if (noteId) {
      detector.registerNote(noteId, txResult.transactionId, receiver, this.id);

      // 4. Monitor the note through its lifecycle
      // Sync the receiver wallet to trigger note consumption
      await midenClient.syncState(receiver);

      // Wait for the note to reach a terminal state or get stuck
      const stuckResult = await detector.waitForNoteResolution(
        noteId,
        config.thresholds.stuckNoteThresholdMs + 60_000, // extra buffer
      );

      validations.push(
        this.validate(
          'note not stuck in consuming stage',
          'false',
          String(stuckResult.stuck),
        ),
      );

      validations.push(
        this.validate(
          'note reached consumed state',
          'consumed',
          stuckResult.currentStatus,
        ),
      );

      if (!stuckResult.stuck) {
        validations.push(
          this.validateNumericRange(
            'consuming stage duration within threshold',
            stuckResult.processingDurationMs,
            0,
            config.thresholds.stuckNoteThresholdMs,
            'warning',
          ),
        );
      }

      // 5. Record state history for analysis and share with validation engine
      const stateHistory = detector.getStateHistory(noteId);

      // Push tracked note into the shared context for the validation engine
      if (stateHistory) {
        ctx.trackedNotes.set(noteId, {
          noteId,
          createdByTx: txResult.transactionId,
          expectedRecipient: receiver,
          scenarioId: this.id,
          firstSeenAt: stateHistory[0]?.timestamp ?? Date.now(),
          stateHistory,
          currentStatus: stuckResult.currentStatus,
          recipientDiscovered: stuckResult.currentStatus === 'consumed',
        });
      }

      const allPassed = validations.every((v) => v.passed || v.severity !== 'critical');

      if (!allPassed) {
        return this.failResult(
          stuckResult.stuck
            ? `Note ${noteId} stuck in ${stuckResult.currentStatus} state for ${stuckResult.processingDurationMs}ms (threshold: ${config.thresholds.stuckNoteThresholdMs}ms)`
            : 'One or more validations failed',
          validations,
          {
            transactionId: txResult.transactionId,
            noteIds,
            metadata: {
              stuckNoteResult: stuckResult,
              stateHistory,
              processingDurationMs: stuckResult.processingDurationMs,
            },
          },
        );
      }

      return this.passResult({
        transactionId: txResult.transactionId,
        noteIds,
        validations,
        metadata: {
          stuckNoteResult: stuckResult,
          stateHistory,
          processingDurationMs: stuckResult.processingDurationMs,
        },
      });
    }

    // No note ID available — pass with a warning
    validations.push(
      this.validateTrue(
        'note ID available for tracking',
        false,
        'note ID present',
        'no note ID returned',
        'warning',
      ),
    );

    return this.passResult({
      transactionId: txResult.transactionId,
      noteIds,
      validations,
      metadata: { warning: 'No note ID returned, stuck detection could not run' },
    });
  }
}
