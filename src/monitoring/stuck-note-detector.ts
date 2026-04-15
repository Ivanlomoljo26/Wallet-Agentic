// ============================================================
// Wallet Agentic - Stuck Note Detector
// Monitors notes in the "consuming stage" (Processing state)
// and detects notes stuck beyond a configurable threshold.
//
// The consuming stage in Miden is the period between:
//   - A consuming TX being submitted (note enters Processing)
//   - The consuming TX being included in a block (note enters Consumed)
// If this takes longer than the threshold, the note is stuck.
// ============================================================

import {
  MidenClient,
  NoteStatus,
  TrackedNote,
  NoteStateTransition,
  StuckNoteResult,
} from '../core/types.js';

const POLL_INTERVAL_MS = 10_000; // Poll every 10 seconds

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class StuckNoteDetector {
  private trackedNotes: Map<string, TrackedNote> = new Map();
  private running = false;
  private pollTask: Promise<void> | null = null;

  constructor(
    private client: MidenClient,
    private stuckThresholdMs: number = 300_000, // 5 minutes default
  ) {}

  /**
   * Register a note for stuck-state monitoring.
   * Call this after a transaction creates output notes.
   */
  registerNote(
    noteId: string,
    createdByTx: string,
    expectedRecipient: string,
    scenarioId: string,
  ): void {
    const now = Date.now();
    this.trackedNotes.set(noteId, {
      noteId,
      createdByTx,
      expectedRecipient,
      scenarioId,
      firstSeenAt: now,
      stateHistory: [
        { fromState: null, toState: 'pending', timestamp: now },
      ],
      currentStatus: 'pending',
      recipientDiscovered: false,
    });
  }

  /**
   * Start the background polling loop.
   */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.pollTask = this.pollLoop();
  }

  /**
   * Stop the background polling loop.
   */
  stop(): void {
    this.running = false;
  }

  /**
   * Get all notes currently detected as stuck in the consuming stage.
   */
  getStuckNotes(): StuckNoteResult[] {
    const results: StuckNoteResult[] = [];
    const now = Date.now();

    for (const tracked of this.trackedNotes.values()) {
      if (tracked.currentStatus === 'processing') {
        const processingEntry = this.getProcessingSince(tracked);
        if (processingEntry) {
          const elapsed = now - processingEntry;
          results.push({
            noteId: tracked.noteId,
            stuck: elapsed > this.stuckThresholdMs,
            currentStatus: tracked.currentStatus,
            processingDurationMs: elapsed,
            threshold: this.stuckThresholdMs,
            createdByTx: tracked.createdByTx,
          });
        }
      }

      if (tracked.currentStatus === 'invalid') {
        results.push({
          noteId: tracked.noteId,
          stuck: true,
          currentStatus: 'invalid',
          processingDurationMs: now - tracked.firstSeenAt,
          threshold: this.stuckThresholdMs,
          createdByTx: tracked.createdByTx,
        });
      }
    }

    return results;
  }

  /**
   * Check a single note's current status and update tracking.
   * Returns the updated tracked note.
   */
  async checkNote(noteId: string): Promise<TrackedNote | null> {
    const tracked = this.trackedNotes.get(noteId);
    if (!tracked) return null;

    try {
      const note = await this.client.getNote(noteId);
      if (!note) return tracked;

      const newStatus = note.status as NoteStatus;
      if (newStatus !== tracked.currentStatus) {
        const transition: NoteStateTransition = {
          fromState: tracked.currentStatus,
          toState: newStatus,
          timestamp: Date.now(),
        };
        tracked.stateHistory.push(transition);
        tracked.currentStatus = newStatus;
      }
    } catch {
      // Transient error — keep tracking
    }

    return tracked;
  }

  /**
   * Wait until a note reaches a terminal state (consumed/invalid) or timeout.
   * Returns the stuck note result.
   */
  async waitForNoteResolution(
    noteId: string,
    timeoutMs: number,
  ): Promise<StuckNoteResult> {
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      const tracked = await this.checkNote(noteId);
      if (!tracked) {
        return {
          noteId,
          stuck: false,
          currentStatus: 'pending',
          processingDurationMs: 0,
          threshold: this.stuckThresholdMs,
          createdByTx: '',
        };
      }

      if (tracked.currentStatus === 'consumed') {
        return {
          noteId,
          stuck: false,
          currentStatus: 'consumed',
          processingDurationMs: Date.now() - tracked.firstSeenAt,
          threshold: this.stuckThresholdMs,
          createdByTx: tracked.createdByTx,
        };
      }

      if (tracked.currentStatus === 'invalid') {
        return {
          noteId,
          stuck: true,
          currentStatus: 'invalid',
          processingDurationMs: Date.now() - tracked.firstSeenAt,
          threshold: this.stuckThresholdMs,
          createdByTx: tracked.createdByTx,
        };
      }

      if (tracked.currentStatus === 'processing') {
        const processingStart = this.getProcessingSince(tracked);
        if (processingStart) {
          const elapsed = Date.now() - processingStart;
          if (elapsed > this.stuckThresholdMs) {
            return {
              noteId,
              stuck: true,
              currentStatus: 'processing',
              processingDurationMs: elapsed,
              threshold: this.stuckThresholdMs,
              createdByTx: tracked.createdByTx,
            };
          }
        }
      }

      await sleep(POLL_INTERVAL_MS);
    }

    // Timed out
    const tracked = this.trackedNotes.get(noteId);
    return {
      noteId,
      stuck: true,
      currentStatus: tracked?.currentStatus ?? 'pending',
      processingDurationMs: timeoutMs,
      threshold: this.stuckThresholdMs,
      createdByTx: tracked?.createdByTx ?? '',
    };
  }

  /**
   * Get the state history for a tracked note.
   */
  getStateHistory(noteId: string): NoteStateTransition[] {
    return this.trackedNotes.get(noteId)?.stateHistory ?? [];
  }

  /**
   * Get all currently tracked notes.
   */
  getAllTracked(): TrackedNote[] {
    return Array.from(this.trackedNotes.values());
  }

  // -------------------------------------------------------------------
  // Private
  // -------------------------------------------------------------------

  private async pollLoop(): Promise<void> {
    while (this.running) {
      for (const [noteId, tracked] of this.trackedNotes) {
        // Skip terminal states
        if (
          tracked.currentStatus === 'consumed' ||
          tracked.currentStatus === 'invalid'
        ) {
          continue;
        }

        await this.checkNote(noteId);
      }

      await sleep(POLL_INTERVAL_MS);
    }
  }

  private getProcessingSince(tracked: TrackedNote): number | null {
    for (const t of tracked.stateHistory) {
      if (t.toState === 'processing') {
        return t.timestamp;
      }
    }
    return null;
  }
}
