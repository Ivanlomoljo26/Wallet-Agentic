// ============================================================
// Wallet Agentic - Note Lifecycle Monitor
// Tracks Miden notes from creation through consumption
// ============================================================

import { MidenClient, NoteStatus } from '../core/types.js';

export interface NoteLifecycleReport {
  noteId: string;
  stages: { stage: string; timestamp: number; duration: number }[];
  totalLifecycle: number;
  status: 'completed' | 'stuck' | 'timeout';
  stuckAtStage?: string;
  /** Duration spent in the consuming stage (processing → consumed), if available. */
  consumingStageDurationMs?: number;
}

/**
 * Extract the consuming stage duration from a lifecycle report.
 * The consuming stage is the time between entering 'processing' and 'consumed'.
 */
export function getConsumingStageDuration(report: NoteLifecycleReport): number | null {
  const processingStage = report.stages.find((s) => s.stage === 'processing');
  const consumedStage = report.stages.find((s) => s.stage === 'consumed');

  if (processingStage && consumedStage) {
    return consumedStage.timestamp - processingStage.timestamp;
  }
  return null;
}

const POLL_INTERVAL_MS = 3000;
const DEFAULT_TIMEOUT_MS = 120000;

/**
 * Ordered lifecycle stages for a Miden note.
 * Each stage is considered reached once the note's status matches.
 */
const STAGE_ORDER: NoteStatus[] = ['pending', 'committed', 'processing', 'consumed'];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class NoteLifecycleMonitor {
  constructor(private client: MidenClient) {}

  /**
   * Track a single note from creation through consumption.
   *
   * The monitor polls the client for the note's status and records timestamps
   * for each lifecycle stage transition: pending -> committed -> consumed.
   */
  async monitorNoteLifecycle(
    noteId: string,
    timeoutMs: number = DEFAULT_TIMEOUT_MS,
  ): Promise<NoteLifecycleReport> {
    const startTime = Date.now();
    const deadline = startTime + timeoutMs;

    const stages: { stage: string; timestamp: number; duration: number }[] = [];
    let lastStageTime = startTime;
    let reachedIdx = -1;
    let lastKnownStatus: string = 'unknown';

    while (Date.now() < deadline) {
      try {
        const note = await this.client.getNote(noteId);

        if (note) {
          lastKnownStatus = note.status;
          const currentIdx = STAGE_ORDER.indexOf(note.status);

          // Record any stages we have newly passed through.
          while (reachedIdx < currentIdx) {
            reachedIdx++;
            const now = Date.now();
            stages.push({
              stage: STAGE_ORDER[reachedIdx],
              timestamp: now,
              duration: now - lastStageTime,
            });
            lastStageTime = now;
          }

          // Terminal: note is consumed (or expired which we treat as stuck).
          if (note.status === 'consumed') {
            return {
              noteId,
              stages,
              totalLifecycle: Date.now() - startTime,
              status: 'completed',
            };
          }

          if (note.status === 'expired' || note.status === 'invalid') {
            return {
              noteId,
              stages: [
                ...stages,
                {
                  stage: note.status,
                  timestamp: Date.now(),
                  duration: Date.now() - lastStageTime,
                },
              ],
              totalLifecycle: Date.now() - startTime,
              status: 'stuck',
              stuckAtStage: note.status,
            };
          }
        }
      } catch {
        // Transient error - keep polling.
      }

      await sleep(POLL_INTERVAL_MS);
    }

    // Timed out.
    return {
      noteId,
      stages,
      totalLifecycle: Date.now() - startTime,
      status: 'timeout',
      stuckAtStage: lastKnownStatus,
    };
  }

  /**
   * Monitor multiple notes in parallel, each with its own timeout.
   */
  async monitorBatch(
    noteIds: string[],
    timeoutMs: number = DEFAULT_TIMEOUT_MS,
  ): Promise<NoteLifecycleReport[]> {
    return Promise.all(
      noteIds.map((id) => this.monitorNoteLifecycle(id, timeoutMs)),
    );
  }
}
