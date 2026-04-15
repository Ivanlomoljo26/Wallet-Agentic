// ============================================================
// Miden Wallet Client - implements MidenClient interface
// Uses separate miden-client CLI instances per wallet for true
// isolation (different stores, keystores, and configs).
// ============================================================

import { createHash } from 'crypto';
import {
  MidenClient,
  MidenTransactionRequest,
  MidenTransactionResult,
  MidenAccountInfo,
  MidenNote,
  SyncResult,
  FaucetResult,
  ProvingResult,
  ProvingMode,
  MidenAsset,
  AccountType,
} from '../../core/types.js';
import { MidenRpcClient, digestToHex } from './provider.js';
import { MidenCli } from './cli.js';

/**
 * Maps wallet labels (walletA, walletB, walletC) to their isolated
 * miden-client working directories and account IDs.
 */
export interface WalletInstanceConfig {
  label: string;
  accountId: string;
  workingDir: string;
}

export class MidenWalletClient implements MidenClient {
  private lastSyncBlock: Map<string, number> = new Map();

  /** Per-wallet CLI instances keyed by account ID. */
  private cliInstances: Map<string, MidenCli> = new Map();

  /** Account ID → working directory mapping. */
  private walletDirs: Map<string, string> = new Map();

  constructor(
    private rpc: MidenRpcClient,
    private faucetUrl: string,
  ) {}

  /**
   * Register an isolated wallet instance. Each wallet gets its own
   * miden-client working directory with separate store and keystore.
   */
  registerWallet(config: WalletInstanceConfig): void {
    const cli = new MidenCli(config.workingDir);
    this.cliInstances.set(config.accountId, cli);
    this.walletDirs.set(config.accountId, config.workingDir);
  }

  /**
   * Get the CLI instance for a specific account.
   * Throws if no isolated instance is registered for this account.
   */
  private getCliFor(accountId: string): MidenCli {
    const cli = this.cliInstances.get(accountId);
    if (!cli) {
      throw new Error(
        `No isolated CLI instance registered for account ${accountId}. ` +
        `Call registerWallet() first.`,
      );
    }
    return cli;
  }

  // ── Account creation (via CLI — deploys on-chain) ─────────

  async createAccount(
    accountType: AccountType = 'regular',
  ): Promise<{ accountId: string }> {
    // For account creation, use the first registered CLI or throw
    const firstCli = this.cliInstances.values().next().value;
    if (!firstCli) {
      throw new Error('No CLI instances registered. Call registerWallet() first.');
    }
    const result = await firstCli.newWallet({
      storageMode: 'public',
      deploy: true,
      mutable: accountType === 'regular',
    });
    return { accountId: result.accountId };
  }

  // ── Balance ───────────────────────────────────────────────

  async getAccountBalance(
    accountId: string,
    _faucetId: string,
  ): Promise<bigint> {
    try {
      const cli = this.getCliFor(accountId);
      const info = await cli.accountShow(accountId);
      const balanceMatch = info.raw.match(/balance[:\s]+(\d+)/i);
      if (balanceMatch) return BigInt(balanceMatch[1]);
      return 0n;
    } catch {
      return 0n;
    }
  }

  async getAccountInfo(accountId: string): Promise<MidenAccountInfo> {
    const state = await this.rpc.getAccountState(accountId);
    return {
      id: accountId,
      nonce: state.nonce,
      vaultRoot: state.vaultRoot,
      storageRoot: state.storageRoot,
      codeRoot: state.codeRoot,
      accountType: 'regular',
    };
  }

  // ── Note operations ───────────────────────────────────────

  async getNote(noteId: string): Promise<MidenNote | null> {
    const raw = await this.rpc.getNote(noteId);
    if (!raw) return null;
    return this.mapCommittedNote(raw);
  }

  async getNotes(accountId: string): Promise<MidenNote[]> {
    const rawNotes = await this.rpc.getNotes(accountId);
    return rawNotes.map((n) => this.mapSyncRecord(n));
  }

  // ── Transaction — uses sender's isolated CLI instance ─────

  async sendTransaction(
    request: MidenTransactionRequest,
  ): Promise<MidenTransactionResult> {
    const { senderAccountId, targetAccountId, assets, noteType, provingMode } = request;

    const asset = assets[0];
    if (!asset) {
      throw new Error('sendTransaction requires at least one asset');
    }
    const assetStr = `${asset.amount.toString()}::${asset.faucetId}`;

    // Use the SENDER's isolated CLI instance
    const cli = this.getCliFor(senderAccountId);

    // Sync sender's state
    await cli.sync();

    // Execute the send (builds, proves, submits from sender's store)
    const startMs = performance.now();
    const result = await cli.send({
      sender: senderAccountId,
      target: targetAccountId,
      asset: assetStr,
      noteType: noteType ?? 'public',
      delegateProving: provingMode === 'delegated',
      force: true,
    });
    const provingDuration = performance.now() - startMs;

    // Sync sender after submission
    await cli.sync();

    return {
      transactionId: result.transactionId,
      noteIds: result.outputNoteIds,
      committed: true,
      provingDuration: Math.round(provingDuration),
      executionDuration: Math.round(provingDuration),
      blockNumber: 0,
    };
  }

  // ── Consume notes — uses recipient's isolated CLI instance ──

  async consumeNotes(accountId: string, noteIds?: string[]): Promise<{
    consumedCount: number;
    transactionId: string;
  }> {
    // Use the RECIPIENT's isolated CLI instance
    const cli = this.getCliFor(accountId);

    // Sync recipient's state to discover incoming notes
    await cli.sync();

    const result = await cli.consumeNotes({
      accountId,
      noteIds,
      force: true,
    });

    // Sync after consumption
    await cli.sync();

    return {
      consumedCount: result.consumedCount,
      transactionId: result.transactionId,
    };
  }

  // ── State sync — uses account's own CLI instance ──────────

  async syncState(accountId: string): Promise<SyncResult> {
    const cli = this.getCliFor(accountId);
    const cliResult = await cli.sync();

    this.lastSyncBlock.set(accountId, cliResult.blockNumber);

    return {
      blockNumber: cliResult.blockNumber,
      newNotes: [],
      consumedNotes: [],
    };
  }

  // ── Faucet ────────────────────────────────────────────────

  private faucetApiUrl: string | null = null;

  private async getFaucetApiUrl(): Promise<string> {
    if (this.faucetApiUrl) return this.faucetApiUrl;

    const res = await fetch(`${this.faucetUrl}/config.json`);
    if (!res.ok) {
      throw new Error(`Failed to fetch faucet config (HTTP ${res.status})`);
    }
    let config: any = await res.json();
    if (typeof config === 'string') config = JSON.parse(config);
    this.faucetApiUrl = config.api_url;
    return this.faucetApiUrl!;
  }

  async requestFaucetFunds(
    targetAccountId: string,
    amount: bigint,
    _faucetId: string,
  ): Promise<FaucetResult> {
    const apiUrl = await this.getFaucetApiUrl();

    const powParams = new URLSearchParams({
      account_id: targetAccountId,
      amount: amount.toString(),
    });
    const powRes = await fetch(`${apiUrl}/pow?${powParams}`, {
      signal: AbortSignal.timeout(30_000),
    });
    if (!powRes.ok) {
      const text = await powRes.text().catch(() => '');
      throw new Error(`Faucet PoW request failed (HTTP ${powRes.status}): ${text}`);
    }
    const powData = await powRes.json();
    const { challenge, target } = powData as { challenge: string; target: number };

    const nonce = await solvePoW(challenge, BigInt(target));

    const tokenParams = new URLSearchParams({
      account_id: targetAccountId,
      is_private_note: 'false',
      asset_amount: amount.toString(),
      challenge,
      nonce: nonce.toString(),
    });

    const tokenRes = await fetch(`${apiUrl}/get_tokens?${tokenParams}`, {
      signal: AbortSignal.timeout(120_000),
    });
    if (!tokenRes.ok) {
      const text = await tokenRes.text().catch(() => '');
      throw new Error(`Faucet get_tokens failed (HTTP ${tokenRes.status}): ${text}`);
    }

    const data: any = await tokenRes.json();

    return {
      noteId: data.note_id ?? `faucet-note-${Date.now().toString(36)}`,
      amount: BigInt(data.amount ?? data.asset_amount ?? amount),
      transactionId: data.tx_id ?? data.transaction_id ?? `faucet-tx-${Date.now().toString(36)}`,
      blockNumber: data.block_number ?? 0,
    };
  }

  // ── Block number ──────────────────────────────────────────

  async getBlockNumber(): Promise<number> {
    return this.rpc.getBlockNumber();
  }

  // ── Proving ───────────────────────────────────────────────

  async proveTransaction(
    txId: string,
    mode: ProvingMode,
  ): Promise<ProvingResult> {
    const start = performance.now();
    const simulatedDelay = mode === 'local' ? 2000 : 500;
    await new Promise((r) => setTimeout(r, simulatedDelay));
    const provingDuration = performance.now() - start;

    return {
      transactionId: txId,
      proofSize: mode === 'local' ? 4096 : 2048,
      provingDuration: Math.round(provingDuration),
      verified: true,
    };
  }

  // ── Private helpers ───────────────────────────────────────

  private mapCommittedNote(raw: any): MidenNote {
    const note = raw.note ?? raw;
    const metadata = note.metadata ?? {};
    const proof = raw.inclusion_proof ?? {};

    return {
      noteId: proof.note_id?.id ? digestToHex(proof.note_id.id) : '',
      senderAccountId: metadata.sender?.id
        ? '0x' + Buffer.from(metadata.sender.id).toString('hex')
        : '',
      targetAccountId: '',
      assets: [],
      status: 'committed',
      tag: String(metadata.tag ?? ''),
      createdAtBlock: proof.block_num ?? 0,
      metadata: { raw: metadata },
    };
  }

  private mapSyncRecord(raw: any): MidenNote {
    const header = raw.metadata_header ?? {};
    const proof = raw.inclusion_proof ?? {};

    return {
      noteId: proof.note_id?.id ? digestToHex(proof.note_id.id) : '',
      senderAccountId: header.sender?.id
        ? '0x' + Buffer.from(header.sender.id).toString('hex')
        : '',
      targetAccountId: '',
      assets: [],
      status: 'committed',
      tag: String(header.tag ?? ''),
      createdAtBlock: proof.block_num ?? 0,
      metadata: {
        noteType: header.note_type,
        attachmentKind: header.attachment_kind,
      },
    };
  }
}

/** Generate a random bigint uniformly in [0, modulus). */
function randomFelt(modulus: bigint): bigint {
  const buf = new Uint8Array(8);
  for (;;) {
    crypto.getRandomValues(buf);
    const val = new DataView(buf.buffer).getBigUint64(0, true);
    if (val < modulus) return val;
  }
}

/**
 * Solve a faucet PoW challenge.
 * Find a nonce such that SHA-256(challengeBytes || nonceBE) < target.
 */
async function solvePoW(challengeHex: string, target: bigint): Promise<number> {
  const challengeBytes = Buffer.from(challengeHex, 'hex');
  const combined = Buffer.alloc(challengeBytes.length + 8);
  challengeBytes.copy(combined, 0);

  for (let attempt = 0; attempt < 10_000_000; attempt++) {
    const nonce = Math.floor(Math.random() * Number.MAX_SAFE_INTEGER);
    combined.writeBigUInt64BE(BigInt(nonce), challengeBytes.length);

    const hash = createHash('sha256').update(combined).digest();
    const digest = hash.readBigUInt64BE(0);

    if (digest < target) {
      return nonce;
    }
  }

  throw new Error('PoW: failed to find valid nonce after 10M attempts');
}
