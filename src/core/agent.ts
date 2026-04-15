import { randomUUID } from 'crypto';
import {
  AppConfig,
  TestContext,
  TestRunSummary,
  DataStore,
  MidenClient,
  TrackedNote,
  NTLDeliveryResult,
} from './types.js';
import { TestRunner } from './runner.js';
import { ScenarioRegistry } from '../scenarios/registry.js';
import { MidenTransactionTracker } from '../monitoring/tracker.js';
import { AnomalyDetector } from '../validation/anomaly.js';
import { ValidationEngine, ValidationContext, Finding } from '../validation/engine.js';
import { FailureStore } from '../learning/failure-store.js';
import { EdgeCaseGenerator } from '../learning/edge-case-generator.js';
import { TestOptimizer } from '../learning/optimizer.js';
import { ReportFormatter } from '../reporting/formatter.js';
import { MetricsAggregator } from '../reporting/metrics.js';

export class AgentCore {
  private runner: TestRunner;
  private anomalyDetector: AnomalyDetector;
  private validationEngine: ValidationEngine;
  private failureStore: FailureStore;
  private edgeCaseGenerator: EdgeCaseGenerator;
  private optimizer: TestOptimizer;
  private formatter: ReportFormatter;
  private metricsAggregator: MetricsAggregator;

  constructor(
    private config: AppConfig,
    private registry: ScenarioRegistry,
    private midenClient: MidenClient,
    private store: DataStore
  ) {
    this.runner = new TestRunner();
    this.anomalyDetector = new AnomalyDetector(store);
    this.validationEngine = new ValidationEngine();
    this.failureStore = new FailureStore(store);
    this.edgeCaseGenerator = new EdgeCaseGenerator();
    this.optimizer = new TestOptimizer(store);
    this.formatter = new ReportFormatter();
    this.metricsAggregator = new MetricsAggregator();
  }

  /**
   * Run a full test suite: plan → execute → analyze → report
   */
  async runTestSuite(suite?: string): Promise<TestRunSummary> {
    const runId = randomUUID();
    console.log(`\n🔬 Wallet Agentic Test Run: ${runId}`);
    console.log(`   Network: ${this.config.miden.network}`);
    console.log(`   Proving: ${this.config.miden.provingMode}`);
    console.log(`   Suite: ${suite ?? 'full'}\n`);

    // 1. Plan — select and prioritize scenarios
    const scenarios = suite
      ? this.registry.getBySuite(suite)
      : this.registry.getAll();

    const prioritized = this.optimizer.prioritizeScenarios(scenarios);
    console.log(`📋 ${prioritized.length} scenarios to execute\n`);

    // 2. Execute — run the test suite
    const monitor = new MidenTransactionTracker(
      this.midenClient,
      this.config.thresholds.txLatencyMs
    );

    const trackedNotes = new Map<string, TrackedNote>();
    const ntlDeliveryResults = new Map<string, NTLDeliveryResult>();

    const ctx: TestContext = {
      config: this.config,
      midenClient: this.midenClient,
      monitor,
      store: this.store,
      runId,
      trackedNotes,
      ntlDeliveryResults,
    };

    const summary = await this.runner.runSuite(prioritized, ctx);

    // 3. Analyze — detect anomalies, run validation engine, record failures
    console.log('\n🔍 Analyzing results...');

    // Statistical anomaly detection
    summary.anomalies = this.anomalyDetector.detectAnomalies(summary);

    // Run unified validation engine
    const validationCtx: ValidationContext = {
      runSummary: summary,
      results: summary.results,
      store: this.store,
      trackedNotes: ctx.trackedNotes,
      ntlDeliveryResults: ctx.ntlDeliveryResults,
      stuckNoteThresholdMs: this.config.thresholds.stuckNoteThresholdMs,
      provingBaselineLookbackDays: 7,
    };

    const findings = this.validationEngine.validate(validationCtx);
    if (findings.length > 0) {
      // Convert validation findings to anomaly reports and merge
      const findingAnomalies = this.validationEngine.findingsToAnomalies(findings);
      summary.anomalies.push(...findingAnomalies);
      console.log(`   Validation engine: ${findings.length} finding(s)`);
    }

    if (summary.anomalies.length > 0) {
      console.log(`   Total anomalies: ${summary.anomalies.length}`);
    }

    // Record failures for learning
    const failedResults = summary.results.filter(
      (r) => r.status === 'fail' || r.status === 'error'
    );
    for (const result of failedResults) {
      this.failureStore.recordFailure(result);
    }

    // 4. Learn — generate edge cases from failures
    const failures = this.failureStore.getRecurringFailures(2);
    const edgeCases = this.edgeCaseGenerator.generateFromFailures(failures);
    summary.edgeCasesGenerated = edgeCases.length;
    if (edgeCases.length > 0) {
      console.log(
        `   Generated ${edgeCases.length} edge-case scenarios for next run`
      );
    }

    // 5. Persist — save results to database
    this.store.saveTestRun(summary);
    for (const result of summary.results) {
      this.store.saveTestResult(result, runId);
    }

    // Persist validation findings
    for (const finding of findings) {
      this.store.saveValidationFinding(runId, finding);
    }

    // Persist tracked note state history
    for (const tracked of ctx.trackedNotes.values()) {
      this.store.saveNoteStateHistory(runId, tracked);
    }

    // Persist NTL delivery results
    for (const [, ntlResult] of ctx.ntlDeliveryResults) {
      const senderAccountId = ctx.config.wallets.walletA;
      const recipientAccountId = ctx.config.wallets.walletB;
      this.store.saveNTLDeliveryResult(runId, ntlResult, senderAccountId, recipientAccountId);
    }

    // 6. Report — format the summary
    console.log('\n' + '═'.repeat(60));
    this.printSummary(summary);
    console.log('═'.repeat(60) + '\n');

    return summary;
  }

  /**
   * Generate the Slack report message for a completed run
   */
  generateSlackReport(summary: TestRunSummary): string {
    return this.formatter.formatFullReport(summary);
  }

  /**
   * Generate a brief status line
   */
  generateBriefReport(summary: TestRunSummary): string {
    return this.formatter.formatBriefReport(summary);
  }

  /**
   * Check if an alert should be sent (critical failures)
   */
  shouldAlert(summary: TestRunSummary): boolean {
    return (
      summary.failed > 0 ||
      summary.errors > 0 ||
      summary.anomalies.some((a) => a.severity === 'critical')
    );
  }

  /**
   * Get the last run's report from the database
   */
  getLastRunReport(): string | null {
    const runs = this.store.getRecentRuns(1);
    if (runs.length === 0) return null;
    return this.formatter.formatFullReport(runs[0]);
  }

  /**
   * Compare current run with the previous one
   */
  getTrendComparison(
    current: TestRunSummary
  ): ReturnType<MetricsAggregator['compareToPrevious']> | null {
    const previousRuns = this.store.getRecentRuns(2);
    if (previousRuns.length < 2) return null;
    return this.metricsAggregator.compareToPrevious(current, previousRuns[1]);
  }

  private printSummary(summary: TestRunSummary): void {
    const passRate = (
      (summary.passed / summary.totalScenarios) *
      100
    ).toFixed(1);
    console.log(`\n📊 Test Run Summary`);
    console.log(`   Total: ${summary.totalScenarios} scenarios`);
    console.log(
      `   ✅ Passed: ${summary.passed} | ❌ Failed: ${summary.failed} | ⚠️ Errors: ${summary.errors} | ⏭️ Skipped: ${summary.skipped}`
    );
    console.log(`   Pass Rate: ${passRate}%`);
    console.log(
      `   Duration: ${(summary.totalDuration / 1000).toFixed(1)}s`
    );
    if (summary.avgProvingTime > 0) {
      console.log(
        `   Avg Proving Time: ${(summary.avgProvingTime / 1000).toFixed(1)}s`
      );
    }
    if (summary.anomalies.length > 0) {
      console.log(`   🔍 Anomalies: ${summary.anomalies.length}`);
      for (const anomaly of summary.anomalies) {
        console.log(
          `      ${anomaly.severity === 'critical' ? '🔴' : '🟡'} ${anomaly.description}`
        );
      }
    }
  }
}
