// ============================================================
// Prover Health Monitor
// Detects delegated & local prover issues during a test run:
//   - pre-flight reachability of the delegated prover endpoint
//   - per-method duration baselines + outlier detection
//   - batch-over-batch degradation trend
//   - clustered proving failures (suspected outage)
//   - local prover crash signatures (OOM / panic / proof errors)
//   - timeout-approaching early warnings
// ============================================================

export type ProvingMethod = 'local' | 'delegated';

// ── Thresholds ──────────────────────────────────────────────

const SLOW_OUTLIER_RATIO = 1.5;
const SEVERE_OUTLIER_RATIO = 2.5;
const DEGRADATION_SLOWDOWN_PCT = 30;
const CLUSTER_MIN = 2;
const TIMEOUT_WARN_FRACTION = 0.8;
const MIN_BASELINE_SAMPLES = 3;
const PROBE_TIMEOUT_MS = 5_000;

// Stderr patterns that indicate the local prover itself crashed or
// genuinely failed to generate a proof (as opposed to generic slowness).
const LOCAL_CRASH_PATTERNS: { pattern: RegExp; label: string }[] = [
  { pattern: /out of memory|oom|killed/i, label: 'OOM / killed' },
  { pattern: /panic(ked)?|unwrap/i, label: 'panic' },
  { pattern: /proof generation failed|prover.*error/i, label: 'proof generation failed' },
  { pattern: /stack overflow/i, label: 'stack overflow' },
];

// ── Input record shape ──────────────────────────────────────

export interface TxSample {
  index: number;
  batch: string;
  method: ProvingMethod;
  durationMs: number;
  error?: string;
}

// ── Output shape ────────────────────────────────────────────

export interface OutlierRecord {
  txIndex: number;
  batch: string;
  method: ProvingMethod;
  durationMs: number;
  baselineMs: number;
  ratio: number;
}

export interface DegradationRecord {
  method: ProvingMethod;
  firstBatchName: string;
  laterBatchName: string;
  firstBatchAvgMs: number;
  laterBatchAvgMs: number;
  slowdownPct: number;
}

export interface ClusterRecord {
  method: ProvingMethod;
  startIndex: number;
  count: number;
  sampleError: string;
}

export interface CrashRecord {
  txIndex: number;
  method: ProvingMethod;
  pattern: string;
  error: string;
}

export interface DelegatedHealthProbe {
  checked: boolean;
  reachable: boolean;
  probeLatencyMs?: number;
  httpStatus?: number;
  error?: string;
  endpoint: string;
}

export type DiagnosticSeverity = 'ok' | 'warning' | 'critical';

export interface ProverDiagnostic {
  delegatedHealth: DelegatedHealthProbe;
  baselines: {
    local?: { medianMs: number; samples: number };
    delegated?: { medianMs: number; samples: number };
  };
  slowOutliers: OutlierRecord[];
  severeOutliers: OutlierRecord[];
  timeoutWarnings: OutlierRecord[];
  degradation: DegradationRecord[];
  clusteredFailures: ClusterRecord[];
  localProverCrashes: CrashRecord[];
  severity: DiagnosticSeverity;
  banner?: string;
}

// ── Monitor ─────────────────────────────────────────────────

export class ProverHealthMonitor {
  private samples: TxSample[] = [];
  private delegatedProbe: DelegatedHealthProbe = {
    checked: false,
    reachable: false,
    endpoint: '',
  };

  /**
   * Probe the delegated prover endpoint for reachability before the
   * matrix starts. A fast HEAD request — any HTTP response (including
   * 404 or 405) means the service is up; network-level failure means
   * it's unreachable. gRPC-only services still terminate TCP, so
   * fetch() will at least complete with an error we can classify.
   */
  async probeDelegatedProver(endpoint: string): Promise<void> {
    this.delegatedProbe.endpoint = endpoint;
    this.delegatedProbe.checked = true;

    const startMs = performance.now();
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
      try {
        const res = await fetch(endpoint, {
          method: 'HEAD',
          signal: controller.signal,
        });
        this.delegatedProbe.reachable = true;
        this.delegatedProbe.httpStatus = res.status;
      } finally {
        clearTimeout(timer);
      }
    } catch (err: any) {
      // A connection-level error means unreachable. A gRPC endpoint may
      // refuse HEAD but still complete the TCP handshake — in that case
      // node-fetch surfaces an HTTP parse error, which we treat as
      // "reachable but not HTTP." We only flag hard network failures.
      const msg = err?.message ?? String(err);
      const isNetworkFailure =
        /ENOTFOUND|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|abort|timeout/i.test(msg);
      this.delegatedProbe.reachable = !isNetworkFailure;
      if (isNetworkFailure) {
        this.delegatedProbe.error = msg.slice(0, 200);
      }
    } finally {
      this.delegatedProbe.probeLatencyMs = Math.round(performance.now() - startMs);
    }
  }

  /** Record a tx result (success or failure). */
  record(sample: TxSample): void {
    this.samples.push(sample);
  }

  /**
   * Compute the full diagnostic. Call once after all batches finish.
   * `provingTimeoutMs` is the hard CLI timeout (for early-warning
   * threshold at 80%).
   */
  finalize(provingTimeoutMs: number): ProverDiagnostic {
    const diagnostic: ProverDiagnostic = {
      delegatedHealth: { ...this.delegatedProbe },
      baselines: {},
      slowOutliers: [],
      severeOutliers: [],
      timeoutWarnings: [],
      degradation: [],
      clusteredFailures: [],
      localProverCrashes: [],
      severity: 'ok',
    };

    const successfulByMethod = new Map<ProvingMethod, TxSample[]>();
    for (const s of this.samples) {
      if (s.error) continue;
      const arr = successfulByMethod.get(s.method) ?? [];
      arr.push(s);
      successfulByMethod.set(s.method, arr);
    }

    // ── Baselines (median of first MIN_BASELINE_SAMPLES per method) ──
    for (const [method, txs] of successfulByMethod) {
      if (txs.length < MIN_BASELINE_SAMPLES) continue;
      const head = txs
        .slice(0, MIN_BASELINE_SAMPLES)
        .map((t) => t.durationMs)
        .sort((a, b) => a - b);
      const medianMs = head[Math.floor(head.length / 2)];
      diagnostic.baselines[method] = { medianMs, samples: head.length };
    }

    // ── Outliers (slow / severe) ──
    for (const s of this.samples) {
      if (s.error) continue;
      const baseline = diagnostic.baselines[s.method]?.medianMs;
      if (!baseline) continue;
      const ratio = s.durationMs / baseline;
      if (ratio >= SEVERE_OUTLIER_RATIO) {
        diagnostic.severeOutliers.push({
          txIndex: s.index,
          batch: s.batch,
          method: s.method,
          durationMs: s.durationMs,
          baselineMs: baseline,
          ratio: Number(ratio.toFixed(2)),
        });
      } else if (ratio >= SLOW_OUTLIER_RATIO) {
        diagnostic.slowOutliers.push({
          txIndex: s.index,
          batch: s.batch,
          method: s.method,
          durationMs: s.durationMs,
          baselineMs: baseline,
          ratio: Number(ratio.toFixed(2)),
        });
      }
    }

    // ── Timeout early-warnings (any tx crossing 80% of the hard limit) ──
    const warnThreshold = provingTimeoutMs * TIMEOUT_WARN_FRACTION;
    for (const s of this.samples) {
      if (s.durationMs >= warnThreshold) {
        diagnostic.timeoutWarnings.push({
          txIndex: s.index,
          batch: s.batch,
          method: s.method,
          durationMs: s.durationMs,
          baselineMs: provingTimeoutMs,
          ratio: Number((s.durationMs / provingTimeoutMs).toFixed(2)),
        });
      }
    }

    // ── Degradation trend (first batch vs later batches per method) ──
    for (const [method, txs] of successfulByMethod) {
      const batchAvgs = new Map<string, number>();
      const batchOrder: string[] = [];
      for (const t of txs) {
        if (!batchAvgs.has(t.batch)) batchOrder.push(t.batch);
      }
      for (const batch of batchOrder) {
        const durs = txs.filter((t) => t.batch === batch).map((t) => t.durationMs);
        batchAvgs.set(batch, durs.reduce((a, b) => a + b, 0) / durs.length);
      }
      if (batchOrder.length < 2) continue;
      const firstBatch = batchOrder[0];
      const firstAvg = batchAvgs.get(firstBatch)!;
      for (let i = 1; i < batchOrder.length; i++) {
        const laterBatch = batchOrder[i];
        const laterAvg = batchAvgs.get(laterBatch)!;
        const slowdownPct = ((laterAvg - firstAvg) / firstAvg) * 100;
        if (slowdownPct >= DEGRADATION_SLOWDOWN_PCT) {
          diagnostic.degradation.push({
            method,
            firstBatchName: firstBatch,
            laterBatchName: laterBatch,
            firstBatchAvgMs: Math.round(firstAvg),
            laterBatchAvgMs: Math.round(laterAvg),
            slowdownPct: Number(slowdownPct.toFixed(1)),
          });
        }
      }
    }

    // ── Clustered proving failures per method ──
    // Walk samples in order, tracking runs of proving-category failures
    // within each method. Reset the counter on any success or non-proving
    // failure. When count hits CLUSTER_MIN, open a cluster record and
    // keep extending it while the run continues.
    const runState = new Map<
      ProvingMethod,
      { count: number; startIndex: number; sampleError: string } | null
    >();
    const openClusters = new Map<ProvingMethod, ClusterRecord>();
    for (const s of this.samples) {
      const isProvingFailure = s.error && this.isProvingError(s.error);
      const state = runState.get(s.method) ?? null;

      if (isProvingFailure) {
        if (!state) {
          runState.set(s.method, {
            count: 1,
            startIndex: s.index,
            sampleError: s.error!,
          });
        } else {
          state.count += 1;
          runState.set(s.method, state);
          if (state.count >= CLUSTER_MIN) {
            const existing = openClusters.get(s.method);
            if (existing) {
              existing.count = state.count;
            } else {
              const newCluster: ClusterRecord = {
                method: s.method,
                startIndex: state.startIndex,
                count: state.count,
                sampleError: state.sampleError.slice(0, 200),
              };
              openClusters.set(s.method, newCluster);
              diagnostic.clusteredFailures.push(newCluster);
            }
          }
        }
      } else {
        runState.set(s.method, null);
        openClusters.delete(s.method);
      }
    }

    // ── Local crash signatures ──
    for (const s of this.samples) {
      if (!s.error || s.method !== 'local') continue;
      for (const { pattern, label } of LOCAL_CRASH_PATTERNS) {
        if (pattern.test(s.error)) {
          diagnostic.localProverCrashes.push({
            txIndex: s.index,
            method: s.method,
            pattern: label,
            error: s.error.slice(0, 200),
          });
          break;
        }
      }
    }

    // ── Severity + banner ──
    diagnostic.severity = this.computeSeverity(diagnostic);
    diagnostic.banner = this.buildBanner(diagnostic);

    return diagnostic;
  }

  // ── Helpers ───────────────────────────────────────────────

  private isProvingError(error: string): boolean {
    const e = error.toLowerCase();
    return /prov|proof/.test(e);
  }

  private computeSeverity(d: ProverDiagnostic): DiagnosticSeverity {
    if (d.delegatedHealth.checked && !d.delegatedHealth.reachable) return 'critical';
    if (d.severeOutliers.length > 0) return 'critical';
    if (d.clusteredFailures.length > 0) return 'critical';
    if (d.localProverCrashes.length > 0) return 'critical';
    if (d.degradation.length > 0) return 'critical';
    if (d.slowOutliers.length > 0) return 'warning';
    if (d.timeoutWarnings.length > 0) return 'warning';
    return 'ok';
  }

  private buildBanner(d: ProverDiagnostic): string | undefined {
    const parts: string[] = [];
    if (d.delegatedHealth.checked && !d.delegatedHealth.reachable) {
      parts.push(`delegated prover UNREACHABLE (${d.delegatedHealth.endpoint})`);
    }
    if (d.clusteredFailures.length > 0) {
      const total = d.clusteredFailures.reduce((sum, c) => sum + c.count, 0);
      parts.push(`${total} clustered proving failures (suspected prover outage)`);
    }
    if (d.severeOutliers.length > 0) {
      parts.push(`${d.severeOutliers.length} severe proving outlier(s) (>2.5x baseline)`);
    }
    if (d.localProverCrashes.length > 0) {
      parts.push(`${d.localProverCrashes.length} local prover crash signature(s)`);
    }
    if (d.degradation.length > 0) {
      const worst = d.degradation.reduce((a, b) =>
        a.slowdownPct > b.slowdownPct ? a : b,
      );
      parts.push(
        `${worst.method} prover degraded ${worst.slowdownPct}% ` +
          `(${worst.firstBatchName} -> ${worst.laterBatchName})`,
      );
    }
    if (parts.length === 0) return undefined;
    return `PROVER ISSUE: ${parts.join(' | ')}`;
  }
}

// ── Slack section formatter ─────────────────────────────────

export function formatProverDiagnosticSection(
  d: ProverDiagnostic,
  formatDuration: (ms: number) => string,
): string {
  const lines: string[] = [];
  lines.push(`*Prover Health Diagnostic*`);

  // Delegated health line
  if (d.delegatedHealth.checked) {
    if (d.delegatedHealth.reachable) {
      const probe =
        d.delegatedHealth.probeLatencyMs != null
          ? ` (${d.delegatedHealth.probeLatencyMs}ms)`
          : '';
      lines.push(`• Delegated prover: reachable${probe}`);
    } else {
      lines.push(
        `• Delegated prover: UNREACHABLE — \`${d.delegatedHealth.endpoint}\`` +
          (d.delegatedHealth.error ? ` (${d.delegatedHealth.error})` : ''),
      );
    }
  }

  // Baselines
  if (d.baselines.delegated) {
    lines.push(
      `• Delegated baseline (median): ${formatDuration(d.baselines.delegated.medianMs)} (n=${d.baselines.delegated.samples})`,
    );
  }
  if (d.baselines.local) {
    lines.push(
      `• Local baseline (median): ${formatDuration(d.baselines.local.medianMs)} (n=${d.baselines.local.samples})`,
    );
  }

  // Signal counts
  lines.push(`• Slow outliers: ${d.slowOutliers.length}`);
  lines.push(`• Severe outliers: ${d.severeOutliers.length}`);
  lines.push(`• Timeout warnings: ${d.timeoutWarnings.length}`);
  lines.push(`• Clustered failures: ${d.clusteredFailures.length}`);
  lines.push(`• Local crash signatures: ${d.localProverCrashes.length}`);
  lines.push(`• Degraded batches: ${d.degradation.length}`);

  // Severe outlier details
  if (d.severeOutliers.length > 0) {
    lines.push('');
    lines.push(`_Severe outliers (>2.5x baseline):_`);
    for (const o of d.severeOutliers.slice(0, 5)) {
      lines.push(
        `• Tx #${o.txIndex} (${o.method}): ${formatDuration(o.durationMs)} — ${o.ratio}x baseline`,
      );
    }
    if (d.severeOutliers.length > 5) {
      lines.push(`• ... and ${d.severeOutliers.length - 5} more`);
    }
  }

  // Slow outlier details (only when no severe ones — avoid duplication noise)
  if (d.severeOutliers.length === 0 && d.slowOutliers.length > 0) {
    lines.push('');
    lines.push(`_Slow outliers (>1.5x baseline):_`);
    for (const o of d.slowOutliers.slice(0, 5)) {
      lines.push(
        `• Tx #${o.txIndex} (${o.method}): ${formatDuration(o.durationMs)} — ${o.ratio}x baseline`,
      );
    }
    if (d.slowOutliers.length > 5) {
      lines.push(`• ... and ${d.slowOutliers.length - 5} more`);
    }
  }

  // Clustered failures
  if (d.clusteredFailures.length > 0) {
    lines.push('');
    lines.push(`_Clustered proving failures (suspected outage):_`);
    for (const c of d.clusteredFailures) {
      lines.push(
        `• ${c.method}: ${c.count} consecutive failures from Tx #${c.startIndex}`,
      );
      lines.push(`• Sample: \`${c.sampleError.slice(0, 120)}\``);
    }
  }

  // Degradation
  if (d.degradation.length > 0) {
    lines.push('');
    lines.push(`_Batch-over-batch degradation:_`);
    for (const deg of d.degradation) {
      lines.push(
        `• ${deg.method}: ${deg.firstBatchName} ${formatDuration(deg.firstBatchAvgMs)} -> ${deg.laterBatchName} ${formatDuration(deg.laterBatchAvgMs)} (+${deg.slowdownPct}%)`,
      );
    }
  }

  // Local crashes
  if (d.localProverCrashes.length > 0) {
    lines.push('');
    lines.push(`_Local prover crash signatures:_`);
    for (const c of d.localProverCrashes.slice(0, 5)) {
      lines.push(`• Tx #${c.txIndex}: ${c.pattern}`);
    }
    if (d.localProverCrashes.length > 5) {
      lines.push(`• ... and ${d.localProverCrashes.length - 5} more`);
    }
  }

  // Timeout warnings
  if (d.timeoutWarnings.length > 0) {
    lines.push('');
    lines.push(`_Timeout early-warnings (>80% of hard limit):_`);
    for (const t of d.timeoutWarnings.slice(0, 5)) {
      lines.push(
        `• Tx #${t.txIndex} (${t.method}): ${formatDuration(t.durationMs)} — ${Math.round(t.ratio * 100)}% of timeout`,
      );
    }
    if (d.timeoutWarnings.length > 5) {
      lines.push(`• ... and ${d.timeoutWarnings.length - 5} more`);
    }
  }

  return lines.join('\n');
}

/** Concise prover root-cause section for the root-cause thread reply. */
export function formatProverRootCause(d: ProverDiagnostic): string | undefined {
  if (d.severity === 'ok') return undefined;

  const lines: string[] = [];
  lines.push(`*🧪 Prover (${d.severity.toUpperCase()}):*`);

  if (d.delegatedHealth.checked && !d.delegatedHealth.reachable) {
    lines.push(
      `• Delegated prover unreachable at \`${d.delegatedHealth.endpoint}\`. ` +
        `All delegated batches likely failed or fell back to slow paths. ` +
        `Check the prover service health before interpreting timing data.`,
    );
  }

  if (d.clusteredFailures.length > 0) {
    for (const c of d.clusteredFailures) {
      lines.push(
        `• ${c.method} prover: ${c.count} consecutive proving failures starting at Tx #${c.startIndex} — ` +
          `suspected prover outage or overload rather than per-tx issue.`,
      );
    }
  }

  if (d.severeOutliers.length > 0) {
    const byMethod = new Map<ProvingMethod, number>();
    for (const o of d.severeOutliers) {
      byMethod.set(o.method, (byMethod.get(o.method) ?? 0) + 1);
    }
    for (const [method, count] of byMethod) {
      lines.push(
        `• ${method} prover: ${count} transaction(s) ran >2.5× the session baseline — ` +
          `indicates acute slowdown (overload, resource contention, or upstream queueing).`,
      );
    }
  }

  if (d.degradation.length > 0) {
    for (const deg of d.degradation) {
      lines.push(
        `• ${deg.method} prover degraded ${deg.slowdownPct}% from ${deg.firstBatchName} to ${deg.laterBatchName} ` +
          `(${Math.round(deg.firstBatchAvgMs / 1000)}s → ${Math.round(deg.laterBatchAvgMs / 1000)}s avg). ` +
          `Consistent with load accumulating during the run.`,
      );
    }
  }

  if (d.localProverCrashes.length > 0) {
    const patterns = [...new Set(d.localProverCrashes.map((c) => c.pattern))].join(', ');
    lines.push(
      `• Local prover crash signatures detected: ${patterns}. ` +
        `This is a real local-prover failure, not generic slowness — ` +
        `check host memory/CPU and miden-client version.`,
    );
  }

  if (
    d.slowOutliers.length > 0 &&
    d.severeOutliers.length === 0 &&
    d.clusteredFailures.length === 0
  ) {
    lines.push(
      `• ${d.slowOutliers.length} transaction(s) ran >1.5× baseline but stayed under the severe threshold — ` +
        `prover is sluggish but functional. Worth watching on the next run.`,
    );
  }

  if (d.timeoutWarnings.length > 0 && d.severeOutliers.length === 0) {
    lines.push(
      `• ${d.timeoutWarnings.length} transaction(s) crossed 80% of the hard proving timeout — ` +
        `a further slowdown would start causing outright timeouts.`,
    );
  }

  return lines.join('\n');
}
