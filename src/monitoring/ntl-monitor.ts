// ============================================================
// Wallet Agentic - NTL (Note Transfer Layer) Monitor
// Verifies that private/encrypted notes are delivered off-chain
// to the intended recipient via Miden's NTL mechanism.
//
// Methodology:
//   1. After sender creates a note, verify it is committed on-chain
//   2. Sync recipient's wallet to discover the note
//   3. If note is on-chain but recipient doesn't find it after
//      multiple sync attempts, flag as NTL delivery failure
//
// NTL failure is invisible to on-chain monitoring — only
// end-to-end client-level testing catches it.
// ============================================================

import {
  MidenClient,
  NTLDeliveryResult,
  NTLFailureType,
} from '../core/types.js';

const DEFAULT_MAX_SYNC_ATTEMPTS = 10;
const DEFAULT_SYNC_INTERVAL_MS = 30_000;
const PROBE_TIMEOUT_MS = 5_000;

// ── NTL endpoint probe ──────────────────────────────────────

/**
 * Result of a pre-flight NTL endpoint reachability probe.
 * Used to detect transport.miden.io outages before a matrix run
 * burns through 20+ minutes of consumption monitoring just to
 * discover the service was down.
 */
export interface NtlProbeResult {
  checked: boolean;
  reachable: boolean;
  probeLatencyMs?: number;
  httpStatus?: number;
  error?: string;
  endpoint: string;
}

/**
 * Probe the NTL endpoint for reachability. Fast HEAD request with
 * a 5s timeout — any HTTP response counts as reachable; only hard
 * network failures (DNS, refused, unreachable, timeout) mark it
 * unreachable. gRPC endpoints that refuse HEAD still complete the
 * TCP handshake, so they register as reachable.
 */
export async function probeNtlEndpoint(endpoint: string): Promise<NtlProbeResult> {
  const result: NtlProbeResult = {
    checked: true,
    reachable: false,
    endpoint,
  };

  const startMs = performance.now();
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
    try {
      const res = await fetch(endpoint, {
        method: 'HEAD',
        signal: controller.signal,
      });
      result.reachable = true;
      result.httpStatus = res.status;
    } finally {
      clearTimeout(timer);
    }
  } catch (err: any) {
    const msg = err?.message ?? String(err);
    const isNetworkFailure =
      /ENOTFOUND|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|abort|timeout/i.test(msg);
    result.reachable = !isNetworkFailure;
    if (isNetworkFailure) {
      result.error = msg.slice(0, 200);
    }
  } finally {
    result.probeLatencyMs = Math.round(performance.now() - startMs);
  }

  return result;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class NTLMonitor {
  constructor(
    private client: MidenClient,
    private maxSyncAttempts: number = DEFAULT_MAX_SYNC_ATTEMPTS,
    private syncIntervalMs: number = DEFAULT_SYNC_INTERVAL_MS,
  ) {}

  /**
   * Monitor NTL delivery of a note from sender to recipient.
   *
   * Steps:
   *   1. Verify note is committed on-chain (sender's view)
   *   2. Sync recipient wallet and check if note is discoverable
   *   3. Report NTL delivery status
   */
  async monitorNoteDelivery(
    noteId: string,
    senderAccountId: string,
    recipientAccountId: string,
  ): Promise<NTLDeliveryResult> {
    // Step 1: Verify note is committed from sender's perspective
    let noteCommitted = false;
    let syncAttempts = 0;

    for (let attempt = 0; attempt < this.maxSyncAttempts; attempt++) {
      syncAttempts++;
      try {
        await this.client.syncState(senderAccountId);
        const note = await this.client.getNote(noteId);

        if (note && (note.status === 'committed' || note.status === 'consumed')) {
          noteCommitted = true;
          break;
        }
      } catch {
        // Transient error — keep trying
      }

      await sleep(this.syncIntervalMs);
    }

    if (!noteCommitted) {
      return {
        noteId,
        delivered: false,
        failureType: 'note_not_committed',
        details: `Note ${noteId} never reached Committed state from sender's perspective after ${syncAttempts} sync attempts`,
        syncAttempts,
        severity: 'warning',
      };
    }

    // Step 2: Sync recipient and check for note discovery
    let noteDiscovered = false;

    for (let attempt = 0; attempt < this.maxSyncAttempts; attempt++) {
      syncAttempts++;
      try {
        const syncResult = await this.client.syncState(recipientAccountId);

        // Check if the note appeared in the recipient's synced notes
        if (syncResult.newNotes.includes(noteId)) {
          noteDiscovered = true;
          break;
        }

        // Also check via getNotes on the recipient
        const recipientNotes = await this.client.getNotes(recipientAccountId);
        if (recipientNotes.some((n) => n.noteId === noteId)) {
          noteDiscovered = true;
          break;
        }

        // Also try direct note lookup
        const note = await this.client.getNote(noteId);
        if (note && note.targetAccountId === recipientAccountId) {
          noteDiscovered = true;
          break;
        }
      } catch {
        // Transient error — keep trying
      }

      await sleep(this.syncIntervalMs);
    }

    if (!noteDiscovered) {
      return {
        noteId,
        delivered: false,
        failureType: 'ntl_delivery_failure',
        details:
          `Note ${noteId} is confirmed on-chain (sender verified) ` +
          `but recipient ${recipientAccountId} did not discover it after ` +
          `${syncAttempts} sync attempts. ` +
          `Probable NTL delivery failure — funds may be inaccessible.`,
        syncAttempts,
        severity: 'critical',
      };
    }

    return {
      noteId,
      delivered: true,
      failureType: null,
      details: 'Note successfully delivered via NTL and discovered by recipient',
      syncAttempts,
      severity: 'info',
    };
  }

  /**
   * Monitor NTL delivery for multiple notes in parallel.
   */
  async monitorBatch(
    notes: Array<{
      noteId: string;
      senderAccountId: string;
      recipientAccountId: string;
    }>,
  ): Promise<NTLDeliveryResult[]> {
    return Promise.all(
      notes.map((n) =>
        this.monitorNoteDelivery(
          n.noteId,
          n.senderAccountId,
          n.recipientAccountId,
        ),
      ),
    );
  }
}
