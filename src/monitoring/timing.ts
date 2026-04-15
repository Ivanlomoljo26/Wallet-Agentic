// ============================================================
// Wallet Agentic - Latency Measurement Utilities
// High-resolution timing with labeled checkpoints
// ============================================================

interface TimerEntry {
  start: number;
  checkpoints: { name: string; time: number }[];
}

export interface TimerResult {
  total: number;
  checkpoints: { name: string; elapsed: number }[];
}

export class TimingMonitor {
  private timers: Map<string, TimerEntry> = new Map();

  /**
   * Start a named timer. Overwrites any existing timer with the same label.
   */
  startTimer(label: string): void {
    this.timers.set(label, { start: Date.now(), checkpoints: [] });
  }

  /**
   * Record a checkpoint within a running timer.
   * Throws if the timer has not been started.
   */
  checkpoint(label: string, checkpointName: string): void {
    const entry = this.timers.get(label);
    if (!entry) {
      throw new Error(`Timer "${label}" has not been started.`);
    }
    entry.checkpoints.push({ name: checkpointName, time: Date.now() });
  }

  /**
   * Stop the timer and return elapsed totals plus per-checkpoint durations.
   * Each checkpoint's `elapsed` is relative to the timer start.
   * Throws if the timer has not been started.
   */
  stopTimer(label: string): TimerResult {
    const entry = this.timers.get(label);
    if (!entry) {
      throw new Error(`Timer "${label}" has not been started.`);
    }

    const now = Date.now();
    const total = now - entry.start;

    const checkpoints = entry.checkpoints.map((cp) => ({
      name: cp.name,
      elapsed: cp.time - entry.start,
    }));

    this.timers.delete(label);

    return { total, checkpoints };
  }

  /**
   * Convenience: measure the wall-clock duration of an async function.
   */
  static async measure<T>(
    fn: () => Promise<T>,
  ): Promise<{ result: T; duration: number }> {
    const start = Date.now();
    const result = await fn();
    const duration = Date.now() - start;
    return { result, duration };
  }
}
