import {
  TestScenario,
  TestContext,
  TestResult,
  TestRunSummary,
  AnomalyReport,
} from './types.js';

export class TestRunner {
  private results: TestResult[] = [];

  async runSuite(
    scenarios: TestScenario[],
    ctx: TestContext
  ): Promise<TestRunSummary> {
    this.results = [];
    const startTime = Date.now();

    // Separate browser vs RPC-only scenarios
    const rpcScenarios = scenarios.filter((s) => !s.requiresBrowser);
    const browserScenarios = scenarios.filter((s) => s.requiresBrowser);

    // Run scenarios sequentially in dependency order.
    // The miden-client CLI uses a shared SQLite store that does not support
    // concurrent access, so all scenarios must be serialized.
    const ordered = this.topologicalSort(rpcScenarios);
    for (const scenario of ordered) {
      const result = await this.runScenario(scenario, ctx);
      this.results.push(result);
    }

    // Run browser scenarios sequentially
    for (const scenario of browserScenarios) {
      const result = await this.runScenario(scenario, ctx);
      this.results.push(result);
    }

    const totalDuration = Date.now() - startTime;
    const passed = this.results.filter((r) => r.status === 'pass').length;
    const failed = this.results.filter((r) => r.status === 'fail').length;
    const errors = this.results.filter((r) => r.status === 'error').length;
    const skipped = this.results.filter((r) => r.status === 'skip').length;

    const provingTimes = this.results
      .filter((r) => r.provingDuration !== undefined)
      .map((r) => r.provingDuration!);
    const avgProvingTime =
      provingTimes.length > 0
        ? provingTimes.reduce((a, b) => a + b, 0) / provingTimes.length
        : 0;

    const latencies = this.results
      .filter((r) => r.status !== 'skip')
      .map((r) => r.duration);
    const avgLatency =
      latencies.length > 0
        ? latencies.reduce((a, b) => a + b, 0) / latencies.length
        : 0;

    return {
      runId: ctx.runId,
      timestamp: new Date(),
      network: ctx.config.miden.network,
      provingMode: ctx.config.miden.provingMode,
      totalScenarios: scenarios.length,
      passed,
      failed,
      errors,
      skipped,
      totalDuration,
      avgProvingTime,
      avgLatency,
      results: this.results,
      anomalies: [], // filled in by agent after anomaly detection
      edgeCasesGenerated: 0,
    };
  }

  async runScenario(
    scenario: TestScenario,
    ctx: TestContext
  ): Promise<TestResult> {
    // Check if dependencies passed
    for (const depId of scenario.dependencies) {
      const depResult = this.results.find((r) => r.scenarioId === depId);
      if (depResult && depResult.status !== 'pass') {
        return {
          scenarioId: scenario.id,
          scenarioName: scenario.name,
          status: 'skip',
          duration: 0,
          validations: [],
          metadata: { reason: `Dependency '${depId}' did not pass` },
          timestamp: new Date(),
        };
      }
    }

    console.log(`  ▶ Running: ${scenario.name}...`);
    const result = await scenario.execute(ctx);
    const icon =
      result.status === 'pass'
        ? '✅'
        : result.status === 'fail'
          ? '❌'
          : result.status === 'error'
            ? '⚠️'
            : '⏭️';
    console.log(
      `  ${icon} ${scenario.name} — ${result.status} (${this.formatDuration(result.duration)})`
    );
    if (result.error) {
      console.log(`     Error: ${result.error}`);
    }
    return result;
  }

  /**
   * Groups scenarios into batches where each batch contains scenarios
   * whose dependencies are all in previous batches.
   */
  private getBatches(scenarios: TestScenario[]): TestScenario[][] {
    const batches: TestScenario[][] = [];
    const scheduled = new Set<string>();

    let remaining = [...scenarios];
    while (remaining.length > 0) {
      const batch: TestScenario[] = [];
      const nextRemaining: TestScenario[] = [];

      for (const scenario of remaining) {
        const depsReady = scenario.dependencies.every((d) => scheduled.has(d));
        if (depsReady) {
          batch.push(scenario);
        } else {
          nextRemaining.push(scenario);
        }
      }

      if (batch.length === 0) {
        // Circular dependency or missing deps — run everything remaining
        batches.push(nextRemaining);
        break;
      }

      for (const s of batch) {
        scheduled.add(s.id);
      }
      batches.push(batch);
      remaining = nextRemaining;
    }

    return batches;
  }

  private topologicalSort(scenarios: TestScenario[]): TestScenario[] {
    const scenarioMap = new Map(scenarios.map((s) => [s.id, s]));
    const visited = new Set<string>();
    const sorted: TestScenario[] = [];

    const visit = (id: string) => {
      if (visited.has(id)) return;
      visited.add(id);
      const scenario = scenarioMap.get(id);
      if (!scenario) return;
      for (const dep of scenario.dependencies) {
        visit(dep);
      }
      sorted.push(scenario);
    };

    for (const s of scenarios) {
      visit(s.id);
    }
    return sorted;
  }

  private formatDuration(ms: number): string {
    if (ms < 1000) return `${ms}ms`;
    if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
    const mins = Math.floor(ms / 60000);
    const secs = ((ms % 60000) / 1000).toFixed(0);
    return `${mins}m ${secs}s`;
  }
}
