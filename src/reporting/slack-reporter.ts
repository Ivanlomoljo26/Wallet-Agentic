// ============================================================
// Wallet Agentic - Slack Reporter
// Composes report data and prepares Slack payloads using
// both plain markdown and Slack Block Kit formats.
// (actual MCP send is performed by the Claude agent)
// ============================================================

import { TestRunSummary, TestResult, DataStore, AnomalyReport } from '../core/types.js';
import { ReportFormatter } from './formatter.js';

/** The shape returned to the caller — ready to hand to the Slack MCP. */
export interface SlackPayload {
  channel: string;
  message: string;
  blocks?: SlackBlock[];
}

/** Slack Block Kit block types used in reports. */
export interface SlackBlock {
  type: string;
  text?: { type: string; text: string; emoji?: boolean };
  fields?: Array<{ type: string; text: string }>;
  elements?: Array<{ type: string; text: string }>;
}

/** Default Slack channel used when the config doesn't specify one. */
const DEFAULT_CHANNEL = '#wallet-agentic-reports';

export class SlackReporter {
  constructor(
    private formatter: ReportFormatter,
    private store: DataStore,
  ) {}

  /**
   * Build a full report message, enriched with trend data from the store,
   * ready to be posted to Slack. Includes both plain text and Block Kit.
   */
  prepareReport(summary: TestRunSummary): SlackPayload {
    // Plain text fallback
    let reportBody = this.formatter.formatFullReport(summary);

    const recentRuns = this.store.getRecentRuns(2);
    if (recentRuns.length >= 2) {
      const previous = recentRuns[1];
      const currentPassRate = summary.totalScenarios > 0
        ? summary.passed / summary.totalScenarios
        : 0;
      const previousPassRate = previous.totalScenarios > 0
        ? previous.passed / previous.totalScenarios
        : 0;

      reportBody += '\n' + this.formatter.formatTrendComparison(currentPassRate, previousPassRate);
    }

    const dailyMetrics = this.store.getDailyMetrics(7);
    if (dailyMetrics.length > 1) {
      reportBody += '\n\n' + this.formatter.formatTrendReport(dailyMetrics);
    }

    const channel = this.resolveChannel(summary);

    // Build Block Kit blocks
    const blocks = this.buildBlockKitReport(summary);

    return { channel, message: reportBody, blocks };
  }

  /**
   * Return an alert payload only when there are critical failures
   * (status === 'fail' or 'error'). Returns null when everything is
   * green so the caller knows not to send anything.
   */
  prepareAlertIfNeeded(summary: TestRunSummary): SlackPayload | null {
    const criticalResults = summary.results.filter(
      (r) => r.status === 'fail' || r.status === 'error',
    );

    if (criticalResults.length === 0) {
      return null;
    }

    const message = this.formatter.formatFailureAlert(criticalResults);
    if (!message) return null;

    const channel = this.resolveChannel(summary);
    const blocks = this.buildCriticalAlertBlocks(criticalResults, summary);

    return { channel, message, blocks };
  }

  // -------------------------------------------------------------------
  // Block Kit builders
  // -------------------------------------------------------------------

  private buildBlockKitReport(summary: TestRunSummary): SlackBlock[] {
    const statusEmoji = summary.failed + summary.errors === 0 ? '✅' : '🚨';
    const dateStr = summary.timestamp.toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
    const passCount = summary.passed;
    const failCount = summary.failed;
    const warnCount = summary.errors;

    const blocks: SlackBlock[] = [];

    // Header
    blocks.push({
      type: 'header',
      text: {
        type: 'plain_text',
        text: `${statusEmoji} Miden QA Report [${summary.network.toUpperCase()}] — ${dateStr}`,
        emoji: true,
      },
    });

    blocks.push({ type: 'divider' });

    // Summary fields
    blocks.push({
      type: 'section',
      fields: [
        { type: 'mrkdwn', text: `*Total Scenarios:* ${summary.totalScenarios}` },
        {
          type: 'mrkdwn',
          text: `*Pass:* ${passCount} ✅ | *Fail:* ${failCount} ❌ | *Error:* ${warnCount} ⚠️`,
        },
        {
          type: 'mrkdwn',
          text: `*Duration:* ${this.formatDuration(summary.totalDuration)}`,
        },
        {
          type: 'mrkdwn',
          text: `*Proving Mode:* ${summary.provingMode}`,
        },
      ],
    });

    // Proving benchmark section
    const provingResults = summary.results.filter(
      (r) => r.provingDuration != null && r.provingDuration > 0,
    );
    if (provingResults.length > 0) {
      const localResults = provingResults.filter(
        (r) => r.metadata?.provingMode === 'local' || !r.metadata?.provingMode,
      );
      const delegatedResults = provingResults.filter(
        (r) => r.metadata?.provingMode === 'delegated',
      );

      const localAvg = localResults.length > 0
        ? localResults.reduce((s, r) => s + r.provingDuration!, 0) / localResults.length
        : 0;
      const delegatedAvg = delegatedResults.length > 0
        ? delegatedResults.reduce((s, r) => s + r.provingDuration!, 0) / delegatedResults.length
        : 0;

      const allTimes = provingResults.map((r) => r.provingDuration!).sort((a, b) => a - b);
      const p95Idx = Math.floor(allTimes.length * 0.95);
      const p95 = allTimes[Math.min(p95Idx, allTimes.length - 1)];
      const median = allTimes[Math.floor(allTimes.length / 2)];

      const pad = (s: string, w: number) => s.padEnd(w);

      let benchmarkText = '*⚡ Proving Performance*\n```\n';
      benchmarkText += `${pad('Mode', 20)} ${pad('Avg', 12)} ${pad('Median', 12)} ${pad('P95', 12)}\n`;
      benchmarkText += `${'-'.repeat(56)}\n`;
      if (localResults.length > 0) {
        benchmarkText += `${pad('Local', 20)} ${pad(this.formatDuration(localAvg), 12)} ${pad(this.formatDuration(median), 12)} ${pad(this.formatDuration(p95), 12)}\n`;
      }
      if (delegatedResults.length > 0) {
        benchmarkText += `${pad('Delegated', 20)} ${pad(this.formatDuration(delegatedAvg), 12)} ${'—'.padEnd(12)} ${'—'.padEnd(12)}\n`;
      }
      if (localAvg > 0 && delegatedAvg > 0) {
        benchmarkText += `\nSpeedup: ${(localAvg / delegatedAvg).toFixed(1)}x faster with delegated proving`;
      }
      benchmarkText += '\n```';

      blocks.push({ type: 'divider' });
      blocks.push({
        type: 'section',
        text: { type: 'mrkdwn', text: benchmarkText },
      });
    }

    // Failed tests
    const failures = summary.results.filter(
      (r) => r.status === 'fail' || r.status === 'error',
    );
    if (failures.length > 0) {
      blocks.push({ type: 'divider' });
      let failText = '*❌ Failed Tests*\n';
      for (const f of failures) {
        const snippet = f.error
          ? f.error.length > 100 ? f.error.slice(0, 97) + '...' : f.error
          : 'No error message';
        failText += `• \`${f.scenarioId}\`: ${snippet}\n`;
      }
      blocks.push({
        type: 'section',
        text: { type: 'mrkdwn', text: failText },
      });
    }

    // Anomalies / findings
    if (summary.anomalies.length > 0) {
      blocks.push({ type: 'divider' });
      let anomalyText = '*🔍 Findings*\n';
      for (const a of summary.anomalies) {
        const icon = a.severity === 'critical' ? '🔴' : '🟡';
        anomalyText += `${icon} ${a.description}\n`;
      }
      blocks.push({
        type: 'section',
        text: { type: 'mrkdwn', text: anomalyText },
      });
    }

    // Edge cases generated
    if (summary.edgeCasesGenerated > 0) {
      blocks.push({
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: `*🧪 Edge Cases Generated:* ${summary.edgeCasesGenerated} for next run`,
        },
      });
    }

    return blocks;
  }

  private buildCriticalAlertBlocks(
    criticals: TestResult[],
    summary: TestRunSummary,
  ): SlackBlock[] {
    const blocks: SlackBlock[] = [];

    blocks.push({
      type: 'header',
      text: {
        type: 'plain_text',
        text: '🚨 Critical Failure Alert — Wallet Agentic',
        emoji: true,
      },
    });

    blocks.push({
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `*${criticals.length} test(s) failed* on \`${summary.network}\` at ${summary.timestamp.toISOString().slice(0, 16)} UTC`,
      },
    });

    blocks.push({ type: 'divider' });

    for (const r of criticals) {
      const icon = r.status === 'fail' ? '❌' : '⚠️';
      blocks.push({
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: `${icon} *\`${r.scenarioId}\`*\n${r.error ?? 'Unknown error'}`,
        },
      });
    }

    // Check for critical anomalies (stuck notes, NTL failures)
    const criticalAnomalies = summary.anomalies.filter(
      (a) => a.severity === 'critical',
    );
    if (criticalAnomalies.length > 0) {
      blocks.push({ type: 'divider' });
      let anomalyText = '*Critical Findings:*\n';
      for (const a of criticalAnomalies) {
        anomalyText += `🔴 ${a.description}\n`;
        if (a.recommendation) {
          anomalyText += `   _Recommendation: ${a.recommendation}_\n`;
        }
      }
      blocks.push({
        type: 'section',
        text: { type: 'mrkdwn', text: anomalyText },
      });
    }

    return blocks;
  }

  // -------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------

  private resolveChannel(summary: TestRunSummary): string {
    const firstResult = summary.results[0];
    const channelFromMeta = firstResult?.metadata?.slackChannel as string | undefined;
    return channelFromMeta ?? DEFAULT_CHANNEL;
  }

  private formatDuration(ms: number): string {
    if (ms < 1000) return `${Math.round(ms)}ms`;
    if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
    const minutes = Math.floor(ms / 60_000);
    const seconds = Math.round((ms % 60_000) / 1000);
    return `${minutes}m ${seconds}s`;
  }
}
