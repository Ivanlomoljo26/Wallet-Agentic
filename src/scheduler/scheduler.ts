// ============================================================
// Wallet Agentic - Matrix Test Scheduler
// Runs the 40-transaction matrix test on a configurable
// schedule (morning/evening) and posts 3 Slack reports:
//   1. Main report (results, speeds, NTL summary)
//   2. Per-transaction speed breakdown (thread reply)
//   3. Root cause analysis (thread reply)
//
// Uses setInterval-based scheduling to avoid external deps.
// For production, this process is supervised by systemd/pm2.
// ============================================================

import { resolve } from 'path';
import { writeFileSync } from 'fs';
import { type AppConfig } from '../core/types.js';
import {
  runTransactionMatrix,
  formatSlackReport,
  formatPerTxSpeedBreakdown,
  formatRootCauseAnalysis,
  runPreFlightChecks,
  diagnoseCrash,
  formatCrashAlert,
  type MatrixReport,
  type RunPhase,
} from '../scripts/transaction-matrix.js';

export type RunType = 'morning' | 'evening' | 'manual';

interface ScheduledRun {
  type: RunType;
  hour: number;
  minute: number;
}

/** Callback to send a Slack message. Returns the message timestamp (for threading). */
export type SlackSendFn = (channel: string, message: string) => Promise<string | undefined>;

/** Callback to send a Slack thread reply. */
export type SlackThreadFn = (channel: string, threadTs: string, message: string) => Promise<void>;

export class QAScheduler {
  private runs: ScheduledRun[];
  private checkInterval: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private currentRunPromise: Promise<void> | null = null;
  private lastRunTime: Map<RunType, number> = new Map();

  constructor(
    private config: AppConfig,
    private slackSend?: SlackSendFn,
    private slackThread?: SlackThreadFn,
  ) {
    this.runs = [
      {
        type: 'morning',
        hour: config.scheduler.morningHour,
        minute: config.scheduler.morningMinute,
      },
      {
        type: 'evening',
        hour: config.scheduler.eveningHour,
        minute: config.scheduler.eveningMinute,
      },
    ];
  }

  /**
   * Start the scheduler. Checks every 30 seconds if a run is due.
   */
  start(): void {
    if (this.running) return;
    this.running = true;

    console.log('📅 Matrix Test Scheduler started');
    for (const run of this.runs) {
      const time = `${String(run.hour).padStart(2, '0')}:${String(run.minute).padStart(2, '0')}`;
      console.log(`   ${run.type} run scheduled at ${time} UTC`);
    }
    console.log('   Test: Transaction Matrix (40 txs)\n');

    // Check every 30 seconds if a run is due
    this.checkInterval = setInterval(() => this.checkSchedule(), 30_000);

    // Also check immediately on start
    this.checkSchedule();
  }

  /**
   * Stop the scheduler gracefully.
   */
  async stop(): Promise<void> {
    this.running = false;
    if (this.checkInterval) {
      clearInterval(this.checkInterval);
      this.checkInterval = null;
    }

    // Wait for any in-progress run to finish
    if (this.currentRunPromise) {
      console.log('⏳ Waiting for current matrix test to finish...');
      await this.currentRunPromise;
    }

    console.log('📅 Scheduler stopped');
  }

  /**
   * Trigger an immediate manual run.
   */
  async triggerManualRun(): Promise<void> {
    if (this.currentRunPromise) {
      console.log('⚠️ A matrix test is already in progress, skipping manual trigger');
      return;
    }
    await this.executeRun('manual');
  }

  // -------------------------------------------------------------------
  // Private
  // -------------------------------------------------------------------

  private checkSchedule(): void {
    if (!this.running || this.currentRunPromise) return;

    const now = new Date();
    const currentHour = now.getUTCHours();
    const currentMinute = now.getUTCMinutes();

    for (const run of this.runs) {
      if (currentHour === run.hour && currentMinute === run.minute) {
        // Check we haven't already run this period (within 5 minutes)
        const lastRun = this.lastRunTime.get(run.type) ?? 0;
        const elapsed = Date.now() - lastRun;

        if (elapsed > 5 * 60 * 1000) {
          // More than 5 minutes since last run of this type
          this.currentRunPromise = this.executeRun(run.type)
            .finally(() => {
              this.currentRunPromise = null;
            });
          break; // Only trigger one run at a time
        }
      }
    }
  }

  private async executeRun(runType: RunType): Promise<void> {
    const timestamp = new Date().toISOString();
    console.log(`\n${'═'.repeat(60)}`);
    console.log(`🔬 Scheduled ${runType} matrix test starting at ${timestamp}`);
    console.log('═'.repeat(60));

    this.lastRunTime.set(runType, Date.now());

    let report: MatrixReport | null = null;
    let phase: RunPhase = 'pre-flight';

    try {
      // Phase 1: pre-flight probes + balance check. Same checks the
      // manual entrypoint runs — turns a mid-run testnet crash into
      // a clean abort alert instead of a stack trace buried in logs.
      phase = 'pre-flight';
      await runPreFlightChecks(this.config);

      // Phase 2: the actual matrix run.
      phase = 'matrix-run';
      report = await runTransactionMatrix();

      // Phase 3: persist partial/full JSON.
      phase = 'reporting';
      const reportPath = resolve('data', `matrix-report-${Date.now()}.json`);
      writeFileSync(reportPath, JSON.stringify(report, (_, v) =>
        typeof v === 'bigint' ? v.toString() : v
      , 2));
      console.log(`📁 Report saved to ${reportPath}`);

    } catch (err: unknown) {
      // Structured crash diagnosis → formatted alert to stderr. The
      // scheduler's existing slackSend callback path is preserved for
      // any caller that injects one; otherwise the alert is logged
      // only. No webhook path — that was removed deliberately.
      const crash = diagnoseCrash(err, phase);
      const alert =
        `*${runType.toUpperCase()} scheduled run aborted*\n\n` + formatCrashAlert(crash);

      console.error('\n' + '='.repeat(60));
      console.error(`SCHEDULED ${runType.toUpperCase()} RUN ABORTED`);
      console.error('='.repeat(60));
      console.error(alert);
      console.error('='.repeat(60));
      console.error('\nFull error details:');
      console.error(crash.details);
      console.error('');

      if (this.slackSend) {
        try {
          await this.slackSend(this.config.slack.channelId, alert);
        } catch {
          // best effort
        }
      }

      console.log('═'.repeat(60) + '\n');
      return;
    }

    // Send 3 Slack reports
    await this.sendSlackReports(report, runType);

    const successCount = report.transactions.filter(t => !t.error).length;
    const status = report.issues.length > 0 ? '❌' : '✅';
    console.log(`\n${status} ${runType} matrix test completed — ${successCount}/${report.transactions.length} txs successful`);
    console.log('═'.repeat(60) + '\n');
  }

  /**
   * Send the 3 required Slack reports:
   *   1. Main report (top-level message)
   *   2. Per-transaction speed breakdown (thread reply)
   *   3. Root cause analysis (thread reply)
   */
  private async sendSlackReports(report: MatrixReport, runType: RunType): Promise<void> {
    if (!this.slackSend) {
      console.log('\n📨 Slack reports (no Slack sender configured — printing to console):');
      console.log('\n--- Report 1: Main Report ---');
      console.log(formatSlackReport(report));
      console.log('\n--- Report 2: Per-Transaction Speed Breakdown ---');
      console.log(formatPerTxSpeedBreakdown(report));
      console.log('\n--- Report 3: Root Cause Analysis ---');
      console.log(formatRootCauseAnalysis(report));
      return;
    }

    const channelId = this.config.slack.channelId;

    try {
      // 1. Main report
      const mainReport = formatSlackReport(report);
      const mainTs = await this.slackSend(channelId, mainReport);
      console.log('📨 Slack report 1/3 sent: Main report');

      // 2. Per-transaction speed breakdown (thread reply)
      if (mainTs && this.slackThread) {
        const speedBreakdown = formatPerTxSpeedBreakdown(report);
        await this.slackThread(channelId, mainTs, speedBreakdown);
        console.log('📨 Slack report 2/3 sent: Per-transaction speed breakdown (thread)');
      } else {
        // Fallback: send as separate message
        await this.slackSend(channelId, formatPerTxSpeedBreakdown(report));
        console.log('📨 Slack report 2/3 sent: Per-transaction speed breakdown (standalone)');
      }

      // 3. Root cause analysis (thread reply)
      if (mainTs && this.slackThread) {
        const rootCause = formatRootCauseAnalysis(report);
        await this.slackThread(channelId, mainTs, rootCause);
        console.log('📨 Slack report 3/3 sent: Root cause analysis (thread)');
      } else {
        await this.slackSend(channelId, formatRootCauseAnalysis(report));
        console.log('📨 Slack report 3/3 sent: Root cause analysis (standalone)');
      }

    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`❌ Failed to send Slack reports: ${msg}`);
    }
  }
}
