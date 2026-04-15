// ============================================================
// Wallet Agentic - SQLite Database Schema
// Defines all tables for test run storage, failure tracking,
// proving history, and daily metrics.
// ============================================================

import Database from 'better-sqlite3';

export function initializeDatabase(db: Database.Database): void {
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  db.exec(`
    CREATE TABLE IF NOT EXISTS test_runs (
      id                  TEXT PRIMARY KEY,
      timestamp           TEXT NOT NULL,
      network             TEXT NOT NULL,
      proving_mode        TEXT NOT NULL,
      total               INTEGER NOT NULL,
      passed              INTEGER NOT NULL,
      failed              INTEGER NOT NULL,
      errors              INTEGER NOT NULL,
      skipped             INTEGER NOT NULL,
      duration_ms         INTEGER NOT NULL,
      avg_proving_time    REAL,
      avg_latency         REAL,
      anomalies_json      TEXT,
      edge_cases_generated INTEGER DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS test_results (
      id                  INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id              TEXT NOT NULL,
      scenario_id         TEXT NOT NULL,
      scenario_name       TEXT NOT NULL,
      status              TEXT NOT NULL,
      duration_ms         INTEGER NOT NULL,
      transaction_id      TEXT,
      note_ids_json       TEXT,
      proving_duration_ms INTEGER,
      balance_before      TEXT,
      balance_after       TEXT,
      error               TEXT,
      error_stack         TEXT,
      validations_json    TEXT,
      metadata_json       TEXT,
      timestamp           TEXT NOT NULL,
      FOREIGN KEY (run_id) REFERENCES test_runs(id)
    );

    CREATE TABLE IF NOT EXISTS failure_patterns (
      pattern_hash        TEXT PRIMARY KEY,
      error_message       TEXT NOT NULL,
      scenario_id         TEXT NOT NULL,
      count               INTEGER NOT NULL DEFAULT 1,
      first_seen          TEXT NOT NULL,
      last_seen           TEXT NOT NULL,
      resolved            INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS proving_history (
      id                  INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp           TEXT NOT NULL,
      network             TEXT NOT NULL,
      proving_mode        TEXT NOT NULL,
      proving_time_ms     INTEGER NOT NULL,
      transaction_id      TEXT
    );

    CREATE TABLE IF NOT EXISTS daily_metrics (
      date                TEXT NOT NULL,
      network             TEXT NOT NULL,
      avg_latency         REAL,
      avg_proving_time    REAL,
      pass_rate           REAL,
      total_runs          INTEGER NOT NULL DEFAULT 0,
      total_scenarios     INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (date, network)
    );

    CREATE TABLE IF NOT EXISTS note_state_history (
      id                  INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id              TEXT NOT NULL,
      note_id             TEXT NOT NULL,
      scenario_id         TEXT NOT NULL,
      created_by_tx       TEXT,
      expected_recipient  TEXT,
      final_status        TEXT NOT NULL,
      stuck               INTEGER NOT NULL DEFAULT 0,
      processing_duration_ms INTEGER,
      state_transitions_json TEXT,
      first_seen_at       TEXT NOT NULL,
      resolved_at         TEXT,
      FOREIGN KEY (run_id) REFERENCES test_runs(id)
    );

    CREATE TABLE IF NOT EXISTS ntl_delivery_results (
      id                  INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id              TEXT NOT NULL,
      note_id             TEXT NOT NULL,
      scenario_id         TEXT,
      sender_account_id   TEXT NOT NULL,
      recipient_account_id TEXT NOT NULL,
      delivered           INTEGER NOT NULL,
      failure_type        TEXT,
      sync_attempts       INTEGER NOT NULL,
      details             TEXT,
      severity            TEXT,
      timestamp           TEXT NOT NULL,
      FOREIGN KEY (run_id) REFERENCES test_runs(id)
    );

    CREATE TABLE IF NOT EXISTS validation_findings (
      id                  INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id              TEXT NOT NULL,
      rule                TEXT NOT NULL,
      severity            TEXT NOT NULL,
      message             TEXT NOT NULL,
      context_json        TEXT,
      remediation         TEXT,
      scenario_id         TEXT,
      timestamp           TEXT NOT NULL,
      FOREIGN KEY (run_id) REFERENCES test_runs(id)
    );

    -- Indexes for common query patterns
    CREATE INDEX IF NOT EXISTS idx_test_results_run_id
      ON test_results(run_id);

    CREATE INDEX IF NOT EXISTS idx_test_results_scenario_id
      ON test_results(scenario_id);

    CREATE INDEX IF NOT EXISTS idx_test_results_timestamp
      ON test_results(timestamp);

    CREATE INDEX IF NOT EXISTS idx_test_runs_timestamp
      ON test_runs(timestamp);

    CREATE INDEX IF NOT EXISTS idx_proving_history_timestamp
      ON proving_history(timestamp);

    CREATE INDEX IF NOT EXISTS idx_failure_patterns_scenario_id
      ON failure_patterns(scenario_id);

    CREATE INDEX IF NOT EXISTS idx_note_state_history_run_id
      ON note_state_history(run_id);

    CREATE INDEX IF NOT EXISTS idx_note_state_history_note_id
      ON note_state_history(note_id);

    CREATE INDEX IF NOT EXISTS idx_ntl_delivery_results_run_id
      ON ntl_delivery_results(run_id);

    CREATE INDEX IF NOT EXISTS idx_validation_findings_run_id
      ON validation_findings(run_id);

    CREATE INDEX IF NOT EXISTS idx_validation_findings_severity
      ON validation_findings(severity);
  `);
}
