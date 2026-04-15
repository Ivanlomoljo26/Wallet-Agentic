// ============================================================
// Note Consumption Scenario
// Tests note consumption timing across multiple notes
// ============================================================

import {
  TestContext,
  TestResult,
  TestCategory,
  ValidationResult,
  MidenTransactionRequest,
  NoteTrackingResult,
} from '../../core/types.js';
import { BaseScenario } from '../base.js';

const NOTE_COUNT = 3;
const AMOUNT_PER_NOTE = BigInt(100);

export class NoteConsumptionScenario extends BaseScenario {
  id = 'miden-note-consumption';
  name = 'Note Consumption Timing';
  category: TestCategory = 'note-consumption';
  description =
    'Sends multiple notes to a wallet, syncs, and measures how long each note takes to be consumed. Validates all notes are consumed within the configured threshold.';
  dependencies = ['miden-faucet-request'];

  async run(ctx: TestContext): Promise<TestResult> {
    const { midenClient, monitor, config } = ctx;
    const sender = config.wallets.walletA;
    const receiver = config.wallets.walletB;
    const faucetId = config.miden.faucetAccountId;
    const validations: ValidationResult[] = [];
    const allNoteIds: string[] = [];

    // 1. Send NOTE_COUNT separate transactions, each creating a note
    for (let i = 0; i < NOTE_COUNT; i++) {
      const txRequest: MidenTransactionRequest = {
        senderAccountId: sender,
        targetAccountId: receiver,
        assets: [{ faucetId, amount: AMOUNT_PER_NOTE }],
        noteType: 'public',
        provingMode: config.miden.provingMode,
      };

      const txResult = await midenClient.sendTransaction(txRequest);
      allNoteIds.push(...txResult.noteIds);

      // Wait for the transaction to be committed before sending the next
      await monitor.trackTransaction(txResult.transactionId, config.thresholds.txLatencyMs);
    }

    validations.push(
      this.validate(
        'all notes created',
        String(NOTE_COUNT),
        String(allNoteIds.length),
      ),
    );

    // 2. Sync the receiver wallet so it knows about incoming notes
    await midenClient.syncState(receiver);

    // 3. Track consumption of each note in parallel
    const consumptionPromises: Promise<NoteTrackingResult>[] = allNoteIds.map((noteId) =>
      monitor.trackNoteConsumption(noteId, config.thresholds.noteConsumptionTimeoutMs),
    );

    const consumptionResults = await Promise.all(consumptionPromises);
    const latencies: number[] = [];

    for (let i = 0; i < consumptionResults.length; i++) {
      const cr = consumptionResults[i];
      latencies.push(cr.consumptionLatency);

      validations.push(
        this.validate(
          `note ${i + 1} consumed`,
          'consumed',
          cr.status,
        ),
      );

      validations.push(
        this.validate(
          `note ${i + 1} consumption within threshold`,
          'true',
          String(cr.consumptionLatency <= config.thresholds.noteConsumptionTimeoutMs),
          'warning',
        ),
      );
    }

    // 4. Compute latency stats
    const avgLatency = latencies.reduce((a, b) => a + b, 0) / latencies.length;
    const maxLatency = Math.max(...latencies);
    const minLatency = Math.min(...latencies);

    validations.push(
      this.validate(
        'all notes consumed',
        String(NOTE_COUNT),
        String(consumptionResults.filter((r) => r.status === 'consumed').length),
      ),
    );

    // Build result
    const allPassed = validations.every((v) => v.passed || v.severity !== 'critical');

    if (!allPassed) {
      return this.failResult('One or more notes failed to be consumed', validations, {
        noteIds: allNoteIds,
        metadata: {
          noteCount: NOTE_COUNT,
          avgConsumptionLatency: avgLatency,
          maxConsumptionLatency: maxLatency,
          minConsumptionLatency: minLatency,
          individualLatencies: latencies,
        },
      });
    }

    return this.passResult({
      noteIds: allNoteIds,
      validations,
      metadata: {
        noteCount: NOTE_COUNT,
        avgConsumptionLatency: avgLatency,
        maxConsumptionLatency: maxLatency,
        minConsumptionLatency: minLatency,
        individualLatencies: latencies,
      },
    });
  }
}
