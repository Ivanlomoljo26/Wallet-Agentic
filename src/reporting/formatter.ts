// ============================================================
// Wallet Agentic - Report Formatter
// Formats test results into Slack-compatible markdown
// ============================================================

import {
  TestRunSummary,
  TestResult,
  AnomalyReport,
  DailyMetrics,
  TestCategory,
} from '../core/types.js';

export class ReportFormatter {
  /**
   * Create a comprehensive Slack message covering every aspect of the
   * test run: header, summary, per-category table, failures, proving
   * times, anomalies, and trend comparison.
   */
  formatFullReport(summary: TestRunSummary): string {
    const lines: string[] = [];

    // --- Header ---
    const dateStr = this.formatDate(summary.timestamp);
    lines.push(`*🔬 Wallet Agentic Test Report*`);
    lines.push(
      `📅 ${dateStr} | Network: ${summary.network} | Proving: ${summary.provingMode}`,
    );
    lines.push('');

    // --- Overall summary ---
    const passRate = this.formatPercentage(summary.passed, summary.totalScenarios);
    lines.push(`*Overall: ${summary.passed}/${summary.totalScenarios} passed (${passRate})*`);
    lines.push(
      `✅ Passed: ${summary.passed} | ❌ Failed: ${summary.failed} | ` +
        `⚠️ Error: ${summary.errors} | ⏭️ Skipped: ${summary.skipped}`,
    );
    lines.push('');

    // --- Results by Category ---
    const categoryStats = this.buildCategoryStats(summary.results);
    if (categoryStats.length > 0) {
      lines.push('*Results by Category:*');
      lines.push('| Category | Status | Avg Latency | Avg Proving |');
      lines.push('|----------|--------|-------------|-------------|');
      for (const cat of categoryStats) {
        const statusStr = cat.allPassed
          ? `✅ ${cat.passed}/${cat.total}`
          : `❌ ${cat.passed}/${cat.total}`;
        const latencyStr = cat.avgLatency > 0 ? this.formatDuration(cat.avgLatency) : '—';
        const provingStr =
          cat.avgProvingTime > 0
            ? this.formatDuration(cat.avgProvingTime)
            : cat.hasTimeout
              ? 'timeout'
              : '—';
        lines.push(`| ${cat.label} | ${statusStr} | ${latencyStr} | ${provingStr} |`);
      }
      lines.push('');
    }

    // --- Failed tests ---
    const failures = summary.results.filter(
      (r) => r.status === 'fail' || r.status === 'error',
    );
    if (failures.length > 0) {
      lines.push('*❌ Failed Tests:*');
      for (const f of failures) {
        const errorSnippet = f.error
          ? f.error.length > 120
            ? f.error.slice(0, 117) + '...'
            : f.error
          : 'No error message';
        lines.push(`• \`${f.scenarioId}\`: ${errorSnippet}`);
      }
      lines.push('');
    }

    // --- Proving time report ---
    const provingDurations = summary.results
      .filter((r) => r.provingDuration !== undefined && r.provingDuration > 0)
      .map((r) => r.provingDuration!);

    if (provingDurations.length > 0) {
      const avg = provingDurations.reduce((s, d) => s + d, 0) / provingDurations.length;
      const min = Math.min(...provingDurations);
      const max = Math.max(...provingDurations);

      const localTimes = summary.results.filter(
        (r) =>
          r.provingDuration !== undefined &&
          r.provingDuration > 0 &&
          (r.metadata?.provingMode === 'local' || !r.metadata?.provingMode),
      );
      const delegatedTimes = summary.results.filter(
        (r) =>
          r.provingDuration !== undefined &&
          r.provingDuration > 0 &&
          r.metadata?.provingMode === 'delegated',
      );

      const localAvg =
        localTimes.length > 0
          ? this.formatDuration(
              localTimes.reduce((s, r) => s + r.provingDuration!, 0) / localTimes.length,
            )
          : '—';
      const delegatedAvg =
        delegatedTimes.length > 0
          ? this.formatDuration(
              delegatedTimes.reduce((s, r) => s + r.provingDuration!, 0) /
                delegatedTimes.length,
            )
          : failures.some((f) => f.error?.toLowerCase().includes('timeout'))
            ? 'timeout'
            : '—';

      lines.push('*📊 Proving Time Report:*');
      lines.push(
        `Local avg: ${localAvg} | Delegated avg: ${delegatedAvg} | ` +
          `Best: ${this.formatDuration(min)} | Worst: ${this.formatDuration(max)}`,
      );
      lines.push('');
    }

    // --- Anomalies ---
    if (summary.anomalies.length > 0) {
      lines.push('*🔍 Anomalies Detected:*');
      for (const a of summary.anomalies) {
        lines.push(`${this.severityEmoji(a.severity)} ${a.description}`);
      }
      lines.push('');
    }

    // --- Edge cases generated ---
    if (summary.edgeCasesGenerated > 0) {
      lines.push(`*🧪 Edge Cases Generated:* ${summary.edgeCasesGenerated}`);
      lines.push('');
    }

    return lines.join('\n');
  }

  /**
   * A brief 2-3 line summary for quick status checks.
   */
  formatBriefReport(summary: TestRunSummary): string {
    const passRate = this.formatPercentage(summary.passed, summary.totalScenarios);
    const status = summary.failed + summary.errors > 0 ? '❌' : '✅';
    const dateStr = this.formatDate(summary.timestamp);

    let brief = `${status} *Wallet Agentic* | ${dateStr} | ${summary.network}\n`;
    brief += `${summary.passed}/${summary.totalScenarios} passed (${passRate})`;

    if (summary.failed > 0 || summary.errors > 0) {
      const failedIds = summary.results
        .filter((r) => r.status === 'fail' || r.status === 'error')
        .map((r) => r.scenarioId)
        .join(', ');
      brief += ` | Failed: ${failedIds}`;
    }

    return brief;
  }

  /**
   * Format critical failures for an immediate alert message.
   */
  formatFailureAlert(results: TestResult[]): string {
    const criticals = results.filter(
      (r) => r.status === 'fail' || r.status === 'error',
    );

    if (criticals.length === 0) return '';

    const lines: string[] = [];
    lines.push('*🚨 Critical Failure Alert — Wallet Agentic*');
    lines.push(`${criticals.length} test(s) failed at ${this.formatDate(new Date())}`);
    lines.push('');

    for (const r of criticals) {
      lines.push(
        `${this.statusEmoji(r.status)} \`${r.scenarioId}\` — ${r.error ?? 'Unknown error'}`,
      );
    }

    return lines.join('\n');
  }

  /**
   * Format multi-day trend data into a table.
   */
  formatTrendReport(metrics: DailyMetrics[]): string {
    if (metrics.length === 0) return '_No trend data available._';

    const lines: string[] = [];
    lines.push('*📈 Trend Report (last ' + metrics.length + ' days)*');
    lines.push('| Date | Pass Rate | Avg Latency | Avg Proving | Runs |');
    lines.push('|------|-----------|-------------|-------------|------|');

    for (const m of metrics) {
      lines.push(
        `| ${m.date} | ${(m.passRate * 100).toFixed(1)}% | ` +
          `${this.formatDuration(m.avgLatency)} | ` +
          `${this.formatDuration(m.avgProvingTime)} | ${m.totalRuns} |`,
      );
    }

    return lines.join('\n');
  }

  /**
   * Append trend comparison to a report (pass-rate delta vs. yesterday).
   */
  formatTrendComparison(currentPassRate: number, previousPassRate: number): string {
    const delta = currentPassRate - previousPassRate;
    const arrow = delta > 0 ? '↑' : delta < 0 ? '↓' : '→';
    const currentPct = (currentPassRate * 100).toFixed(1);
    const previousPct = (previousPassRate * 100).toFixed(1);
    return `*📈 Trend: pass rate ${currentPct}% (${arrow} from ${previousPct}% yesterday)*`;
  }

  // -------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------

  private statusEmoji(status: string): string {
    switch (status) {
      case 'pass':
        return '✅';
      case 'fail':
        return '❌';
      case 'error':
        return '⚠️';
      case 'skip':
        return '⏭️';
      default:
        return '❓';
    }
  }

  private severityEmoji(severity: string): string {
    switch (severity) {
      case 'critical':
        return '🔴';
      case 'warning':
        return '⚠️';
      case 'info':
        return 'ℹ️';
      default:
        return '❓';
    }
  }

  /**
   * Format milliseconds to a human-readable string.
   *   < 1 000 ms  -> "850ms"
   *   < 60 000 ms -> "4.2s"
   *   >= 60 000   -> "2m 15s"
   */
  private formatDuration(ms: number): string {
    if (ms < 1000) return `${Math.round(ms)}ms`;
    if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
    const minutes = Math.floor(ms / 60_000);
    const seconds = Math.round((ms % 60_000) / 1000);
    return `${minutes}m ${seconds}s`;
  }

  private formatPercentage(value: number, total: number): string {
    if (total === 0) return '0.0%';
    return ((value / total) * 100).toFixed(1) + '%';
  }

  private formatDate(date: Date): string {
    return date.toLocaleDateString('en-US', {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    }) +
      ' — ' +
      date.toLocaleTimeString('en-US', {
        hour: '2-digit',
        minute: '2-digit',
        hour12: true,
      });
  }

  // -------------------------------------------------------------------
  // Category statistics builder
  // -------------------------------------------------------------------

  private buildCategoryStats(
    results: TestResult[],
  ): {
    label: string;
    passed: number;
    total: number;
    allPassed: boolean;
    avgLatency: number;
    avgProvingTime: number;
    hasTimeout: boolean;
  }[] {
    // Group results by category extracted from metadata or scenario ID
    const groups = new Map<string, TestResult[]>();

    for (const r of results) {
      const category = (r.metadata?.category as string) ?? this.inferCategory(r.scenarioId);
      const existing = groups.get(category) ?? [];
      existing.push(r);
      groups.set(category, existing);
    }

    const stats: ReturnType<typeof this.buildCategoryStats> = [];

    for (const [category, group] of groups) {
      const passed = group.filter((r) => r.status === 'pass').length;
      const durations = group.filter((r) => r.duration > 0).map((r) => r.duration);
      const provingTimes = group
        .filter((r) => r.provingDuration !== undefined && r.provingDuration > 0)
        .map((r) => r.provingDuration!);
      const hasTimeout = group.some((r) => r.error?.toLowerCase().includes('timeout'));

      stats.push({
        label: this.prettyCategoryLabel(category),
        passed,
        total: group.length,
        allPassed: passed === group.length,
        avgLatency:
          durations.length > 0
            ? durations.reduce((s, d) => s + d, 0) / durations.length
            : 0,
        avgProvingTime:
          provingTimes.length > 0
            ? provingTimes.reduce((s, d) => s + d, 0) / provingTimes.length
            : 0,
        hasTimeout,
      });
    }

    return stats;
  }

  /** Best-effort inference of category from a scenario ID. */
  private inferCategory(scenarioId: string): string {
    const id = scenarioId.toLowerCase();
    if (id.includes('faucet')) return 'faucet';
    if (id.includes('send') || id.includes('receive')) return 'send-receive';
    if (id.includes('stuck')) return 'stuck-notes';
    if (id.includes('ntl') || id.includes('missing-note')) return 'ntl';
    if (id.includes('cross-wallet') || id.includes('multihop')) return 'cross-wallet';
    if (id.includes('resync') || id.includes('reconnect')) return 'resync';
    if (id.includes('note') || id.includes('consumption')) return 'note-consumption';
    if (id.includes('fail')) return 'failed-tx';
    if (id.includes('concurrent')) return 'concurrent';
    if (id.includes('network') || id.includes('switch')) return 'network-switch';
    if (id.includes('prov')) return 'proving';
    return 'edge-case';
  }

  /** Make category slugs human-readable for the table. */
  private prettyCategoryLabel(category: string): string {
    const map: Record<string, string> = {
      faucet: 'Faucet',
      'send-receive': 'Send/Receive',
      'note-consumption': 'Note Consumption',
      'failed-tx': 'Failed TX',
      concurrent: 'Concurrent',
      'network-switch': 'Network Switch',
      reconnect: 'Reconnect',
      proving: 'Proving',
      'stuck-notes': 'Stuck Notes',
      ntl: 'NTL Delivery',
      'cross-wallet': 'Cross-Wallet',
      resync: 'Resync',
      'edge-case': 'Edge Case',
    };
    return map[category] ?? category;
  }
}
