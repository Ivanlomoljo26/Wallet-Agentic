// ============================================================
// Missing Note Detection Scenario
// Creates a private note and verifies the recipient can
// discover it. If the note is committed on-chain but the
// recipient cannot find it, this indicates an NTL failure
// where funds may be inaccessible.
//
// Unlike the NTL delivery scenario which focuses on the
// delivery mechanism, this scenario focuses on the detection
// and reporting of the missing note condition itself.
// ============================================================

import {
  TestContext,
  TestResult,
  TestCategory,
  ValidationResult,
  MidenTransactionRequest,
  NTLDeliveryResult,
} from '../../core/types.js';
import { BaseScenario } from '../base.js';

const SEND_AMOUNT = BigInt(30);
const MAX_DISCOVERY_ATTEMPTS = 15;
const DISCOVERY_POLL_MS = 5_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class MissingNoteDetectionScenario extends BaseScenario {
  id = 'miden-missing-note-detection';
  name = 'Missing Note Detection';
  category: TestCategory = 'ntl';
  description =
    'Sends a private note and attempts to discover it from the recipient side. ' +
    'If the note is committed on-chain but the recipient cannot find it after ' +
    'multiple sync attempts, flags it as a missing note (NTL failure). ' +
    'This is a critical test — missing notes mean inaccessible funds.';
  dependencies = ['miden-faucet-request'];

  async run(ctx: TestContext): Promise<TestResult> {
    const { midenClient, monitor, config } = ctx;
    const sender = config.wallets.walletA;
    const receiver = config.wallets.walletC; // Use wallet C for isolation
    const faucetId = config.miden.faucetAccountId;
    const validations: ValidationResult[] = [];

    // 1. Record recipient's notes before the test
    const notesBefore = await midenClient.getNotes(receiver);

    // 2. Send a private note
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

    // 3. Wait for confirmation
    const txTracking = await monitor.trackTransaction(
      txResult.transactionId,
      config.thresholds.txLatencyMs,
    );
    validations.push(
      this.validate('tx confirmed on chain', 'confirmed', txTracking.status),
    );

    // 4. Verify the note exists from sender's perspective
    let senderCanSeeNote = false;
    const noteId = txResult.noteIds[0];

    if (noteId) {
      // Sync sender and check
      await midenClient.syncState(sender);
      const senderNote = await midenClient.getNote(noteId);
      senderCanSeeNote = senderNote !== null;
    }

    validations.push(
      this.validate(
        'sender can see note on-chain',
        'true',
        String(senderCanSeeNote || txResult.noteIds.length === 0),
        'warning',
      ),
    );

    // 5. Attempt to discover the note from recipient's perspective
    let recipientDiscoveredNote = false;
    let discoveryAttempts = 0;

    for (let attempt = 0; attempt < MAX_DISCOVERY_ATTEMPTS; attempt++) {
      discoveryAttempts++;
      try {
        const syncResult = await midenClient.syncState(receiver);

        // Check if the note was discovered in this sync
        if (noteId && syncResult.newNotes.includes(noteId)) {
          recipientDiscoveredNote = true;
          break;
        }

        // Also check the full notes list
        const notesAfter = await midenClient.getNotes(receiver);
        const newNoteIds = notesAfter
          .map((n) => n.noteId)
          .filter((id) => !notesBefore.some((nb) => nb.noteId === id));

        if (noteId && newNoteIds.includes(noteId)) {
          recipientDiscoveredNote = true;
          break;
        }

        // If no specific note ID, check if any new notes appeared
        if (!noteId && newNoteIds.length > 0) {
          recipientDiscoveredNote = true;
          break;
        }
      } catch {
        // Transient error — keep trying
      }

      await sleep(DISCOVERY_POLL_MS);
    }

    validations.push(
      this.validate(
        'recipient discovered note',
        'true',
        String(recipientDiscoveredNote),
      ),
    );

    if (!recipientDiscoveredNote && senderCanSeeNote) {
      // Critical: note is on-chain but recipient can't find it
      validations.push(
        this.validateTrue(
          'CRITICAL: note on-chain but not discoverable by recipient',
          false,
          'note discoverable',
          `note ${noteId ?? 'unknown'} committed but missing from recipient after ${discoveryAttempts} sync attempts`,
          'critical',
        ),
      );

      // Share as NTL delivery result for the validation engine
      if (noteId) {
        const ntlResult: NTLDeliveryResult = {
          noteId,
          delivered: false,
          failureType: 'ntl_delivery_failure',
          details: `Note committed on-chain but not discoverable by recipient after ${discoveryAttempts} sync attempts`,
          syncAttempts: discoveryAttempts,
          severity: 'critical',
        };
        ctx.ntlDeliveryResults.set(noteId, ntlResult);
      }
    } else if (recipientDiscoveredNote && noteId) {
      // Share successful delivery for completeness
      ctx.ntlDeliveryResults.set(noteId, {
        noteId,
        delivered: true,
        failureType: null,
        details: `Note discovered after ${discoveryAttempts} sync attempts`,
        syncAttempts: discoveryAttempts,
      });
    }

    validations.push(
      this.validateNumericRange(
        'discovery attempts within expected range',
        discoveryAttempts,
        1,
        MAX_DISCOVERY_ATTEMPTS,
        'info',
      ),
    );

    // Build result
    const allPassed = validations.every((v) => v.passed || v.severity !== 'critical');

    if (!allPassed) {
      return this.failResult(
        recipientDiscoveredNote
          ? 'One or more validations failed'
          : `Missing note detected: note ${noteId ?? 'unknown'} committed on-chain but not discoverable by recipient after ${discoveryAttempts} attempts`,
        validations,
        {
          transactionId: txResult.transactionId,
          noteIds: txResult.noteIds,
          metadata: {
            noteType: 'private',
            senderCanSeeNote,
            recipientDiscoveredNote,
            discoveryAttempts,
            maxAttempts: MAX_DISCOVERY_ATTEMPTS,
            notesBeforeCount: notesBefore.length,
          },
        },
      );
    }

    return this.passResult({
      transactionId: txResult.transactionId,
      noteIds: txResult.noteIds,
      validations,
      metadata: {
        noteType: 'private',
        senderCanSeeNote,
        recipientDiscoveredNote,
        discoveryAttempts,
        maxAttempts: MAX_DISCOVERY_ATTEMPTS,
      },
    });
  }
}
