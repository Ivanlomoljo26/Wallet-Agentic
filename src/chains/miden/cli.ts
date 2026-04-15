// ============================================================
// Miden CLI Wrapper
// Shells out to `miden-client` binary for transaction operations
// that require the Miden prover (build, prove, submit).
// ============================================================

import { execFile } from 'child_process';
import { resolve } from 'path';

/** Result of a CLI command execution. */
export interface CliResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/** Parsed result of a `miden-client send` command. */
export interface CliSendResult {
  transactionId: string;
  outputNoteIds: string[];
  provingDurationMs: number;
  raw: string;
}

/** Parsed result of a `miden-client new-wallet` command. */
export interface CliWalletResult {
  accountId: string;
  raw: string;
}

/** Parsed result of a `miden-client consume-notes` command. */
export interface CliConsumeResult {
  consumedCount: number;
  transactionId: string;
  raw: string;
}

/** Parsed result of a `miden-client sync` command. */
export interface CliSyncResult {
  blockNumber: number;
  newPublicNotes: number;
  committedNotes: number;
  consumedNotes: number;
  raw: string;
}

/** Parsed result of a `miden-client account` command. */
export interface CliAccountInfo {
  accountId: string;
  nonce: string;
  codeCommitment: string;
  storageCommitment: string;
  vaultCommitment: string;
  raw: string;
}

const BINARY = 'miden-client';
const DEFAULT_TIMEOUT_MS = 120_000; // 2 min for proving

/**
 * Wrapper around the `miden-client` CLI binary.
 * All commands run in the project's working directory (where .miden/ lives).
 */
export class MidenCli {
  private cwd: string;

  constructor(workingDir?: string) {
    this.cwd = workingDir ?? resolve(process.cwd());
  }

  // ── Core executor ──────────────────────────────────────────

  /**
   * Execute a miden-client command and return raw stdout/stderr.
   */
  async exec(args: string[], timeoutMs = DEFAULT_TIMEOUT_MS): Promise<CliResult> {
    return new Promise((resolve, reject) => {
      const proc = execFile(
        BINARY,
        args,
        {
          cwd: this.cwd,
          timeout: timeoutMs,
          maxBuffer: 10 * 1024 * 1024, // 10 MB
          env: { ...process.env },
        },
        (error, stdout, stderr) => {
          if (error && (error as any).killed) {
            reject(new Error(`miden-client timed out after ${timeoutMs}ms: ${args.join(' ')}`));
            return;
          }

          const exitCode = error ? (error as any).code ?? 1 : 0;
          resolve({ stdout: stdout ?? '', stderr: stderr ?? '', exitCode });
        },
      );
    });
  }

  /**
   * Execute and throw on non-zero exit.
   */
  private async run(args: string[], timeoutMs?: number): Promise<CliResult> {
    const result = await this.exec(args, timeoutMs);
    if (result.exitCode !== 0) {
      // Combine stdout + stderr for error context
      const output = (result.stderr + '\n' + result.stdout).trim();
      throw new Error(`miden-client ${args[0]} failed (exit ${result.exitCode}): ${output}`);
    }
    return result;
  }

  // ── Sync ───────────────────────────────────────────────────

  async sync(): Promise<CliSyncResult> {
    const result = await this.run(['sync'], 60_000);
    const combined = result.stdout + result.stderr;

    const blockMatch = combined.match(/State synced to block (\d+)/);
    const newNotesMatch = combined.match(/New public notes:\s*(\d+)/);
    const committedMatch = combined.match(/Committed notes:\s*(\d+)/);
    const consumedMatch = combined.match(/Tracked notes consumed:\s*(\d+)/);

    return {
      blockNumber: blockMatch ? parseInt(blockMatch[1], 10) : 0,
      newPublicNotes: newNotesMatch ? parseInt(newNotesMatch[1], 10) : 0,
      committedNotes: committedMatch ? parseInt(committedMatch[1], 10) : 0,
      consumedNotes: consumedMatch ? parseInt(consumedMatch[1], 10) : 0,
      raw: combined,
    };
  }

  // ── Wallet creation ────────────────────────────────────────

  async newWallet(opts?: {
    storageMode?: 'public' | 'private';
    deploy?: boolean;
    mutable?: boolean;
  }): Promise<CliWalletResult> {
    const args = ['new-wallet'];
    args.push('--storage-mode', opts?.storageMode ?? 'public');
    if (opts?.mutable) args.push('--mutable');
    if (opts?.deploy) args.push('--deploy');

    const result = await this.run(args, 60_000);
    const combined = result.stdout + result.stderr;

    // Parse: "To view account details execute miden-client.exe account -s 0x..."
    const match = combined.match(/account -s (0x[0-9a-fA-F]+)/);
    if (!match) {
      throw new Error(`Failed to parse wallet ID from miden-client output: ${combined}`);
    }

    return {
      accountId: match[1],
      raw: combined,
    };
  }

  // ── Send (pay-to-id) ──────────────────────────────────────

  async send(opts: {
    sender?: string;
    target: string;
    asset: string; // format: "<AMOUNT>::<FAUCET_ID>"
    noteType: 'public' | 'private';
    delegateProving?: boolean;
    force?: boolean;
  }): Promise<CliSendResult> {
    const args = ['send'];
    if (opts.sender) args.push('--sender', opts.sender);
    args.push('--target', opts.target);
    args.push('--asset', opts.asset);
    args.push('--note-type', opts.noteType);
    if (opts.delegateProving) args.push('--delegate-proving');
    if (opts.force !== false) args.push('--force'); // default to --force to skip confirmation

    const startMs = performance.now();
    const result = await this.run(args, DEFAULT_TIMEOUT_MS);
    const provingDurationMs = performance.now() - startMs;
    const combined = result.stdout + result.stderr;

    // Parse transaction ID from output
    // Look for patterns like "Transaction submitted" or hex transaction IDs
    const txIdMatch = combined.match(/Transaction ID:\s*(0x[0-9a-fA-F]+)/i)
      ?? combined.match(/transaction[^:]*:\s*(0x[0-9a-fA-F]+)/i);

    // Parse output note IDs — CLI outputs them as "- 0x..." under "Output notes:"
    const noteIds: string[] = [];
    const outputSection = combined.split(/Output notes:/i)[1] ?? '';
    const noteIdMatches = outputSection.matchAll(/[-–]\s*(0x[0-9a-fA-F]{64})/g);
    for (const m of noteIdMatches) {
      noteIds.push(m[1]);
    }

    return {
      transactionId: txIdMatch?.[1] ?? `cli-tx-${Date.now().toString(36)}`,
      outputNoteIds: noteIds,
      provingDurationMs: Math.round(provingDurationMs),
      raw: combined,
    };
  }

  // ── Consume notes ──────────────────────────────────────────

  async consumeNotes(opts?: {
    accountId?: string;
    noteIds?: string[];
    force?: boolean;
  }): Promise<CliConsumeResult> {
    const args = ['consume-notes'];
    if (opts?.accountId) args.push('--account', opts.accountId);
    if (opts?.noteIds?.length) args.push(...opts.noteIds);
    if (opts?.force !== false) args.push('--force');

    const result = await this.run(args, DEFAULT_TIMEOUT_MS);
    const combined = result.stdout + result.stderr;

    const txIdMatch = combined.match(/Transaction ID:\s*(0x[0-9a-fA-F]+)/i);
    // Count consumed notes from "The following notes will be consumed:" section
    const consumeSection = combined.split(/notes will be consumed/i)[1] ?? '';
    const consumedNotes = [...consumeSection.matchAll(/[-–]\s*(0x[0-9a-fA-F]{64})/g)];

    return {
      consumedCount: consumedNotes.length || 1,
      transactionId: txIdMatch?.[1] ?? `cli-consume-${Date.now().toString(36)}`,
      raw: combined,
    };
  }

  // ── Account info ───────────────────────────────────────────

  async accountShow(accountId: string): Promise<CliAccountInfo> {
    const result = await this.run(['account', '-s', accountId], 30_000);
    const combined = result.stdout + result.stderr;

    const nonceMatch = combined.match(/nonce:\s*(\d+)/i);
    const codeMatch = combined.match(/code commitment:\s*(0x[0-9a-fA-F]+)/i);
    const storageMatch = combined.match(/storage commitment:\s*(0x[0-9a-fA-F]+)/i);
    const vaultMatch = combined.match(/vault commitment:\s*(0x[0-9a-fA-F]+)/i);

    return {
      accountId,
      nonce: nonceMatch?.[1] ?? '0',
      codeCommitment: codeMatch?.[1] ?? '',
      storageCommitment: storageMatch?.[1] ?? '',
      vaultCommitment: vaultMatch?.[1] ?? '',
      raw: combined,
    };
  }

  /**
   * Parse the sender's fungible asset balance for a specific faucet
   * from `account -s` output. Returns 0 if the account holds no asset
   * from that faucet, or throws if the CLI call itself fails.
   *
   * The account table uses box-drawing characters:
   *   │ Fungible Asset ┆ 0x... ┆ <amount> │
   * The regex here finds a Fungible Asset row containing the given
   * faucet hex and extracts the next decimal integer on that row.
   */
  async getBalance(accountId: string, faucetHex: string): Promise<bigint> {
    const result = await this.run(['account', '-s', accountId], 30_000);
    const combined = result.stdout + result.stderr;

    const escapedFaucet = faucetHex.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const assetRegex = new RegExp(
      `Fungible Asset[^\\n]*?${escapedFaucet}[^\\n]*?(\\d+)`,
      'i',
    );
    const match = combined.match(assetRegex);
    return match ? BigInt(match[1]) : 0n;
  }

  // ── Account listing ────────────────────────────────────────

  async accountList(): Promise<string[]> {
    const result = await this.run(['account', '--list'], 15_000);
    const combined = result.stdout + result.stderr;

    const ids: string[] = [];
    const matches = combined.matchAll(/(0x[0-9a-fA-F]{28,30})/g);
    for (const m of matches) {
      if (!ids.includes(m[1])) ids.push(m[1]);
    }
    return ids;
  }

  // ── Set default account ────────────────────────────────────

  async setDefaultAccount(accountId: string): Promise<void> {
    await this.run(['account', '--default', accountId], 15_000);
  }

  // ── Notes listing ──────────────────────────────────────────

  async notesList(filter?: 'all' | 'expected' | 'committed' | 'consumed' | 'processing' | 'consumable'): Promise<string> {
    const args = ['notes', '--list', filter ?? 'all'];
    const result = await this.run(args, 15_000);
    return result.stdout + result.stderr;
  }

  // ── Mint (only works if you own the faucet account) ────────

  async mint(opts: {
    target: string;
    asset: string;
    noteType: 'public' | 'private';
    delegateProving?: boolean;
    force?: boolean;
  }): Promise<CliSendResult> {
    const args = ['mint'];
    args.push('--target', opts.target);
    args.push('--asset', opts.asset);
    args.push('--note-type', opts.noteType);
    if (opts.delegateProving) args.push('--delegate-proving');
    if (opts.force !== false) args.push('--force');

    const startMs = performance.now();
    const result = await this.run(args, DEFAULT_TIMEOUT_MS);
    const provingDurationMs = performance.now() - startMs;
    const combined = result.stdout + result.stderr;

    return {
      transactionId: `cli-mint-${Date.now().toString(36)}`,
      outputNoteIds: [],
      provingDurationMs: Math.round(provingDurationMs),
      raw: combined,
    };
  }

  // ── Note export (for private note delivery) ────────────────

  async noteExport(noteIdPrefix: string, outputPath: string): Promise<string> {
    const result = await this.run(
      ['export', noteIdPrefix, '--note', '-e', 'full', '-f', outputPath],
      15_000,
    );
    return result.stdout + result.stderr;
  }

  // ── Note import (receive exported private notes) ──────────

  async noteImport(filePath: string): Promise<string> {
    const result = await this.run(['import', filePath], 15_000);
    return result.stdout + result.stderr;
  }

  // ── NTL: fetch private notes ──────────────────────────────

  async notesFetch(): Promise<string> {
    const result = await this.run(['notes', '--fetch'], 30_000);
    return result.stdout + result.stderr;
  }

  // ── Client info ────────────────────────────────────────────

  async info(): Promise<{ blockNumber: number; trackedAccounts: number; raw: string }> {
    const result = await this.run(['info'], 15_000);
    const combined = result.stdout + result.stderr;

    const blockMatch = combined.match(/Block number:\s*(\d+)/);
    const accountsMatch = combined.match(/Tracked accounts:\s*(\d+)/);

    return {
      blockNumber: blockMatch ? parseInt(blockMatch[1], 10) : 0,
      trackedAccounts: accountsMatch ? parseInt(accountsMatch[1], 10) : 0,
      raw: combined,
    };
  }
}
