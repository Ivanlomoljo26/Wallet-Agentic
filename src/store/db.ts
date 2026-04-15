// ============================================================
// Wallet Agentic - SQLite Data Store Implementation
// Implements DataStore interface using better-sqlite3.
// ============================================================

import Database from 'better-sqlite3';
import { DataStore, TestRunSummary, TestResult, FailurePattern, DailyMetrics, TrackedNote, NTLDeliveryResult } from '../core/types.js';
import { initializeDatabase } from './schema.js';

export function createDataStore(dbPath: string): DataStore {
  const db = new Database(dbPath);
  initializeDatabase(db);

  // ---- Prepared statements ----

  const insertTestRun = db.prepare(`
    INSERT INTO test_runs (
      id, timestamp, network, proving_mode, total, passed, failed,
      errors, skipped, duration_ms, avg_proving_time, avg_latency,
      anomalies_json, edge_cases_generated
    ) VALUES (
      @id, @timestamp, @network, @provingMode, @total, @passed, @failed,
      @errors, @skipped, @durationMs, @avgProvingTime, @avgLatency,
      @anomaliesJson, @edgeCasesGenerated
    )
  `);

  const insertTestResult = db.prepare(`
    INSERT INTO test_results (
      run_id, scenario_id, scenario_name, status, duration_ms,
      transaction_id, note_ids_json, proving_duration_ms,
      balance_before, balance_after, error, error_stack,
      validations_json, metadata_json, timestamp
    ) VALUES (
      @runId, @scenarioId, @scenarioName, @status, @durationMs,
      @transactionId, @noteIdsJson, @provingDurationMs,
      @balanceBefore, @balanceAfter, @error, @errorStack,
      @validationsJson, @metadataJson, @timestamp
    )
  `);

  const selectRecentRuns = db.prepare(`
    SELECT * FROM test_runs ORDER BY timestamp DESC LIMIT ?
  `);

  const selectResultsByRunId = db.prepare(`
    SELECT * FROM test_results WHERE run_id = ? ORDER BY id
  `);

  const selectLatestRunId = db.prepare(`
    SELECT id FROM test_runs ORDER BY timestamp DESC LIMIT 1
  `);

  const selectScenarioHistory = db.prepare(`
    SELECT * FROM test_results
    WHERE scenario_id = ?
    ORDER BY timestamp DESC
    LIMIT ?
  `);

  const selectScenarioDurations = db.prepare(`
    SELECT duration_ms FROM test_results
    WHERE scenario_id = ?
    ORDER BY timestamp DESC
    LIMIT 30
  `);

  const upsertFailurePattern = db.prepare(`
    INSERT OR REPLACE INTO failure_patterns (
      pattern_hash, error_message, scenario_id, count,
      first_seen, last_seen, resolved
    ) VALUES (
      @patternHash, @errorMessage, @scenarioId, @count,
      @firstSeen, @lastSeen, @resolved
    )
  `);

  const selectFailurePatterns = db.prepare(`
    SELECT * FROM failure_patterns ORDER BY last_seen DESC
  `);

  const selectFailurePatternsByScenario = db.prepare(`
    SELECT * FROM failure_patterns WHERE scenario_id = ? ORDER BY last_seen DESC
  `);

  const selectProvingHistory = db.prepare(`
    SELECT timestamp, proving_time_ms FROM proving_history
    ORDER BY timestamp DESC
    LIMIT ?
  `);

  const insertProvingHistory = db.prepare(`
    INSERT INTO proving_history (
      timestamp, network, proving_mode, proving_time_ms, transaction_id
    ) VALUES (@timestamp, @network, @provingMode, @provingTimeMs, @transactionId)
  `);

  const selectDailyMetrics = db.prepare(`
    SELECT * FROM daily_metrics
    ORDER BY date DESC
    LIMIT ?
  `);

  const insertNoteStateHistory = db.prepare(`
    INSERT INTO note_state_history (
      run_id, note_id, scenario_id, created_by_tx, expected_recipient,
      final_status, stuck, processing_duration_ms, state_transitions_json,
      first_seen_at, resolved_at
    ) VALUES (
      @runId, @noteId, @scenarioId, @createdByTx, @expectedRecipient,
      @finalStatus, @stuck, @processingDurationMs, @stateTransitionsJson,
      @firstSeenAt, @resolvedAt
    )
  `);

  const insertNTLDeliveryResult = db.prepare(`
    INSERT INTO ntl_delivery_results (
      run_id, note_id, scenario_id, sender_account_id, recipient_account_id,
      delivered, failure_type, sync_attempts, details, severity, timestamp
    ) VALUES (
      @runId, @noteId, @scenarioId, @senderAccountId, @recipientAccountId,
      @delivered, @failureType, @syncAttempts, @details, @severity, @timestamp
    )
  `);

  const insertValidationFinding = db.prepare(`
    INSERT INTO validation_findings (
      run_id, rule, severity, message, context_json, remediation, scenario_id, timestamp
    ) VALUES (
      @runId, @rule, @severity, @message, @contextJson, @remediation, @scenarioId, @timestamp
    )
  `);

  const selectStuckNoteHistory = db.prepare(`
    SELECT note_id, run_id, stuck, processing_duration_ms, final_status, first_seen_at
    FROM note_state_history
    ORDER BY first_seen_at DESC
    LIMIT ?
  `);

  const selectNTLDeliveryHistory = db.prepare(`
    SELECT note_id, delivered, failure_type, sync_attempts, timestamp
    FROM ntl_delivery_results
    ORDER BY timestamp DESC
    LIMIT ?
  `);

  const upsertDailyMetrics = db.prepare(`
    INSERT INTO daily_metrics (
      date, network, avg_latency, avg_proving_time,
      pass_rate, total_runs, total_scenarios
    ) VALUES (
      @date, @network, @avgLatency, @avgProvingTime,
      @passRate, @totalRuns, @totalScenarios
    )
    ON CONFLICT(date, network) DO UPDATE SET
      avg_latency      = @avgLatency,
      avg_proving_time = @avgProvingTime,
      pass_rate        = @passRate,
      total_runs       = total_runs + 1,
      total_scenarios  = total_scenarios + @totalScenarios
  `);

  // ---- Helper functions ----

  function serializeDate(d: Date): string {
    return d.toISOString();
  }

  function rowToTestResult(row: Record<string, unknown>): TestResult {
    return {
      scenarioId: row.scenario_id as string,
      scenarioName: row.scenario_name as string,
      status: row.status as TestResult['status'],
      duration: row.duration_ms as number,
      transactionId: (row.transaction_id as string) || undefined,
      noteIds: row.note_ids_json ? JSON.parse(row.note_ids_json as string) : undefined,
      provingDuration: (row.proving_duration_ms as number) || undefined,
      balanceBefore: (row.balance_before as string) || undefined,
      balanceAfter: (row.balance_after as string) || undefined,
      error: (row.error as string) || undefined,
      errorStack: (row.error_stack as string) || undefined,
      validations: row.validations_json ? JSON.parse(row.validations_json as string) : [],
      metadata: row.metadata_json ? JSON.parse(row.metadata_json as string) : {},
      timestamp: new Date(row.timestamp as string),
    };
  }

  function rowToTestRunSummary(row: Record<string, unknown>, includeResults: boolean = true): TestRunSummary {
    const runId = row.id as string;
    const results = includeResults
      ? (selectResultsByRunId.all(runId) as Record<string, unknown>[]).map(rowToTestResult)
      : [];

    return {
      runId,
      timestamp: new Date(row.timestamp as string),
      network: row.network as TestRunSummary['network'],
      provingMode: row.proving_mode as TestRunSummary['provingMode'],
      totalScenarios: row.total as number,
      passed: row.passed as number,
      failed: row.failed as number,
      errors: row.errors as number,
      skipped: row.skipped as number,
      totalDuration: row.duration_ms as number,
      avgProvingTime: (row.avg_proving_time as number) || 0,
      avgLatency: (row.avg_latency as number) || 0,
      results,
      anomalies: row.anomalies_json ? JSON.parse(row.anomalies_json as string) : [],
      edgeCasesGenerated: (row.edge_cases_generated as number) || 0,
    };
  }

  function rowToFailurePattern(row: Record<string, unknown>): FailurePattern {
    return {
      patternHash: row.pattern_hash as string,
      errorMessage: row.error_message as string,
      scenarioId: row.scenario_id as string,
      count: row.count as number,
      firstSeen: new Date(row.first_seen as string),
      lastSeen: new Date(row.last_seen as string),
      resolved: (row.resolved as number) === 1,
    };
  }

  // ---- Transactional helpers ----

  const saveRunTransaction = db.transaction((summary: TestRunSummary) => {
    insertTestRun.run({
      id: summary.runId,
      timestamp: serializeDate(summary.timestamp),
      network: summary.network,
      provingMode: summary.provingMode,
      total: summary.totalScenarios,
      passed: summary.passed,
      failed: summary.failed,
      errors: summary.errors,
      skipped: summary.skipped,
      durationMs: summary.totalDuration,
      avgProvingTime: summary.avgProvingTime,
      avgLatency: summary.avgLatency,
      anomaliesJson: JSON.stringify(summary.anomalies),
      edgeCasesGenerated: summary.edgeCasesGenerated,
    });

    for (const result of summary.results) {
      insertTestResult.run({
        runId: summary.runId,
        scenarioId: result.scenarioId,
        scenarioName: result.scenarioName,
        status: result.status,
        durationMs: result.duration,
        transactionId: result.transactionId ?? null,
        noteIdsJson: result.noteIds ? JSON.stringify(result.noteIds) : null,
        provingDurationMs: result.provingDuration ?? null,
        balanceBefore: result.balanceBefore ?? null,
        balanceAfter: result.balanceAfter ?? null,
        error: result.error ?? null,
        errorStack: result.errorStack ?? null,
        validationsJson: JSON.stringify(result.validations),
        metadataJson: JSON.stringify(result.metadata),
        timestamp: serializeDate(result.timestamp),
      });

      // Also record proving history if we have proving duration
      if (result.provingDuration != null && result.provingDuration > 0) {
        insertProvingHistory.run({
          timestamp: serializeDate(result.timestamp),
          network: summary.network,
          provingMode: summary.provingMode,
          provingTimeMs: result.provingDuration,
          transactionId: result.transactionId ?? null,
        });
      }
    }
  });

  // ---- DataStore implementation ----

  const store: DataStore = {
    saveTestRun(summary: TestRunSummary): void {
      saveRunTransaction(summary);
    },

    saveTestResult(result: TestResult, runId: string): void {
      insertTestResult.run({
        runId,
        scenarioId: result.scenarioId,
        scenarioName: result.scenarioName,
        status: result.status,
        durationMs: result.duration,
        transactionId: result.transactionId ?? null,
        noteIdsJson: result.noteIds ? JSON.stringify(result.noteIds) : null,
        provingDurationMs: result.provingDuration ?? null,
        balanceBefore: result.balanceBefore ?? null,
        balanceAfter: result.balanceAfter ?? null,
        error: result.error ?? null,
        errorStack: result.errorStack ?? null,
        validationsJson: JSON.stringify(result.validations),
        metadataJson: JSON.stringify(result.metadata),
        timestamp: serializeDate(result.timestamp),
      });
    },

    getRecentRuns(count: number): TestRunSummary[] {
      const rows = selectRecentRuns.all(count) as Record<string, unknown>[];
      return rows.map((row) => rowToTestRunSummary(row));
    },

    getLastRunResults(): TestResult[] {
      const latestRow = selectLatestRunId.get() as Record<string, unknown> | undefined;
      if (!latestRow) return [];
      const runId = latestRow.id as string;
      const rows = selectResultsByRunId.all(runId) as Record<string, unknown>[];
      return rows.map(rowToTestResult);
    },

    getScenarioHistory(scenarioId: string, count: number): TestResult[] {
      const rows = selectScenarioHistory.all(scenarioId, count) as Record<string, unknown>[];
      return rows.map(rowToTestResult);
    },

    getMetricsForAnomaly(scenarioId: string): { mean: number; stdDev: number; values: number[] } {
      const rows = selectScenarioDurations.all(scenarioId) as Record<string, unknown>[];
      const values = rows.map((r) => r.duration_ms as number);

      if (values.length === 0) {
        return { mean: 0, stdDev: 0, values: [] };
      }

      const sum = values.reduce((a, b) => a + b, 0);
      const mean = sum / values.length;
      const squaredDiffs = values.map((v) => (v - mean) ** 2);
      const variance = squaredDiffs.reduce((a, b) => a + b, 0) / values.length;
      const stdDev = Math.sqrt(variance);

      return { mean, stdDev, values };
    },

    saveFailurePattern(pattern: FailurePattern): void {
      upsertFailurePattern.run({
        patternHash: pattern.patternHash,
        errorMessage: pattern.errorMessage,
        scenarioId: pattern.scenarioId,
        count: pattern.count,
        firstSeen: serializeDate(pattern.firstSeen),
        lastSeen: serializeDate(pattern.lastSeen),
        resolved: pattern.resolved ? 1 : 0,
      });
    },

    getFailurePatterns(scenarioId?: string): FailurePattern[] {
      const rows = scenarioId
        ? (selectFailurePatternsByScenario.all(scenarioId) as Record<string, unknown>[])
        : (selectFailurePatterns.all() as Record<string, unknown>[]);
      return rows.map(rowToFailurePattern);
    },

    getGasHistory(count: number): { timestamp: Date; provingTime: number }[] {
      const rows = selectProvingHistory.all(count) as Record<string, unknown>[];
      return rows.map((row) => ({
        timestamp: new Date(row.timestamp as string),
        provingTime: row.proving_time_ms as number,
      }));
    },

    getDailyMetrics(days: number): DailyMetrics[] {
      const rows = selectDailyMetrics.all(days) as Record<string, unknown>[];
      return rows.map((row) => ({
        date: row.date as string,
        network: row.network as string,
        avgLatency: (row.avg_latency as number) || 0,
        avgProvingTime: (row.avg_proving_time as number) || 0,
        passRate: (row.pass_rate as number) || 0,
        totalRuns: (row.total_runs as number) || 0,
        totalScenarios: (row.total_scenarios as number) || 0,
      }));
    },

    saveNoteStateHistory(runId: string, note: TrackedNote): void {
      const stuck = note.currentStatus === 'processing' || note.currentStatus === 'invalid';
      const processingEntry = note.stateHistory.find((t) => t.toState === 'processing');
      const processingDurationMs = processingEntry
        ? Date.now() - processingEntry.timestamp
        : 0;

      insertNoteStateHistory.run({
        runId,
        noteId: note.noteId,
        scenarioId: note.scenarioId,
        createdByTx: note.createdByTx,
        expectedRecipient: note.expectedRecipient,
        finalStatus: note.currentStatus,
        stuck: stuck ? 1 : 0,
        processingDurationMs,
        stateTransitionsJson: JSON.stringify(note.stateHistory),
        firstSeenAt: new Date(note.firstSeenAt).toISOString(),
        resolvedAt: note.currentStatus === 'consumed'
          ? new Date().toISOString()
          : null,
      });
    },

    saveNTLDeliveryResult(
      runId: string,
      result: NTLDeliveryResult,
      senderAccountId: string,
      recipientAccountId: string,
      scenarioId?: string,
    ): void {
      insertNTLDeliveryResult.run({
        runId,
        noteId: result.noteId,
        scenarioId: scenarioId ?? null,
        senderAccountId,
        recipientAccountId,
        delivered: result.delivered ? 1 : 0,
        failureType: result.failureType ?? null,
        syncAttempts: result.syncAttempts,
        details: result.details,
        severity: result.severity ?? null,
        timestamp: new Date().toISOString(),
      });
    },

    saveValidationFinding(
      runId: string,
      finding: {
        rule: string;
        severity: string;
        message: string;
        context: Record<string, unknown>;
        remediation?: string;
        scenarioId?: string;
      },
    ): void {
      insertValidationFinding.run({
        runId,
        rule: finding.rule,
        severity: finding.severity,
        message: finding.message,
        contextJson: JSON.stringify(finding.context),
        remediation: finding.remediation ?? null,
        scenarioId: finding.scenarioId ?? null,
        timestamp: new Date().toISOString(),
      });
    },

    getStuckNoteHistory(count: number) {
      const rows = selectStuckNoteHistory.all(count) as Record<string, unknown>[];
      return rows.map((row) => ({
        noteId: row.note_id as string,
        runId: row.run_id as string,
        stuck: (row.stuck as number) === 1,
        processingDurationMs: (row.processing_duration_ms as number) || 0,
        finalStatus: row.final_status as string,
        timestamp: row.first_seen_at as string,
      }));
    },

    getNTLDeliveryHistory(count: number) {
      const rows = selectNTLDeliveryHistory.all(count) as Record<string, unknown>[];
      return rows.map((row) => ({
        noteId: row.note_id as string,
        delivered: (row.delivered as number) === 1,
        failureType: (row.failure_type as string) || null,
        syncAttempts: (row.sync_attempts as number) || 0,
        timestamp: row.timestamp as string,
      }));
    },
  };

  // Attach updateDailyMetrics as a supplementary method accessible via the returned object.
  // The DataStore interface doesn't declare it, so we add it on the export side.
  function updateDailyMetrics(summary: TestRunSummary): void {
    const dateStr = summary.timestamp.toISOString().slice(0, 10); // YYYY-MM-DD
    const passRate =
      summary.totalScenarios > 0
        ? summary.passed / summary.totalScenarios
        : 0;

    upsertDailyMetrics.run({
      date: dateStr,
      network: summary.network,
      avgLatency: summary.avgLatency,
      avgProvingTime: summary.avgProvingTime,
      passRate,
      totalRuns: 1,
      totalScenarios: summary.totalScenarios,
    });
  }

  return Object.assign(store, { updateDailyMetrics });
}
