// ============================================================
// Wallet Agentic - Core Type Definitions
// Focused on Miden blockchain transaction testing
// ============================================================

// --- Miden-Specific Types ---

export type MidenNetwork = 'testing' | 'devnet' | 'mainnet';
export type ProvingMode = 'local' | 'delegated';
export type NoteStatus = 'pending' | 'committed' | 'processing' | 'consumed' | 'expired' | 'invalid';
export type AccountType = 'regular' | 'faucet';

export interface MidenAccountId {
  id: string; // hex-encoded account ID
  type: AccountType;
}

export interface MidenNote {
  noteId: string;
  senderAccountId: string;
  targetAccountId: string;
  assets: MidenAsset[];
  status: NoteStatus;
  tag: string;
  createdAtBlock: number;
  consumedAtBlock?: number;
  metadata?: Record<string, unknown>;
}

export interface MidenAsset {
  faucetId: string;
  amount: bigint;
}

export interface MidenTransactionRequest {
  senderAccountId: string;
  targetAccountId: string;
  assets: MidenAsset[];
  noteType: 'public' | 'private';
  provingMode: ProvingMode;
}

export interface MidenTransactionResult {
  transactionId: string;
  blockNumber: number;
  noteIds: string[];
  provingDuration: number; // ms
  executionDuration: number; // ms
  committed: boolean;
}

// --- Test Framework Types ---

export type TestCategory =
  | 'faucet'
  | 'send-receive'
  | 'note-consumption'
  | 'failed-tx'
  | 'concurrent'
  | 'network-switch'
  | 'reconnect'
  | 'proving'
  | 'stuck-notes'
  | 'ntl'
  | 'cross-wallet'
  | 'resync'
  | 'edge-case';

export type TestStatus = 'pass' | 'fail' | 'error' | 'skip';

export interface TestScenario {
  id: string;
  name: string;
  category: TestCategory;
  description: string;
  requiresBrowser: boolean;
  dependencies: string[]; // scenario IDs that must run first
  execute(ctx: TestContext): Promise<TestResult>;
}

export interface TestContext {
  config: AppConfig;
  midenClient: MidenClient;
  monitor: TransactionMonitor;
  store: DataStore;
  runId: string;
  /** Shared map of notes tracked across scenarios for validation engine use. */
  trackedNotes: Map<string, TrackedNote>;
  /** Shared map of NTL delivery results collected across scenarios. */
  ntlDeliveryResults: Map<string, NTLDeliveryResult>;
}

export interface TestResult {
  scenarioId: string;
  scenarioName: string;
  status: TestStatus;
  duration: number; // ms
  transactionId?: string;
  noteIds?: string[];
  provingDuration?: number;
  balanceBefore?: string;
  balanceAfter?: string;
  error?: string;
  errorStack?: string;
  validations: ValidationResult[];
  metadata: Record<string, unknown>;
  timestamp: Date;
}

export interface ValidationResult {
  check: string;
  passed: boolean;
  expected: string;
  actual: string;
  severity: 'critical' | 'warning' | 'info';
}

export interface TestRunSummary {
  runId: string;
  timestamp: Date;
  network: MidenNetwork;
  provingMode: ProvingMode;
  totalScenarios: number;
  passed: number;
  failed: number;
  errors: number;
  skipped: number;
  totalDuration: number;
  avgProvingTime: number;
  avgLatency: number;
  results: TestResult[];
  anomalies: AnomalyReport[];
  edgeCasesGenerated: number;
}

// --- Monitoring Types ---

export interface TransactionMonitor {
  trackTransaction(txId: string, timeoutMs?: number): Promise<TransactionTrackingResult>;
  trackNoteConsumption(noteId: string, timeoutMs?: number): Promise<NoteTrackingResult>;
}

export interface TransactionTrackingResult {
  transactionId: string;
  submitted: number; // timestamp
  committed?: number; // timestamp
  latency: number; // ms
  blockNumber?: number;
  status: 'confirmed' | 'pending' | 'failed' | 'timeout';
}

export interface NoteTrackingResult {
  noteId: string;
  created: number;
  consumed?: number;
  consumptionLatency: number; // ms
  status: NoteStatus | 'timeout';
}

// --- Anomaly Detection Types ---

export interface AnomalyReport {
  type: 'latency' | 'proving_time' | 'failure_pattern' | 'note_stuck' | 'regression';
  severity: 'critical' | 'warning' | 'info';
  description: string;
  scenarioId?: string;
  currentValue?: number;
  historicalMean?: number;
  historicalStdDev?: number;
  recommendation: string;
}

// --- Learning Types ---

export interface FailurePattern {
  patternHash: string;
  errorMessage: string;
  scenarioId: string;
  count: number;
  firstSeen: Date;
  lastSeen: Date;
  resolved: boolean;
}

export interface EdgeCaseScenario {
  baseScenarioId: string;
  variation: string;
  parameters: Record<string, unknown>;
}

// --- Configuration Types ---

export interface AppConfig {
  miden: {
    nodeRpcUrl: string;
    network: MidenNetwork;
    provingMode: ProvingMode;
    faucetUrl: string;
    faucetAccountId: string;
    remoteProverUrl: string;
    ntlEndpointUrl: string;
  };
  wallets: {
    walletA: string;
    walletB: string;
    walletC: string;
  };
  slack: {
    channelId: string;
    channelName: string;
    webhookUrl: string;
  };
  extensionWallet: {
    delegated: { avgMs: number; minMs: number; maxMs: number };
    local: { avgMs: number; minMs: number; maxMs: number };
  };
  scheduler: {
    morningHour: number;
    morningMinute: number;
    eveningHour: number;
    eveningMinute: number;
  };
  thresholds: {
    txLatencyMs: number;
    noteConsumptionTimeoutMs: number;
    provingTimeoutMs: number;
    stuckNoteThresholdMs: number;
    ntlDeliveryTimeoutMs: number;
  };
  dbPath: string;
}

// --- Interfaces for modules ---

export interface MidenClient {
  createAccount(accountType: AccountType): Promise<{ accountId: string }>;
  getAccountBalance(accountId: string, faucetId: string): Promise<bigint>;
  getAccountInfo(accountId: string): Promise<MidenAccountInfo>;
  getNote(noteId: string): Promise<MidenNote | null>;
  getNotes(accountId: string): Promise<MidenNote[]>;
  sendTransaction(request: MidenTransactionRequest): Promise<MidenTransactionResult>;
  consumeNotes(accountId: string, noteIds?: string[]): Promise<{ consumedCount: number; transactionId: string }>;
  syncState(accountId: string): Promise<SyncResult>;
  requestFaucetFunds(targetAccountId: string, amount: bigint, faucetId: string): Promise<FaucetResult>;
  getBlockNumber(): Promise<number>;
  proveTransaction(txId: string, mode: ProvingMode): Promise<ProvingResult>;
}

export interface MidenAccountInfo {
  id: string;
  nonce: bigint;
  vaultRoot: string;
  storageRoot: string;
  codeRoot: string;
  accountType: AccountType;
}

export interface SyncResult {
  blockNumber: number;
  newNotes: string[];
  consumedNotes: string[];
}

export interface FaucetResult {
  noteId: string;
  amount: bigint;
  transactionId: string;
  blockNumber: number;
}

export interface ProvingResult {
  transactionId: string;
  proofSize: number; // bytes
  provingDuration: number; // ms
  verified: boolean;
}

export interface DataStore {
  saveTestRun(summary: TestRunSummary): void;
  saveTestResult(result: TestResult, runId: string): void;
  getRecentRuns(count: number): TestRunSummary[];
  getLastRunResults(): TestResult[];
  getScenarioHistory(scenarioId: string, count: number): TestResult[];
  getMetricsForAnomaly(scenarioId: string): { mean: number; stdDev: number; values: number[] };
  saveFailurePattern(pattern: FailurePattern): void;
  getFailurePatterns(scenarioId?: string): FailurePattern[];
  getGasHistory(count: number): { timestamp: Date; provingTime: number }[];
  getDailyMetrics(days: number): DailyMetrics[];
  saveNoteStateHistory(runId: string, note: TrackedNote): void;
  saveNTLDeliveryResult(runId: string, result: NTLDeliveryResult, senderAccountId: string, recipientAccountId: string, scenarioId?: string): void;
  saveValidationFinding(runId: string, finding: { rule: string; severity: string; message: string; context: Record<string, unknown>; remediation?: string; scenarioId?: string }): void;
  getStuckNoteHistory(count: number): Array<{ noteId: string; runId: string; stuck: boolean; processingDurationMs: number; finalStatus: string; timestamp: string }>;
  getNTLDeliveryHistory(count: number): Array<{ noteId: string; delivered: boolean; failureType: string | null; syncAttempts: number; timestamp: string }>;
}

export interface DailyMetrics {
  date: string;
  network: string;
  avgLatency: number;
  avgProvingTime: number;
  passRate: number;
  totalRuns: number;
  totalScenarios: number;
}

// --- Stuck Note / Consuming Stage Types ---

export interface NoteStateTransition {
  fromState: NoteStatus | null;
  toState: NoteStatus;
  timestamp: number; // epoch ms
}

export interface TrackedNote {
  noteId: string;
  createdByTx: string;
  expectedRecipient: string;
  scenarioId: string;
  firstSeenAt: number; // epoch ms
  stateHistory: NoteStateTransition[];
  currentStatus: NoteStatus;
  recipientDiscovered: boolean;
}

export interface StuckNoteResult {
  noteId: string;
  stuck: boolean;
  currentStatus: NoteStatus;
  processingDurationMs: number;
  threshold: number;
  createdByTx: string;
}

// --- NTL Delivery Types ---

export type NTLFailureType =
  | 'note_not_committed'
  | 'ntl_delivery_failure'
  | 'recipient_sync_failure';

export interface NTLDeliveryResult {
  noteId: string;
  delivered: boolean;
  failureType: NTLFailureType | null;
  details: string;
  syncAttempts: number;
  severity?: 'critical' | 'warning' | 'info';
}

// --- Scheduler Types ---

export type RunType = 'morning' | 'evening' | 'manual';

export interface ScheduledRunConfig {
  runType: RunType;
  suite: string;
  environment: MidenNetwork;
}
