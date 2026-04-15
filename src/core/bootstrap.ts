import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'fs';
import { dirname, resolve } from 'path';
import { AppConfig, MidenClient } from './types.js';

interface WalletState {
  walletA: string;
  walletB: string;
  walletC: string;
  faucetAccountId: string;
  createdAt: string;
  network: string;
}

const WALLET_STATE_FILE = 'data/wallets.json';

/**
 * Bootstrap the test environment:
 *  1. Check if wallets already exist (saved in data/wallets.json)
 *  2. If not, create 3 fresh test wallets via the Miden node
 *  3. Request initial faucet funds for wallet A
 *  4. Update config in-memory with the wallet IDs
 */
export async function bootstrapEnvironment(
  config: AppConfig,
  midenClient: MidenClient,
): Promise<AppConfig> {
  const statePath = resolve(WALLET_STATE_FILE);

  // Check for existing wallet state
  if (existsSync(statePath)) {
    console.log('📂 Loading existing wallet state...');
    const state: WalletState = JSON.parse(readFileSync(statePath, 'utf-8'));

    // Verify wallets are for the same network
    if (state.network === config.miden.network) {
      config.wallets.walletA = state.walletA;
      config.wallets.walletB = state.walletB;
      config.wallets.walletC = state.walletC;
      if (!config.miden.faucetAccountId && state.faucetAccountId) {
        config.miden.faucetAccountId = state.faucetAccountId;
      }
      console.log(`   Wallet A: ${state.walletA}`);
      console.log(`   Wallet B: ${state.walletB}`);
      console.log(`   Wallet C: ${state.walletC}`);
      return config;
    }

    console.log(
      `   Saved wallets are for '${state.network}' but current network is '${config.miden.network}'. Creating fresh wallets...`,
    );
  }

  // Check if wallets are already configured via .env
  if (config.wallets.walletA && config.wallets.walletB && config.wallets.walletC) {
    console.log('📂 Using wallet IDs from .env configuration');
    return config;
  }

  // Create fresh wallets
  console.log('🔑 Creating fresh test wallets...');

  const [walletA, walletB, walletC] = await Promise.all([
    midenClient.createAccount('regular'),
    midenClient.createAccount('regular'),
    midenClient.createAccount('regular'),
  ]);

  config.wallets.walletA = walletA.accountId;
  config.wallets.walletB = walletB.accountId;
  config.wallets.walletC = walletC.accountId;

  console.log(`   ✅ Wallet A: ${walletA.accountId}`);
  console.log(`   ✅ Wallet B: ${walletB.accountId}`);
  console.log(`   ✅ Wallet C: ${walletC.accountId}`);

  // Fund wallet A from the faucet so tests can run
  if (config.miden.faucetAccountId) {
    console.log('\n💰 Requesting initial faucet funds for Wallet A...');
    try {
      const faucetResult = await midenClient.requestFaucetFunds(
        walletA.accountId,
        10000n, // initial funding
        config.miden.faucetAccountId,
      );
      console.log(`   ✅ Received ${faucetResult.amount} tokens (note: ${faucetResult.noteId})`);

      // Wait a bit for the note to be committed
      console.log('   ⏳ Waiting for faucet note to commit...');
      await new Promise((r) => setTimeout(r, 5000));
      await midenClient.syncState(walletA.accountId);
      console.log('   ✅ Wallet A synced');
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.log(`   ⚠️ Faucet funding failed: ${msg}`);
      console.log('   Tests will attempt faucet requests during execution.');
    }
  }

  // Save wallet state for future runs
  const state: WalletState = {
    walletA: walletA.accountId,
    walletB: walletB.accountId,
    walletC: walletC.accountId,
    faucetAccountId: config.miden.faucetAccountId,
    createdAt: new Date().toISOString(),
    network: config.miden.network,
  };

  const dir = dirname(statePath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(statePath, JSON.stringify(state, null, 2));
  console.log(`   💾 Wallet state saved to ${WALLET_STATE_FILE}\n`);

  return config;
}
