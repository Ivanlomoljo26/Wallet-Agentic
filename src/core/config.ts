import { config as dotenvConfig } from 'dotenv';
import { AppConfig } from './types.js';

dotenvConfig();

function env(key: string, defaultValue?: string): string {
  const value = process.env[key] ?? defaultValue;
  if (value === undefined) {
    throw new Error(`Missing required environment variable: ${key}`);
  }
  return value;
}

function envInt(key: string, defaultValue: number): number {
  const value = process.env[key];
  return value ? parseInt(value, 10) : defaultValue;
}

export function loadConfig(): AppConfig {
  return {
    miden: {
      nodeRpcUrl: env('MIDEN_NODE_RPC_URL', 'http://localhost:57291'),
      network: env('MIDEN_NODE_NETWORK', 'testing') as AppConfig['miden']['network'],
      provingMode: env('MIDEN_PROVING_MODE', 'local') as AppConfig['miden']['provingMode'],
      faucetUrl: env('MIDEN_FAUCET_URL', 'http://localhost:8080'),
      faucetAccountId: env('MIDEN_FAUCET_ACCOUNT_ID', ''),
      remoteProverUrl: env('MIDEN_REMOTE_PROVER_URL', 'https://tx-prover.testnet.miden.io'),
      ntlEndpointUrl: env('MIDEN_NTL_URL', 'https://transport.miden.io'),
    },
    wallets: {
      walletA: env('MIDEN_TEST_WALLET_A_ID', ''),
      walletB: env('MIDEN_TEST_WALLET_B_ID', ''),
      walletC: env('MIDEN_TEST_WALLET_C_ID', ''),
    },
    slack: {
      channelId: env('SLACK_CHANNEL_ID', ''),
      channelName: env('SLACK_REPORT_CHANNEL_NAME', 'wallet-testing'),
      webhookUrl: env('SLACK_WEBHOOK_URL', ''),
    },
    scheduler: {
      morningHour: envInt('MORNING_RUN_HOUR', 8),
      morningMinute: envInt('MORNING_RUN_MINUTE', 0),
      eveningHour: envInt('EVENING_RUN_HOUR', 20),
      eveningMinute: envInt('EVENING_RUN_MINUTE', 0),
    },
    extensionWallet: {
      delegated: {
        avgMs: envInt('MIDEN_EXT_DELEGATED_AVG_MS', 14400),
        minMs: envInt('MIDEN_EXT_DELEGATED_MIN_MS', 9000),
        maxMs: envInt('MIDEN_EXT_DELEGATED_MAX_MS', 20000),
      },
      local: {
        avgMs: envInt('MIDEN_EXT_LOCAL_AVG_MS', 22900),
        minMs: envInt('MIDEN_EXT_LOCAL_MIN_MS', 15000),
        maxMs: envInt('MIDEN_EXT_LOCAL_MAX_MS', 30000),
      },
    },
    thresholds: {
      txLatencyMs: envInt('TX_LATENCY_THRESHOLD_MS', 30000),
      noteConsumptionTimeoutMs: envInt('NOTE_CONSUMPTION_TIMEOUT_MS', 60000),
      provingTimeoutMs: envInt('PROVING_TIMEOUT_MS', 120000),
      stuckNoteThresholdMs: envInt('STUCK_NOTE_THRESHOLD_MS', 300000),
      ntlDeliveryTimeoutMs: envInt('NTL_DELIVERY_TIMEOUT_MS', 300000),
    },
    dbPath: env('DB_PATH', './data/wallet-agentic.db'),
  };
}
