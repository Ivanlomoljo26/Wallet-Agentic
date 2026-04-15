#!/usr/bin/env npx tsx
// ============================================================
// Transaction Matrix Test
// Runs 40 send transactions in 4 batches of 10, collecting
// performance data, note consumption timing, and NTL delivery
// status. Posts results to Slack.
// ============================================================

import { resolve } from 'path';
import { MidenCli } from '../chains/miden/cli.js';
import { loadConfig } from '../core/config.js';
import { AppConfig } from '../core/types.js';
import {
  ProverHealthMonitor,
  ProverDiagnostic,
  formatProverDiagnosticSection,
  formatProverRootCause,
} from '../monitoring/prover-health.js';
import { probeNtlEndpoint, NtlProbeResult } from '../monitoring/ntl-monitor.js';
import { probeRpcNode } from '../monitoring/rpc-health.js';
import { parseErrorChain } from '../monitoring/error-chain.js';

// ── Configuration ───────────────────────────────────────────

const AMOUNT_PER_TX = 5_000_000; // 5 Miden (6 decimals)
const TXS_PER_BATCH = 10;
const STUCK_THRESHOLD_MS = 5 * 60 * 1000;  // 5 minutes
const PROBLEM_THRESHOLD_MS = 20 * 60 * 1000; // 20 minutes
const NTL_GRACE_PERIOD_MS = 5 * 60 * 1000;  // 5 minutes
const NOTE_POLL_INTERVAL_MS = 15_000;        // 15 seconds

interface BatchConfig {
  name: string;
  provingMethod: 'local' | 'delegated';
  noteType: 'public' | 'private';
}

const BATCHES: BatchConfig[] = [
  { name: 'Delegated / Private', provingMethod: 'delegated', noteType: 'private' },
  { name: 'Local / Private',     provingMethod: 'local',     noteType: 'private' },
  { name: 'Delegated / Public',  provingMethod: 'delegated', noteType: 'public' },
  { name: 'Local / Public',      provingMethod: 'local',     noteType: 'public' },
];

// ── Data structures ─────────────────────────────────────────

interface TxRecord {
  index: number;
  batch: string;
  provingMethod: string;
  noteType: string;
  transactionId: string;
  outputNoteId: string;
  startTime: Date;
  endTime: Date;
  durationMs: number; // total wall clock: startTime -> block confirmation
  provingMs: number;  // CLI subprocess only: build + prove + submit + store
  error?: string;
}

interface NoteConsumptionRecord {
  noteId: string;
  txIndex: number;
  batch: string;
  noteType: string;
  sentAt: Date;
  consumedAt?: Date;
  consumptionMs?: number;
  status: 'consumed' | 'stuck' | 'problem' | 'missing' | 'pending';
}

interface BatchSummary {
  name: string;
  provingMethod: string;
  noteType: string;
  totalTxs: number;
  successfulTxs: number;
  failedTxs: number;
  avgDurationMs: number;
  minDurationMs: number;
  maxDurationMs: number;
  durations: number[];
}

interface MatrixReport {
  startTime: Date;
  endTime: Date;
  totalDurationMs: number;
  transactions: TxRecord[];
  noteConsumption: NoteConsumptionRecord[];
  batchSummaries: BatchSummary[];
  ntlReport: {
    totalSent: number;
    totalReceived: number;
    missing: NoteConsumptionRecord[];
    delayed: NoteConsumptionRecord[];
  };
  expectedStateNotes: string[]; // Note IDs stuck in "Expected" state (known NTL issue)
  issues: string[];
  proverDiagnostic?: ProverDiagnostic;
  ntlProbe?: NtlProbeResult;
  extensionWallet?: {
    delegated: { avgMs: number; minMs: number; maxMs: number };
    local: { avgMs: number; minMs: number; maxMs: number };
  };
}

// ── Main test runner ────────────────────────────────────────

async function runTransactionMatrix(): Promise<MatrixReport> {
  const config = loadConfig();
  const baseDir = resolve('data');

  const senderCli = new MidenCli(resolve(baseDir, 'wallet-a'));
  const recipientCli = new MidenCli(resolve(baseDir, 'wallet-b'));

  const senderId = config.wallets.walletA;
  const recipientId = config.wallets.walletB;
  const faucetId = config.miden.faucetAccountId;

  // Resolve faucet hex ID for asset string
  const faucetHexId = await resolveFaucetHexId(config.miden.faucetUrl);

  console.log('═══════════════════════════════════════════════════════════');
  console.log('  Transaction Matrix Test — 40 Transactions');
  console.log('═══════════════════════════════════════════════════════════');
  console.log(`  Sender:    ${senderId}`);
  console.log(`  Recipient: ${recipientId}`);
  console.log(`  Faucet:    ${faucetHexId}`);
  console.log(`  Amount:    ${AMOUNT_PER_TX} per tx (5 Miden)`);
  console.log(`  Batches:   ${BATCHES.length} × ${TXS_PER_BATCH} txs`);
  console.log('═══════════════════════════════════════════════════════════\n');

  const allTxRecords: TxRecord[] = [];
  const allNoteRecords: NoteConsumptionRecord[] = [];
  const issues: string[] = [];
  const reportStartTime = new Date();
  let globalIndex = 0;

  // Prover health monitor: probe the delegated prover once up front,
  // then accumulate per-tx samples during the batch loop.
  const proverMonitor = new ProverHealthMonitor();
  console.log(`Probing delegated prover: ${config.miden.remoteProverUrl}`);
  await proverMonitor.probeDelegatedProver(config.miden.remoteProverUrl);

  // NTL endpoint pre-flight probe. Observational only — run proceeds
  // either way, but an unreachable endpoint gets promoted to a banner
  // so the NTL delivery failures later in the run are interpreted as
  // infrastructure, not a client bug.
  console.log(`Probing NTL endpoint: ${config.miden.ntlEndpointUrl}`);
  const ntlProbe = await probeNtlEndpoint(config.miden.ntlEndpointUrl);
  console.log(
    `  NTL probe: ${ntlProbe.reachable ? 'reachable' : 'UNREACHABLE'}` +
      (ntlProbe.probeLatencyMs != null ? ` (${ntlProbe.probeLatencyMs}ms)` : '') +
      (ntlProbe.error ? ` — ${ntlProbe.error}` : ''),
  );

  // Sync sender before starting
  console.log('Syncing sender wallet...');
  await senderCli.sync();

  // ── Execute batches ─────────────────────────────────────

  for (const batch of BATCHES) {
    console.log(`\n┌─────────────────────────────────────────────┐`);
    console.log(`│ Batch: ${batch.name.padEnd(37)}│`);
    console.log(`│ Proving: ${batch.provingMethod.padEnd(35)}│`);
    console.log(`│ Note Type: ${batch.noteType.padEnd(33)}│`);
    console.log(`└─────────────────────────────────────────────┘`);

    for (let i = 0; i < TXS_PER_BATCH; i++) {
      globalIndex++;
      const txLabel = `[${globalIndex}/40]`;
      const assetStr = `${AMOUNT_PER_TX}::${faucetHexId}`;

      console.log(`  ${txLabel} Sending ${batch.noteType} note (${batch.provingMethod} proving)...`);

      const startTime = new Date();
      try {
        // Sync before each send to ensure fresh state
        await senderCli.sync();

        const result = await senderCli.send({
          sender: senderId,
          target: recipientId,
          asset: assetStr,
          noteType: batch.noteType,
          delegateProving: batch.provingMethod === 'delegated',
          force: true,
        });

        const sendEndTime = new Date();
        const provingMs = sendEndTime.getTime() - startTime.getTime();
        const noteId = result.outputNoteIds[0] ?? '';

        // Option A: wait for the tx to land in a block before stopping
        // the stopwatch. This mirrors what a real wallet UI shows as
        // "transaction complete" — submit alone isn't enough, the user
        // waits for confirmation. Timeout is classified as a confirmation
        // error, not a proving error, so it doesn't pollute the prover
        // monitor's baseline or cluster detection.
        let confirmation = { confirmed: false, elapsedMs: 0 };
        if (noteId) {
          confirmation = await waitForTxConfirmation(
            senderCli,
            noteId,
            config.thresholds.txLatencyMs,
          );
        }

        const endTime = new Date();
        const durationMs = endTime.getTime() - startTime.getTime();
        const confirmError =
          noteId && !confirmation.confirmed
            ? `Block confirmation timeout after ${Math.round(confirmation.elapsedMs / 1000)}s`
            : undefined;

        const record: TxRecord = {
          index: globalIndex,
          batch: batch.name,
          provingMethod: batch.provingMethod,
          noteType: batch.noteType,
          transactionId: result.transactionId,
          outputNoteId: noteId,
          startTime,
          endTime,
          durationMs,
          provingMs,
          error: confirmError,
        };
        allTxRecords.push(record);

        // Prover monitor sees CLI-subprocess time only (provingMs), so
        // confirmation wait never skews the baseline or clusters. A
        // confirmation timeout is attached as a non-proving error so
        // `isProvingError` ignores it for cluster detection.
        proverMonitor.record({
          index: globalIndex,
          batch: batch.name,
          method: batch.provingMethod,
          durationMs: provingMs,
          error: confirmError,
        });

        // Track note for consumption monitoring regardless — the note
        // might still commit during the later monitoring phase even if
        // this in-loop wait timed out.
        if (noteId) {
          allNoteRecords.push({
            noteId,
            txIndex: globalIndex,
            batch: batch.name,
            noteType: batch.noteType,
            sentAt: endTime,
            status: 'pending',
          });
        }

        if (confirmError) {
          console.log(
            `  ${txLabel} ⚠️  submitted but ${confirmError} (proving ${provingMs.toLocaleString()}ms)`,
          );
          issues.push(`Tx #${globalIndex} (${batch.name}): ${confirmError}`);
        } else {
          console.log(
            `  ${txLabel} ✅ ${durationMs.toLocaleString()}ms ` +
              `(proving ${provingMs.toLocaleString()}ms + confirm ${confirmation.elapsedMs.toLocaleString()}ms) — ` +
              `tx: ${result.transactionId.slice(0, 18)}... note: ${noteId.slice(0, 18)}...`,
          );
        }
      } catch (err: any) {
        const endTime = new Date();
        const durationMs = endTime.getTime() - startTime.getTime();
        const errorMsg = err.message?.slice(0, 200) ?? String(err);

        allTxRecords.push({
          index: globalIndex,
          batch: batch.name,
          provingMethod: batch.provingMethod,
          noteType: batch.noteType,
          transactionId: '',
          outputNoteId: '',
          startTime,
          endTime,
          durationMs,
          provingMs: durationMs,
          error: errorMsg,
        });
        proverMonitor.record({
          index: globalIndex,
          batch: batch.name,
          method: batch.provingMethod,
          durationMs,
          error: errorMsg,
        });

        console.log(`  ${txLabel} ❌ FAILED (${durationMs.toLocaleString()}ms): ${errorMsg.slice(0, 100)}`);
        issues.push(`Tx #${globalIndex} (${batch.name}) failed: ${errorMsg.slice(0, 150)}`);
      }
    }

    // Private notes rely on NTL for delivery — no manual export/import.
    // The recipient will fetch private notes via `notes --fetch` (NTL)
    // during the consumption monitoring phase. If NTL fails to deliver,
    // that's a real finding this test should surface.
  }

  // Sync sender to finalize all submitted txs
  await senderCli.sync();

  // ── Note consumption monitoring ───────────────────────────

  console.log('\n═══════════════════════════════════════════════════════════');
  console.log('  Note Consumption Monitoring');
  console.log('═══════════════════════════════════════════════════════════\n');

  const pendingNotes = allNoteRecords.filter(n => n.status === 'pending');
  if (pendingNotes.length > 0) {
    const pendingPrivate = pendingNotes.filter(n => n.noteType === 'private').length;
    const pendingPublic = pendingNotes.filter(n => n.noteType === 'public').length;
    console.log(`Monitoring ${pendingNotes.length} notes (${pendingPublic} public, ${pendingPrivate} private via NTL)...\n`);

    // Wait for notes to commit on-chain (at least 1 block cycle)
    console.log('Waiting 30s for notes to commit on-chain...');
    await sleep(30_000);

    // Try consuming notes on recipient side
    // Public notes: recipient discovers via sync (on-chain data)
    // Private notes: recipient discovers via NTL fetch (off-chain delivery)
    // If NTL fails for private notes, they will be flagged as missing/stuck
    await monitorNoteConsumption(recipientCli, recipientId, allNoteRecords, issues);
  }

  // ── Check for "Expected" state notes (known NTL issue) ─────

  console.log('\n═══════════════════════════════════════════════════════════');
  console.log('  Expected State Detection (Known NTL Issue)');
  console.log('═══════════════════════════════════════════════════════════\n');

  // Sync sender and check for notes stuck in "Expected" state
  await senderCli.sync();
  const senderNotesOutput = await senderCli.notesList('expected');
  const expectedNoteIds: string[] = [];
  const expectedMatches = senderNotesOutput.matchAll(/(0x[0-9a-fA-F]{64})/g);
  for (const m of expectedMatches) {
    expectedNoteIds.push(m[1]);
  }

  // Cross-reference with our tracked notes
  const stuckExpected = allNoteRecords.filter(n =>
    expectedNoteIds.includes(n.noteId),
  );

  if (stuckExpected.length > 0) {
    console.log(`⚠️  ${stuckExpected.length} notes stuck in "Expected" state (known NTL issue #72):`);
    for (const n of stuckExpected) {
      console.log(`   - Tx #${n.txIndex} (${n.noteType}): ${n.noteId.slice(0, 24)}...`);
      issues.push(
        `EXPECTED_STATE: Tx #${n.txIndex} (${n.noteType}) note stuck in Expected state — ${n.noteId} (ref: 0xMiden/note-transport-service#72)`
      );
    }
  } else if (expectedNoteIds.length > 0) {
    console.log(`ℹ️  ${expectedNoteIds.length} unrelated notes in Expected state (not from this test run)`);
  } else {
    console.log('✅ No notes stuck in Expected state');
  }

  // ── NTL delivery check for private notes ──────────────────

  console.log('\n═══════════════════════════════════════════════════════════');
  console.log('  NTL Delivery Report (Private Notes)');
  console.log('═══════════════════════════════════════════════════════════\n');

  const privateNotes = allNoteRecords.filter(n => n.noteType === 'private');
  const publicNotes = allNoteRecords.filter(n => n.noteType === 'public');

  const privateReceived = privateNotes.filter(n => n.status === 'consumed');
  const privateMissing = privateNotes.filter(n => n.status !== 'consumed');
  const publicReceived = publicNotes.filter(n => n.status === 'consumed');
  const publicMissing = publicNotes.filter(n => n.status !== 'consumed');

  console.log(`Private notes: ${privateReceived.length}/${privateNotes.length} received`);
  console.log(`Public notes:  ${publicReceived.length}/${publicNotes.length} received`);

  if (privateMissing.length > 0) {
    console.log(`\n⚠️  ${privateMissing.length} private notes NOT received (potential NTL issue):`);
    for (const n of privateMissing) {
      console.log(`   - Tx #${n.txIndex}: ${n.noteId.slice(0, 24)}... (${n.batch})`);
      issues.push(`NTL: Private note from tx #${n.txIndex} not received — ${n.noteId}`);
    }
  }

  if (publicMissing.length > 0) {
    console.log(`\n⚠️  ${publicMissing.length} public notes NOT consumed:`);
    for (const n of publicMissing) {
      console.log(`   - Tx #${n.txIndex}: ${n.noteId.slice(0, 24)}... (${n.batch})`);
    }
  }

  // ── Build report ──────────────────────────────────────────

  const reportEndTime = new Date();
  const batchSummaries = buildBatchSummaries(allTxRecords);

  // Finalize prover health diagnostic with configured hard timeout.
  const proverDiagnostic = proverMonitor.finalize(config.thresholds.provingTimeoutMs);
  if (proverDiagnostic.banner) {
    issues.unshift(`PROVER: ${proverDiagnostic.banner}`);
  }

  // If the pre-flight NTL probe flagged the endpoint as unreachable,
  // surface it at the top of the issues list so downstream consumers
  // (scheduler, root-cause) see it without digging into the section.
  if (ntlProbe.checked && !ntlProbe.reachable) {
    issues.unshift(
      `NTL: endpoint UNREACHABLE at ${ntlProbe.endpoint}` +
        (ntlProbe.error ? ` — ${ntlProbe.error}` : ''),
    );
  }

  const report: MatrixReport = {
    startTime: reportStartTime,
    endTime: reportEndTime,
    totalDurationMs: reportEndTime.getTime() - reportStartTime.getTime(),
    transactions: allTxRecords,
    noteConsumption: allNoteRecords,
    batchSummaries,
    ntlReport: {
      totalSent: allNoteRecords.length,
      totalReceived: allNoteRecords.filter(n => n.status === 'consumed').length,
      missing: [...privateMissing, ...publicMissing],
      delayed: allNoteRecords.filter(n =>
        n.status === 'consumed' &&
        n.consumptionMs !== undefined &&
        n.consumptionMs > STUCK_THRESHOLD_MS
      ),
    },
    expectedStateNotes: stuckExpected.map(n => n.noteId),
    issues,
    proverDiagnostic,
    ntlProbe,
    extensionWallet: config.extensionWallet,
  };

  // ── Print summary ─────────────────────────────────────────

  printReport(report);

  return report;
}

// ── Note consumption monitoring ─────────────────────────────

async function monitorNoteConsumption(
  recipientCli: MidenCli,
  recipientId: string,
  noteRecords: NoteConsumptionRecord[],
  issues: string[],
): Promise<void> {
  const startTime = Date.now();
  const maxWait = PROBLEM_THRESHOLD_MS + 60_000; // 21 minutes total max
  let attempt = 0;

  while (Date.now() - startTime < maxWait) {
    attempt++;
    const pending = noteRecords.filter(n => n.status === 'pending');
    if (pending.length === 0) break;

    console.log(`  [Attempt ${attempt}] Syncing recipient... (${pending.length} notes pending)`);

    try {
      await recipientCli.sync();

      // Fetch private notes via NTL — the standard delivery path.
      // When sender calls `send --note-type private`, miden-client submits
      // the note metadata to the NTL endpoint. The recipient pulls it here.
      try {
        await recipientCli.notesFetch();
      } catch (fetchErr: any) {
        console.log(`  ⚠️  NTL fetch error: ${(fetchErr.message ?? '').slice(0, 100)}`);
        issues.push(`NTL_FETCH_ERROR: ${(fetchErr.message ?? '').slice(0, 150)}`);
      }

      // Check which of our tracked notes are now in the consumed list
      const consumedOutput = await recipientCli.notesList('consumed');
      const now = new Date();
      let newlyMatched = 0;
      for (const record of pending) {
        if (consumedOutput.includes(record.noteId)) {
          record.status = 'consumed';
          record.consumedAt = now;
          record.consumptionMs = now.getTime() - record.sentAt.getTime();
          newlyMatched++;
        }
      }
      if (newlyMatched > 0) {
        console.log(`  ✅ Matched ${newlyMatched} notes as consumed`);
      }

      // Try to consume any consumable notes
      try {
        const consumeResult = await recipientCli.consumeNotes({
          accountId: recipientId,
          force: true,
        });

        if (consumeResult.consumedCount > 0) {
          console.log(`  ✅ Consumed ${consumeResult.consumedCount} new notes (tx: ${consumeResult.transactionId.slice(0, 18)}...)`);
          // After consuming, sync and re-check consumed list
          await recipientCli.sync();
          const postConsumeOutput = await recipientCli.notesList('consumed');
          const nowAfterConsume = new Date();
          for (const record of noteRecords.filter(n => n.status === 'pending')) {
            if (postConsumeOutput.includes(record.noteId)) {
              record.status = 'consumed';
              record.consumedAt = nowAfterConsume;
              record.consumptionMs = nowAfterConsume.getTime() - record.sentAt.getTime();
            }
          }
        }
      } catch (err: any) {
        const msg = err.message ?? '';
        if (!msg.includes('does not contain') && !msg.includes('No consumable') && !msg.includes('no notes')) {
          console.log(`  ⚠️  Consume error: ${msg.slice(0, 100)}`);
        }
      }

      if (noteRecords.filter(n => n.status === 'pending').length === 0) break;
    } catch (err: any) {
      console.log(`  ⚠️  Sync error: ${err.message?.slice(0, 100)}`);
    }

    // Check for stuck/problem notes
    const now = Date.now();
    for (const record of noteRecords) {
      if (record.status !== 'pending') continue;
      const elapsed = now - record.sentAt.getTime();

      if (elapsed > PROBLEM_THRESHOLD_MS) {
        record.status = 'problem';
        issues.push(
          `PROBLEM: Note from tx #${record.txIndex} (${record.noteType}) stuck for >${Math.round(elapsed / 60000)}min — ${record.noteId}`
        );
        console.log(`  🔴 Tx #${record.txIndex} note PROBLEM (>${Math.round(elapsed / 60000)}min): ${record.noteId.slice(0, 24)}...`);
      } else if (elapsed > STUCK_THRESHOLD_MS) {
        console.log(`  🟡 Tx #${record.txIndex} note STUCK (>${Math.round(elapsed / 60000)}min): ${record.noteId.slice(0, 24)}...`);
      }
    }

    const remaining = noteRecords.filter(n => n.status === 'pending');
    if (remaining.length === 0) break;

    // Wait before next poll
    await sleep(NOTE_POLL_INTERVAL_MS);
  }

  // Final status for any still-pending notes
  for (const record of noteRecords) {
    if (record.status === 'pending') {
      const elapsed = Date.now() - record.sentAt.getTime();
      if (elapsed > PROBLEM_THRESHOLD_MS) {
        record.status = 'problem';
        issues.push(`PROBLEM: ${record.noteType} note from tx #${record.txIndex} never consumed after ${Math.round(elapsed / 60000)}min`);
      } else if (elapsed > STUCK_THRESHOLD_MS) {
        record.status = 'stuck';
        issues.push(`STUCK: ${record.noteType} note from tx #${record.txIndex} not consumed after ${Math.round(elapsed / 60000)}min`);
      } else {
        record.status = 'missing';
        issues.push(`MISSING: ${record.noteType} note from tx #${record.txIndex} not found by recipient`);
      }
    }
  }
}

// ── Batch summary computation ───────────────────────────────

function buildBatchSummaries(txRecords: TxRecord[]): BatchSummary[] {
  const summaries: BatchSummary[] = [];

  for (const batch of BATCHES) {
    const batchTxs = txRecords.filter(tx => tx.batch === batch.name);
    const successful = batchTxs.filter(tx => !tx.error);
    const durations = successful.map(tx => tx.durationMs);

    summaries.push({
      name: batch.name,
      provingMethod: batch.provingMethod,
      noteType: batch.noteType,
      totalTxs: batchTxs.length,
      successfulTxs: successful.length,
      failedTxs: batchTxs.length - successful.length,
      avgDurationMs: durations.length > 0
        ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length)
        : 0,
      minDurationMs: durations.length > 0 ? Math.min(...durations) : 0,
      maxDurationMs: durations.length > 0 ? Math.max(...durations) : 0,
      durations,
    });
  }

  return summaries;
}

// ── Report printing ─────────────────────────────────────────

function printReport(report: MatrixReport): void {
  console.log('\n\n═══════════════════════════════════════════════════════════');
  console.log('  TRANSACTION MATRIX RESULTS');
  console.log('═══════════════════════════════════════════════════════════');
  console.log(`  Total Duration: ${formatDuration(report.totalDurationMs)}`);
  console.log(`  Transactions:   ${report.transactions.length} total`);
  console.log(`  Successful:     ${report.transactions.filter(t => !t.error).length}`);
  console.log(`  Failed:         ${report.transactions.filter(t => t.error).length}`);
  console.log('');

  // Proving speed summary
  const delegatedTxs = report.transactions.filter(t => !t.error && t.provingMethod === 'delegated');
  const localTxs = report.transactions.filter(t => !t.error && t.provingMethod === 'local');

  if (delegatedTxs.length > 0) {
    const durations = delegatedTxs.map(t => t.durationMs);
    console.log(`  Delegated Proving: ${formatDuration(avg(durations))}`);
    console.log(`  👉 (${formatDuration(Math.min(...durations))}–${formatDuration(Math.max(...durations))} range) Delegated proving`);
  }
  if (localTxs.length > 0) {
    const durations = localTxs.map(t => t.durationMs);
    console.log(`  Local Proving: ${formatDuration(avg(durations))}`);
    console.log(`  👉 (${formatDuration(Math.min(...durations))}–${formatDuration(Math.max(...durations))} range) Local proving`);
  }

  // Per-transaction breakdown
  console.log('\n  Per-Transaction Speed:');
  if (delegatedTxs.length > 0) {
    console.log(`    Delegated Proving (${delegatedTxs.length} txs):`);
    for (const tx of delegatedTxs) {
      console.log(`      Tx #${tx.index} (${tx.noteType}): ${formatDuration(tx.durationMs)}`);
    }
  }
  if (localTxs.length > 0) {
    console.log(`    Local Proving (${localTxs.length} txs):`);
    for (const tx of localTxs) {
      console.log(`      Tx #${tx.index} (${tx.noteType}): ${formatDuration(tx.durationMs)}`);
    }
  }
  const failedTxs = report.transactions.filter(t => t.error);
  if (failedTxs.length > 0) {
    console.log(`    Failed (${failedTxs.length} txs):`);
    for (const tx of failedTxs) {
      console.log(`      Tx #${tx.index} (${tx.provingMethod}/${tx.noteType}): ❌ ${tx.error?.slice(0, 80)}`);
    }
  }

  // Note consumption
  console.log('\n  Note Consumption:');
  const consumed = report.noteConsumption.filter(n => n.status === 'consumed');
  const stuck = report.noteConsumption.filter(n => n.status === 'stuck');
  const problem = report.noteConsumption.filter(n => n.status === 'problem');
  const missing = report.noteConsumption.filter(n => n.status === 'missing');
  console.log(`    Consumed: ${consumed.length}  Stuck: ${stuck.length}  Problem: ${problem.length}  Missing: ${missing.length}`);

  if (consumed.length > 0) {
    const times = consumed.map(n => n.consumptionMs!);
    console.log(`    Avg consumption time: ${formatDuration(avg(times))}`);
    console.log(`    Max consumption time: ${formatDuration(Math.max(...times))}`);
  }

  // NTL
  console.log('\n  NTL Delivery:');
  if (report.ntlProbe?.checked) {
    const probeStatus = report.ntlProbe.reachable ? 'reachable' : 'UNREACHABLE';
    const latency =
      report.ntlProbe.probeLatencyMs != null ? ` (${report.ntlProbe.probeLatencyMs}ms)` : '';
    console.log(`    Endpoint probe: ${probeStatus}${latency}`);
  }
  console.log(`    Sent: ${report.ntlReport.totalSent}  Received: ${report.ntlReport.totalReceived}  Missing: ${report.ntlReport.missing.length}`);

  // Prover health diagnostic
  if (report.proverDiagnostic) {
    const d = report.proverDiagnostic;
    console.log(`\n  Prover Health: ${d.severity.toUpperCase()}`);
    if (d.banner) console.log(`    ${d.banner}`);
    console.log(
      `    Delegated probe: ${d.delegatedHealth.reachable ? 'reachable' : 'UNREACHABLE'}` +
        (d.delegatedHealth.probeLatencyMs != null ? ` (${d.delegatedHealth.probeLatencyMs}ms)` : ''),
    );
    console.log(
      `    Signals — slow:${d.slowOutliers.length} severe:${d.severeOutliers.length} ` +
        `timeout-warn:${d.timeoutWarnings.length} clusters:${d.clusteredFailures.length} ` +
        `local-crashes:${d.localProverCrashes.length} degraded:${d.degradation.length}`,
    );
  }

  // Expected state notes
  if (report.expectedStateNotes.length > 0) {
    console.log(`\n  ⚠️  Expected State Notes (Known NTL Issue #72): ${report.expectedStateNotes.length}`);
    for (const noteId of report.expectedStateNotes) {
      console.log(`    • ${noteId.slice(0, 32)}...`);
    }
  }

  // Issues
  if (report.issues.length > 0) {
    console.log(`\n  ⚠️  Issues (${report.issues.length}):`);
    for (const issue of report.issues) {
      console.log(`    • ${issue}`);
    }
  }

  console.log('\n═══════════════════════════════════════════════════════════\n');
}

// ── Slack report formatter ──────────────────────────────────

export function formatSlackReport(report: MatrixReport): string {
  const successCount = report.transactions.filter(t => !t.error).length;
  const failCount = report.transactions.filter(t => t.error).length;
  const sections: string[] = [];

  // ── Header ─────────────────────────────────────────────────
  const headerLines: string[] = [];
  headerLines.push(`*Transaction Matrix Test Report*`);
  headerLines.push(`• Date: ${report.startTime.toLocaleString()}`);
  headerLines.push(`• Duration: ${formatDuration(report.totalDurationMs)}`);
  if (report.proverDiagnostic?.severity === 'critical' && report.proverDiagnostic.banner) {
    headerLines.push(`• ${report.proverDiagnostic.banner}`);
  }
  if (report.ntlProbe?.checked && !report.ntlProbe.reachable) {
    headerLines.push(
      `• NTL ENDPOINT UNREACHABLE: ${report.ntlProbe.endpoint}` +
        (report.ntlProbe.error ? ` (${report.ntlProbe.error})` : ''),
    );
  }
  sections.push(headerLines.join('\n'));

  // ── Overall ────────────────────────────────────────────────
  const overallLines: string[] = [];
  overallLines.push(`*Overall*`);
  overallLines.push(`• Successful: ${successCount}/${report.transactions.length}`);
  overallLines.push(`• Failed: ${failCount}`);
  sections.push(overallLines.join('\n'));

  // ── Transaction Speed ──────────────────────────────────────
  // Reports total wall clock from send start through on-chain block
  // confirmation (Option A), so the numbers are comparable to what
  // an extension wallet user sees in their UI. A separate
  // "Extension Wallet (user-observed)" sub-section shows the
  // configured real-user numbers side-by-side for calibration.
  const delegatedTxs = report.transactions.filter(t => !t.error && t.provingMethod === 'delegated');
  const localTxs = report.transactions.filter(t => !t.error && t.provingMethod === 'local');

  if (delegatedTxs.length > 0 || localTxs.length > 0) {
    const speedLines: string[] = [];
    speedLines.push(`*Transaction Speed*`);
    speedLines.push(`_CLI Matrix (submit through block confirmation):_`);
    if (delegatedTxs.length > 0) {
      const durations = delegatedTxs.map(t => t.durationMs);
      speedLines.push(
        `• Delegated: avg ${formatDuration(avg(durations))} (range ${formatDuration(Math.min(...durations))}–${formatDuration(Math.max(...durations))})`,
      );
    }
    if (localTxs.length > 0) {
      const durations = localTxs.map(t => t.durationMs);
      speedLines.push(
        `• Local: avg ${formatDuration(avg(durations))} (range ${formatDuration(Math.min(...durations))}–${formatDuration(Math.max(...durations))})`,
      );
    }

    const ext = report.extensionWallet;
    if (ext) {
      speedLines.push('');
      speedLines.push(`_Extension Wallet (user-observed):_`);
      speedLines.push(
        `• Delegated: avg ${formatDuration(ext.delegated.avgMs)} (range ${formatDuration(ext.delegated.minMs)}–${formatDuration(ext.delegated.maxMs)})`,
      );
      speedLines.push(
        `• Local: avg ${formatDuration(ext.local.avgMs)} (range ${formatDuration(ext.local.minMs)}–${formatDuration(ext.local.maxMs)})`,
      );
    }

    sections.push(speedLines.join('\n'));
  }

  // ── Prover Health Diagnostic ───────────────────────────────
  if (report.proverDiagnostic) {
    sections.push(formatProverDiagnosticSection(report.proverDiagnostic, formatDuration));
  }

  // ── Per-Transaction Speed ──────────────────────────────────
  const perTxLines: string[] = [];
  perTxLines.push(`*Per-Transaction Speed*`);
  if (delegatedTxs.length > 0) {
    perTxLines.push(`_Delegated Proving (${delegatedTxs.length} txs):_`);
    for (const tx of delegatedTxs) {
      perTxLines.push(`• Tx #${tx.index} (${tx.noteType}): ${formatDuration(tx.durationMs)}`);
    }
  }
  if (localTxs.length > 0) {
    if (delegatedTxs.length > 0) perTxLines.push('');
    perTxLines.push(`_Local Proving (${localTxs.length} txs):_`);
    for (const tx of localTxs) {
      perTxLines.push(`• Tx #${tx.index} (${tx.noteType}): ${formatDuration(tx.durationMs)}`);
    }
  }
  const failedTxs = report.transactions.filter(t => t.error);
  if (failedTxs.length > 0) {
    perTxLines.push('');
    perTxLines.push(`_Failed (${failedTxs.length} txs):_`);
    for (const tx of failedTxs) {
      perTxLines.push(
        `• Tx #${tx.index} (${tx.provingMethod}/${tx.noteType}): ${tx.error?.slice(0, 80)}`,
      );
    }
  }
  sections.push(perTxLines.join('\n'));

  // ── Note Consumption ───────────────────────────────────────
  const consumed = report.noteConsumption.filter(n => n.status === 'consumed');
  const stuck = report.noteConsumption.filter(n => n.status === 'stuck');
  const problem = report.noteConsumption.filter(n => n.status === 'problem');
  const missingNotes = report.noteConsumption.filter(n => n.status === 'missing');

  const publicNotes = report.noteConsumption.filter(n => n.noteType === 'public');
  const publicConsumed = publicNotes.filter(n => n.status === 'consumed');
  const publicConsumptionTimes = publicConsumed
    .filter(n => n.consumptionMs != null)
    .map(n => n.consumptionMs!);

  const privateNotesAll = report.noteConsumption.filter(n => n.noteType === 'private');
  const privateConsumedAll = privateNotesAll.filter(n => n.status === 'consumed');
  const privateConsumptionTimes = privateConsumedAll
    .filter(n => n.consumptionMs != null)
    .map(n => n.consumptionMs!);

  const consumptionLines: string[] = [];
  consumptionLines.push(`*Note Consumption*`);
  consumptionLines.push(`• Consumed: ${consumed.length}/${report.noteConsumption.length}`);
  consumptionLines.push(`• Stuck (>5min): ${stuck.length}`);
  consumptionLines.push(`• Problem (>20min): ${problem.length}`);
  consumptionLines.push(`• Missing: ${missingNotes.length}`);

  if (publicConsumed.length > 0) {
    consumptionLines.push('');
    consumptionLines.push(`_Public Notes (${publicConsumed.length}/${publicNotes.length} consumed):_`);
    consumptionLines.push(`• Avg: ${formatDuration(avg(publicConsumptionTimes))}`);
    consumptionLines.push(`• Min: ${formatDuration(Math.min(...publicConsumptionTimes))}`);
    consumptionLines.push(`• Max: ${formatDuration(Math.max(...publicConsumptionTimes))}`);
  } else if (publicNotes.length > 0) {
    consumptionLines.push('');
    consumptionLines.push(`_Public Notes: 0/${publicNotes.length} consumed_`);
  }

  if (privateConsumedAll.length > 0) {
    consumptionLines.push('');
    consumptionLines.push(
      `_Private Notes (${privateConsumedAll.length}/${privateNotesAll.length} consumed):_`,
    );
    consumptionLines.push(`• Avg: ${formatDuration(avg(privateConsumptionTimes))}`);
    consumptionLines.push(`• Min: ${formatDuration(Math.min(...privateConsumptionTimes))}`);
    consumptionLines.push(`• Max: ${formatDuration(Math.max(...privateConsumptionTimes))}`);
  } else if (privateNotesAll.length > 0) {
    consumptionLines.push('');
    consumptionLines.push(
      `_Private Notes: 0/${privateNotesAll.length} consumed (NTL delivery failure)_`,
    );
  }

  if (consumed.length > 0) {
    const allTimes = consumed.filter(n => n.consumptionMs != null).map(n => n.consumptionMs!);
    if (allTimes.length > 0) {
      const sorted = [...allTimes].sort((a, b) => a - b);
      const median = sorted[Math.floor(sorted.length / 2)];
      consumptionLines.push('');
      consumptionLines.push(`_Overall:_`);
      consumptionLines.push(`• Avg: ${formatDuration(avg(allTimes))}`);
      consumptionLines.push(`• Median: ${formatDuration(median)}`);
      consumptionLines.push(`• Max: ${formatDuration(Math.max(...allTimes))}`);
    }
  }
  sections.push(consumptionLines.join('\n'));

  // ── NTL Delivery ───────────────────────────────────────────
  const privateNotes = report.noteConsumption.filter(n => n.noteType === 'private');
  const privateConsumed = privateNotes.filter(n => n.status === 'consumed');
  const privateMissing = privateNotes.filter(n => n.status !== 'consumed');

  const ntlLines: string[] = [];
  ntlLines.push(`*NTL Delivery (Private Notes)*`);
  if (report.ntlProbe?.checked) {
    if (report.ntlProbe.reachable) {
      const probeLatency =
        report.ntlProbe.probeLatencyMs != null
          ? ` (${report.ntlProbe.probeLatencyMs}ms)`
          : '';
      ntlLines.push(`• Endpoint probe: reachable${probeLatency}`);
    } else {
      ntlLines.push(
        `• Endpoint probe: UNREACHABLE — \`${report.ntlProbe.endpoint}\`` +
          (report.ntlProbe.error ? ` (${report.ntlProbe.error})` : ''),
      );
    }
  }
  ntlLines.push(`• Sent: ${privateNotes.length}`);
  ntlLines.push(`• Received: ${privateConsumed.length}`);
  ntlLines.push(`• Missing: ${privateMissing.length}`);

  if (privateMissing.length > 0) {
    ntlLines.push('');
    ntlLines.push(`_Missing private notes:_`);
    for (const n of privateMissing.slice(0, 10)) {
      ntlLines.push(
        `• Tx #${n.txIndex} (${n.batch}): \`${n.noteId.slice(0, 24)}...\` — status: ${n.status}`,
      );
    }
    if (privateMissing.length > 10) {
      ntlLines.push(`• ... and ${privateMissing.length - 10} more`);
    }
  }
  sections.push(ntlLines.join('\n'));

  // ── Expected State Notes ───────────────────────────────────
  if (report.expectedStateNotes.length > 0) {
    const expectedLines: string[] = [];
    expectedLines.push(`*Expected State Notes (Known NTL Issue — 0xMiden/note-transport-service#72)*`);
    expectedLines.push(
      `• ${report.expectedStateNotes.length} notes stuck in Expected state — NTL failed to deliver payload.`,
    );
    expectedLines.push(
      `• When NTL delivery fails, the full note payload is lost in transit. Neither sender nor recipient retains a copy.`,
    );
    for (const noteId of report.expectedStateNotes.slice(0, 5)) {
      expectedLines.push(`• \`${noteId.slice(0, 24)}...\``);
    }
    if (report.expectedStateNotes.length > 5) {
      expectedLines.push(`• ... and ${report.expectedStateNotes.length - 5} more`);
    }
    sections.push(expectedLines.join('\n'));
  }

  // ── Issues ─────────────────────────────────────────────────
  if (report.issues.length > 0) {
    const issueLines: string[] = [];
    issueLines.push(`*Issues (${report.issues.length})*`);
    for (const issue of report.issues.slice(0, 15)) {
      issueLines.push(`• ${issue}`);
    }
    if (report.issues.length > 15) {
      issueLines.push(`• ... and ${report.issues.length - 15} more`);
    }
    sections.push(issueLines.join('\n'));
  }

  return sections.join('\n\n') + '\n';
}

// ── Helpers ─────────────────────────────────────────────────

async function resolveFaucetHexId(faucetUrl: string): Promise<string> {
  const res = await fetch(`${faucetUrl}/config.json`);
  let config: any = await res.json();
  if (typeof config === 'string') config = JSON.parse(config);

  const metaRes = await fetch(`${config.api_url}/get_metadata`);
  const meta: any = await metaRes.json();

  // The metadata has the faucet ID in bech32 format, but the CLI
  // needs the hex format. Try to get it from the notes list or
  // use a known mapping.
  // From our earlier observations, the hex faucet ID is:
  // 0x37d5977a8e16d8205a360820f0230f
  // But let's try to derive it or use a configured value.

  // Check if the env has it configured
  const envFaucetId = process.env.MIDEN_FAUCET_ACCOUNT_ID ?? '';
  if (envFaucetId.startsWith('0x')) return envFaucetId;

  // For testnet, the faucet hex ID is known
  return '0x37d5977a8e16d8205a360820f0230f';
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  const mins = Math.floor(ms / 60000);
  const secs = Math.round((ms % 60000) / 1000);
  return `${mins}m ${secs}s`;
}

function avg(values: number[]): number {
  if (values.length === 0) return 0;
  return Math.round(values.reduce((a, b) => a + b, 0) / values.length);
}

function sleep(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms));
}

/**
 * Poll the sender's CLI until the output note ID appears in the
 * committed notes list (i.e. its containing tx has landed in a
 * block), or until the timeout expires.
 *
 * This is what distinguishes Option A's "submit through confirmation"
 * measurement from the old "submit only" measurement — real wallet
 * UIs report "complete" on confirmation, not on RPC submit.
 */
async function waitForTxConfirmation(
  cli: MidenCli,
  outputNoteId: string,
  timeoutMs: number,
): Promise<{ confirmed: boolean; elapsedMs: number }> {
  const startMs = Date.now();
  const pollIntervalMs = 2_000;
  while (Date.now() - startMs < timeoutMs) {
    try {
      await cli.sync();
      const committedOutput = await cli.notesList('committed');
      if (committedOutput.includes(outputNoteId)) {
        return { confirmed: true, elapsedMs: Date.now() - startMs };
      }
    } catch {
      // transient sync/list error — keep polling until timeout
    }
    await sleep(pollIntervalMs);
  }
  return { confirmed: false, elapsedMs: Date.now() - startMs };
}

// ── Exported for scheduler use ─────────────────────────────

export { runTransactionMatrix };
export type { MatrixReport, TxRecord, NoteConsumptionRecord, BatchSummary };

/**
 * Format a per-transaction speed breakdown for a Slack thread reply.
 * Includes note consumption time for each transaction.
 */
export function formatPerTxSpeedBreakdown(report: MatrixReport): string {
  let msg = `*📊 Per-Transaction Speed & Note Consumption Breakdown*\n`;
  msg += `_${report.transactions.length} transactions across ${report.batchSummaries.length} batches_\n\n`;

  // Build a lookup: outputNoteId → NoteConsumptionRecord
  const noteByTx = new Map<number, NoteConsumptionRecord>();
  for (const n of report.noteConsumption) {
    noteByTx.set(n.txIndex, n);
  }

  for (const batch of report.batchSummaries) {
    const batchTxs = report.transactions.filter(t => t.batch === batch.name);
    const successful = batchTxs.filter(t => !t.error);
    const failed = batchTxs.filter(t => t.error);

    // Batch note consumption stats
    const batchNotes = batchTxs.map(t => noteByTx.get(t.index)).filter(Boolean) as NoteConsumptionRecord[];
    const batchConsumed = batchNotes.filter(n => n.status === 'consumed');
    const batchConsumptionTimes = batchConsumed.filter(n => n.consumptionMs != null).map(n => n.consumptionMs!);

    msg += `*${batch.name}* (${successful.length}/${batchTxs.length} passed)\n`;
    msg += `Send speed — Avg: ${formatDuration(batch.avgDurationMs)} | Min: ${formatDuration(batch.minDurationMs)} | Max: ${formatDuration(batch.maxDurationMs)}\n`;
    if (batchConsumptionTimes.length > 0) {
      msg += `Note consumption — ${batchConsumed.length}/${batchNotes.length} consumed | Avg: ${formatDuration(avg(batchConsumptionTimes))} | Max: ${formatDuration(Math.max(...batchConsumptionTimes))}\n`;
    } else if (batchNotes.length > 0) {
      msg += `Note consumption — ${batchConsumed.length}/${batchNotes.length} consumed\n`;
    }

    for (const tx of successful) {
      const note = noteByTx.get(tx.index);
      let noteInfo = '';
      if (note) {
        if (note.status === 'consumed' && note.consumptionMs != null) {
          noteInfo = ` | note consumed: ${formatDuration(note.consumptionMs)}`;
        } else {
          noteInfo = ` | note: ${note.status}`;
        }
      }
      msg += `  ✅ Tx #${tx.index}: send ${formatDuration(tx.durationMs)}${noteInfo} — \`${tx.transactionId.slice(0, 18)}...\`\n`;
    }
    for (const tx of failed) {
      msg += `  ❌ Tx #${tx.index}: FAILED (${formatDuration(tx.durationMs)}) — ${tx.error?.slice(0, 60)}\n`;
    }
    msg += `\n`;
  }

  // Overall speed comparison
  const delegatedTxs = report.transactions.filter(t => !t.error && t.provingMethod === 'delegated');
  const localTxs = report.transactions.filter(t => !t.error && t.provingMethod === 'local');

  if (delegatedTxs.length > 0 && localTxs.length > 0) {
    const delegatedAvg = avg(delegatedTxs.map(t => t.durationMs));
    const localAvg = avg(localTxs.map(t => t.durationMs));
    const speedup = localAvg > 0 ? (localAvg / delegatedAvg).toFixed(1) : '—';
    msg += `*Speed Comparison:*\n`;
    msg += `Delegated avg: ${formatDuration(delegatedAvg)} | Local avg: ${formatDuration(localAvg)}\n`;
    msg += `Delegated is ${speedup}x faster than local proving\n`;
  }

  // Overall note consumption summary
  const allConsumed = report.noteConsumption.filter(n => n.status === 'consumed');
  const allConsumptionTimes = allConsumed.filter(n => n.consumptionMs != null).map(n => n.consumptionMs!);
  const allStuck = report.noteConsumption.filter(n => n.status === 'stuck');
  const allProblem = report.noteConsumption.filter(n => n.status === 'problem');
  const allMissing = report.noteConsumption.filter(n => n.status === 'missing');

  msg += `\n*Note Consumption Summary:*\n`;
  msg += `✅ Consumed: ${allConsumed.length}/${report.noteConsumption.length}`;
  if (allStuck.length > 0) msg += ` | 🟡 Stuck: ${allStuck.length}`;
  if (allProblem.length > 0) msg += ` | 🔴 Problem: ${allProblem.length}`;
  if (allMissing.length > 0) msg += ` | ❓ Missing: ${allMissing.length}`;
  msg += `\n`;

  if (allConsumptionTimes.length > 0) {
    const sorted = [...allConsumptionTimes].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    const p95Idx = Math.floor(sorted.length * 0.95);
    const p95 = sorted[Math.min(p95Idx, sorted.length - 1)];
    msg += `Avg: ${formatDuration(avg(allConsumptionTimes))} | Median: ${formatDuration(median)} | P95: ${formatDuration(p95)} | Max: ${formatDuration(Math.max(...allConsumptionTimes))}\n`;
    msg += `Fastest: ${formatDuration(Math.min(...allConsumptionTimes))} | Slowest: ${formatDuration(Math.max(...allConsumptionTimes))}\n`;
  }

  return msg;
}

/**
 * Format a root cause analysis for a Slack thread reply.
 */
export function formatRootCauseAnalysis(report: MatrixReport): string {
  const failedTxs = report.transactions.filter(t => t.error);
  const missingNotes = report.noteConsumption.filter(n => n.status !== 'consumed');
  const expectedStateNotes = report.expectedStateNotes;
  const proverSection = report.proverDiagnostic
    ? formatProverRootCause(report.proverDiagnostic)
    : undefined;
  const ntlEndpointDown = report.ntlProbe?.checked && !report.ntlProbe.reachable;
  const hasIssues =
    failedTxs.length > 0 ||
    missingNotes.length > 0 ||
    expectedStateNotes.length > 0 ||
    proverSection !== undefined ||
    ntlEndpointDown;

  let msg = `*🔍 Root Cause Analysis*\n`;
  msg += `_Matrix Test — ${report.startTime.toLocaleString()}_\n\n`;

  if (!hasIssues) {
    msg += `✅ *No failures detected.* All ${report.transactions.length} transactions completed successfully.\n`;
    msg += `All ${report.noteConsumption.length} notes were consumed by the recipient.\n`;
    msg += `No NTL delivery issues observed.\n`;
    msg += `Prover health: ok (delegated reachable, no outliers, no degradation).\n`;
    msg += `NTL endpoint: reachable.\n`;
    return msg;
  }

  if (ntlEndpointDown && report.ntlProbe) {
    msg += `*🌐 NTL Endpoint Unreachable:*\n`;
    msg += `The pre-flight probe to \`${report.ntlProbe.endpoint}\` failed`;
    if (report.ntlProbe.error) msg += ` (${report.ntlProbe.error})`;
    msg += `.\n`;
    msg += `  📋 *Root cause:* NTL transport service was not reachable at the start of the run. `;
    msg += `Any private-note delivery failures in this report reflect the outage, not the usual CLI v0.13.4 SendNote bug. `;
    msg += `Verify the service is up before re-running, and re-attribute private-note failures accordingly.\n\n`;
  }

  if (proverSection) {
    msg += `${proverSection}\n\n`;
  }

  // --- Transaction failures ---
  if (failedTxs.length > 0) {
    msg += `*❌ Transaction Failures (${failedTxs.length}):*\n`;

    // Group by error type
    const errorGroups = new Map<string, typeof failedTxs>();
    for (const tx of failedTxs) {
      const key = categorizeError(tx.error ?? '');
      if (!errorGroups.has(key)) errorGroups.set(key, []);
      errorGroups.get(key)!.push(tx);
    }

    for (const [category, txs] of errorGroups) {
      msg += `\n*${category}* (${txs.length} txs):\n`;
      msg += `  Affected: ${txs.map(t => `#${t.index} (${t.provingMethod}/${t.noteType})`).join(', ')}\n`;
      msg += `  Sample error: \`${txs[0].error?.slice(0, 120)}\`\n`;

      if (category.includes('Insufficient')) {
        msg += `  📋 *Root cause:* Sender wallet does not have enough tokens. The faucet needs to be called, or tokens need to be transferred from another wallet.\n`;
      } else if (category.includes('RPC') || category.includes('Timeout')) {
        msg += `  📋 *Root cause:* Network connectivity issue with Miden testnet RPC. May be transient or indicate node instability.\n`;
      } else if (category.includes('Proving')) {
        msg += `  📋 *Root cause:* ZK proof generation failed. If delegated, the prover service may be overloaded. If local, system resources may be constrained.\n`;
      } else {
        msg += `  📋 *Root cause:* Requires manual investigation. Error does not match known patterns.\n`;
      }
    }
  }

  // --- NTL / Note delivery issues ---
  if (missingNotes.length > 0) {
    msg += `\n*⚠️ Note Delivery Issues (${missingNotes.length}):*\n`;

    const privateIssues = missingNotes.filter(n => n.noteType === 'private');
    const publicIssues = missingNotes.filter(n => n.noteType === 'public');

    if (privateIssues.length > 0) {
      msg += `\n_Private notes not received (${privateIssues.length}):_\n`;
      for (const n of privateIssues.slice(0, 5)) {
        msg += `  • Tx #${n.txIndex} — status: ${n.status} — \`${n.noteId.slice(0, 24)}...\`\n`;
      }
      if (privateIssues.length > 5) msg += `  ... and ${privateIssues.length - 5} more\n`;
      msg += `  📋 *Root cause:* Miden CLI v0.13.4 \`send --note-type private\` does not call the NTL \`SendNote\` RPC. `;
      msg += `The note is committed on-chain but the metadata is never delivered to the recipient via the Note Transfer Layer. `;
      msg += `This is a known CLI bug — the browser wallet (WASM SDK) handles NTL delivery correctly.\n`;
    }

    if (publicIssues.length > 0) {
      msg += `\n_Public notes not consumed (${publicIssues.length}):_\n`;
      for (const n of publicIssues.slice(0, 5)) {
        msg += `  • Tx #${n.txIndex} — status: ${n.status} — \`${n.noteId.slice(0, 24)}...\`\n`;
      }
      if (publicIssues.length > 5) msg += `  ... and ${publicIssues.length - 5} more\n`;
      msg += `  📋 *Root cause:* Public notes should be discoverable on-chain. If stuck, this may indicate sync delays or note consumption timeouts.\n`;
    }
  }

  // --- Expected state notes (known NTL bug) ---
  if (expectedStateNotes.length > 0) {
    msg += `\n*🔶 Expected State Notes — Known NTL Issue (${expectedStateNotes.length}):*\n`;
    msg += `These notes are stuck in "Expected" state on the sender side. `;
    msg += `The sender created the note and submitted the tx, but NTL never delivered the payload to the recipient.\n`;
    msg += `  📋 *Root cause:* NTL delivery failure (ref: 0xMiden/note-transport-service#72). `;
    msg += `The CLI does not call \`SendNote\` RPC after creating private notes. `;
    msg += `The full note payload is lost in transit — neither sender nor recipient retains a usable copy.\n`;
    for (const noteId of expectedStateNotes.slice(0, 5)) {
      msg += `  • \`${noteId.slice(0, 32)}...\`\n`;
    }
    if (expectedStateNotes.length > 5) msg += `  ... and ${expectedStateNotes.length - 5} more\n`;
  }

  // --- Summary ---
  msg += `\n*Summary:*\n`;
  const totalIssues = failedTxs.length + missingNotes.length + expectedStateNotes.length;
  msg += `${totalIssues} total issues found across ${report.transactions.length} transactions.\n`;

  if (missingNotes.filter(n => n.noteType === 'private').length > 0) {
    msg += `⚠️ Private note NTL delivery remains broken in CLI v0.13.4 — browser wallet is unaffected.\n`;
  }

  return msg;
}

function categorizeError(error: string): string {
  const parsed = parseErrorChain(error);
  const root = parsed.root.toLowerCase();
  const top = parsed.topMessage.toLowerCase();
  const transport = (parsed.transportError ?? '').toLowerCase();

  // Tonic transport timeouts are the sharpest infrastructure signal.
  // Name the failing operation when we can pull it out of the chain so
  // the report can distinguish "sync_state timeout" (node down during
  // state sync) from "submit_proven_transaction timeout" (node hung on
  // a write RPC) — both are infra but they point at different phases.
  if (/timeoutexpired/i.test(transport) || /timeout expired/i.test(root)) {
    return parsed.operation
      ? `Node RPC Transport Timeout on ${parsed.operation}`
      : 'Node RPC Transport Timeout';
  }

  // Insufficient balance surfaces as "subtracting X from fungible" in
  // miden-client's asset-error chain.
  if (/subtracting.*fungible/.test(root) || /insufficient|not enough/.test(top)) {
    return 'Insufficient Balance';
  }

  // Proving-side failures.
  if (/prov|proof/.test(top) || /prov|proof/.test(root)) {
    return 'Proving Failure';
  }

  // NTL expected-state bug (0xMiden/note-transport-service#72).
  if (/expected.*state|note-transport-service/i.test(root)) {
    return 'NTL Expected State';
  }

  // Generic RPC / network errors (non-timeout).
  if (/rpc|connect|network|unreachable/.test(top) || /rpc|connect|network|unreachable/.test(root)) {
    return parsed.operation
      ? `RPC / Network Error on ${parsed.operation}`
      : 'RPC / Network Error';
  }

  if (/sync_state|sync|state/.test(top)) {
    return 'Sync / State Error';
  }

  return 'Unknown Error';
}

// ── Pre-flight checks ───────────────────────────────────────
//
// Run fast, cheap probes before the matrix run starts. Each check
// throws a PreFlightError on failure, which the crash handler in
// main() turns into a structured abort alert instead of a stack
// trace. Pre-flight ordering is RPC -> balance so that a down
// node short-circuits before we waste time reading wallet state
// against an unreachable RPC.

export class PreFlightError extends Error {
  constructor(
    public readonly code:
      | 'rpc-unreachable'
      | 'sender-underfunded'
      | 'balance-check-failed',
    message: string,
  ) {
    super(message);
    this.name = 'PreFlightError';
  }
}

export async function runPreFlightChecks(config: AppConfig): Promise<void> {
  console.log('Pre-flight checks:');

  // [1/2] RPC node probe
  console.log(`  [1/2] RPC node probe ............ ${config.miden.nodeRpcUrl}`);
  const rpcProbe = await probeRpcNode(config.miden.nodeRpcUrl);
  if (!rpcProbe.reachable) {
    const detail = rpcProbe.error ? ` (${rpcProbe.error})` : '';
    console.log(
      `        FAIL after ${rpcProbe.probeLatencyMs}ms${detail}`,
    );
    throw new PreFlightError(
      'rpc-unreachable',
      `RPC node UNREACHABLE at ${rpcProbe.endpoint}${detail}`,
    );
  }
  console.log(`        OK (${rpcProbe.probeLatencyMs}ms)`);

  // [2/2] Sender wallet balance pre-check
  //
  // Resolve the faucet hex ID (same lookup runTransactionMatrix uses
  // later), read wallet A's fungible balance for that faucet, and
  // compare against the total amount the run will spend plus a
  // safety margin. If sync fails the error bubbles up as
  // balance-check-failed so the crash handler knows it was an
  // infrastructure-side problem, not a test-config problem.
  console.log(`  [2/2] Sender balance pre-check ..`);
  const baseDir = resolve('data');
  const senderCli = new MidenCli(resolve(baseDir, 'wallet-a'));
  const senderId = config.wallets.walletA;

  let balance: bigint;
  let faucetHexId: string;
  try {
    faucetHexId = await resolveFaucetHexId(config.miden.faucetUrl);
    await senderCli.sync();
    balance = await senderCli.getBalance(senderId, faucetHexId);
  } catch (err: any) {
    const msg = err?.message?.slice(0, 300) ?? String(err);
    console.log(`        FAIL — ${msg}`);
    throw new PreFlightError(
      'balance-check-failed',
      `Unable to read sender wallet balance: ${msg}`,
    );
  }

  const totalTxs = BigInt(TXS_PER_BATCH * BATCHES.length);
  const required = BigInt(AMOUNT_PER_TX) * totalTxs;
  // Headroom = 4 extra txs' worth of slack in case of retries or CLI quirks.
  const headroom = BigInt(AMOUNT_PER_TX) * 4n;
  const totalRequired = required + headroom;

  const balanceMiden = (Number(balance) / 1_000_000).toFixed(2);
  const requiredMiden = (Number(totalRequired) / 1_000_000).toFixed(2);

  if (balance < totalRequired) {
    console.log(
      `        FAIL — wallet A holds ${balanceMiden} Miden, need ${requiredMiden} Miden`,
    );
    throw new PreFlightError(
      'sender-underfunded',
      `Sender wallet A holds ${balanceMiden} Miden but needs ${requiredMiden} Miden ` +
        `(${totalTxs} × ${AMOUNT_PER_TX / 1_000_000} Miden + ` +
        `${Number(headroom) / 1_000_000} Miden headroom)`,
    );
  }
  console.log(
    `        OK (${balanceMiden} Miden available, ${requiredMiden} Miden required)`,
  );

  console.log('All pre-flight checks passed.\n');
}

// ── Structured crash handling ───────────────────────────────

export type RunPhase = 'pre-flight' | 'matrix-run' | 'reporting';

export interface CrashReport {
  phase: RunPhase;
  headline: string;
  category: 'infrastructure' | 'test-config' | 'client-bug' | 'unknown';
  severity: 'critical';
  errorRoot?: string;
  operation?: string;
  transportError?: string;
  memoryRef?: string;
  recommendedAction?: string;
  details: string;
}

/**
 * Classify a fatal error into a CrashReport. PreFlightError gets
 * specific handling because we already know the code at throw time;
 * everything else is diagnosed via error-chain parsing so tonic
 * transport timeouts, asset errors, and proving failures all land
 * in the right category.
 */
export function diagnoseCrash(err: unknown, phase: RunPhase): CrashReport {
  const message = String((err as any)?.message ?? err);

  if (err instanceof PreFlightError) {
    switch (err.code) {
      case 'rpc-unreachable':
        return {
          phase,
          headline: 'Node RPC unreachable',
          category: 'infrastructure',
          severity: 'critical',
          memoryRef: 'testnet_node_crashes.md',
          recommendedAction:
            'Verify RPC endpoint health and retry during a stable window.',
          details: err.message,
        };
      case 'sender-underfunded':
        return {
          phase,
          headline: 'Sender wallet underfunded',
          category: 'test-config',
          severity: 'critical',
          recommendedAction:
            'Fund wallet A from wallet B or the faucet before re-running.',
          details: err.message,
        };
      case 'balance-check-failed':
        return {
          phase,
          headline: 'Balance pre-check failed (likely sync / RPC issue)',
          category: 'infrastructure',
          severity: 'critical',
          memoryRef: 'testnet_node_crashes.md',
          details: err.message,
        };
    }
  }

  const parsed = parseErrorChain(message);
  const root = parsed.root.toLowerCase();
  const transport = (parsed.transportError ?? '').toLowerCase();

  if (/timeoutexpired/i.test(transport) || /timeout expired/i.test(root)) {
    return {
      phase,
      headline: `Node RPC transport timeout${parsed.operation ? ` on ${parsed.operation}` : ''}`,
      category: 'infrastructure',
      severity: 'critical',
      errorRoot: parsed.root,
      operation: parsed.operation,
      transportError: parsed.transportError,
      memoryRef: 'testnet_node_crashes.md',
      recommendedAction:
        'Wait for node recovery and retry during a stable window.',
      details: message.slice(0, 800),
    };
  }

  if (/subtracting.*fungible/.test(root)) {
    return {
      phase,
      headline: 'Sender balance exhausted mid-run',
      category: 'test-config',
      severity: 'critical',
      errorRoot: parsed.root,
      recommendedAction:
        'Refund sender wallet and re-run. Pre-flight balance check would prevent this if the run started underfunded.',
      details: message.slice(0, 800),
    };
  }

  if (/prov|proof/.test(root) || /prov|proof/.test(parsed.topMessage.toLowerCase())) {
    return {
      phase,
      headline: 'Proving failure',
      category: 'client-bug',
      severity: 'critical',
      errorRoot: parsed.root,
      details: message.slice(0, 800),
    };
  }

  return {
    phase,
    headline: 'Unknown fatal error',
    category: 'unknown',
    severity: 'critical',
    errorRoot: parsed.root,
    details: message.slice(0, 800),
  };
}

/**
 * Format a CrashReport for logging or Slack posting. Follows the
 * report style rule — bullet points, no emojis, blank-line spacing
 * implicit via the newline join.
 */
export function formatCrashAlert(crash: CrashReport): string {
  const lines: string[] = [];
  lines.push('*Matrix Test Aborted*');
  lines.push(`• Phase: ${crash.phase}`);
  lines.push(`• Category: ${crash.category} (${crash.severity})`);
  lines.push(`• Headline: ${crash.headline}`);
  if (crash.errorRoot) lines.push(`• Error root: ${crash.errorRoot}`);
  if (crash.operation) lines.push(`• Failing operation: ${crash.operation}`);
  if (crash.transportError) lines.push(`• Transport: ${crash.transportError}`);
  if (crash.memoryRef) lines.push(`• Known symptom reference: ${crash.memoryRef}`);
  if (crash.recommendedAction) lines.push(`• Next step: ${crash.recommendedAction}`);
  return lines.join('\n');
}

// ── Entry point (direct execution only) ─────────────────────

const isDirectRun = process.argv[1]?.includes('transaction-matrix');

async function main() {
  const config = loadConfig();
  let phase: RunPhase = 'pre-flight';

  try {
    // Phase 1: pre-flight probes + balance check.
    phase = 'pre-flight';
    await runPreFlightChecks(config);

    // Phase 2: the actual matrix run.
    phase = 'matrix-run';
    const report = await runTransactionMatrix();

    // Phase 3: persist + format.
    phase = 'reporting';
    const { writeFileSync } = await import('fs');
    const reportPath = resolve('data', `matrix-report-${Date.now()}.json`);
    writeFileSync(reportPath, JSON.stringify(report, (_, v) =>
      typeof v === 'bigint' ? v.toString() : v
    , 2));
    console.log(`Report saved to ${reportPath}`);

    const slackReport = formatSlackReport(report);
    console.log('\nSlack Report:\n');
    console.log(slackReport);

    process.exit(report.issues.length > 0 ? 1 : 0);
  } catch (err) {
    const crash = diagnoseCrash(err, phase);
    const alert = formatCrashAlert(crash);

    console.error('\n' + '='.repeat(60));
    console.error('MATRIX TEST ABORTED');
    console.error('='.repeat(60));
    console.error(alert);
    console.error('='.repeat(60));
    console.error('\nFull error details:');
    console.error(crash.details);
    console.error('');

    process.exit(2);
  }
}

if (isDirectRun) {
  main().catch(err => {
    // Safety net: if main()'s own try/catch didn't catch something,
    // at least surface what we have. Should never fire in practice.
    console.error('Unhandled fatal error outside main():', err);
    process.exit(2);
  });
}
