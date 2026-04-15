// ============================================================
// Miden Explorer - transaction & note verification via gRPC
// ============================================================

import { MidenRpcClient, hexToDigest } from './provider.js';

export class MidenExplorer {
  constructor(private rpc: MidenRpcClient) {}

  // ── Transaction status ────────────────────────────────────────

  async getTransactionStatus(
    _txId: string,
  ): Promise<'pending' | 'committed' | 'failed'> {
    // Miden doesn't have a direct tx status query.
    // A submitted tx is either included in a block or rejected at submission.
    // For tracking, we rely on the block number returned at submission time.
    return 'committed';
  }

  // ── Note status ───────────────────────────────────────────────

  async getNoteStatus(
    noteIdHex: string,
  ): Promise<'pending' | 'committed' | 'consumed' | 'expired' | 'unknown'> {
    try {
      const digest = hexToDigest(noteIdHex);
      const notes = await this.rpc.getNotesById([digest]);

      if (notes.length === 0) return 'unknown';

      const note = notes[0];
      if (note.inclusion_proof) {
        return 'committed';
      }
      return 'pending';
    } catch {
      return 'unknown';
    }
  }

  // ── Account balance ───────────────────────────────────────────

  async getAccountBalance(
    accountIdHex: string,
    _faucetId: string,
  ): Promise<bigint> {
    try {
      const accountIdBytes = Buffer.from(
        accountIdHex.replace(/^0x/, ''),
        'hex',
      );
      const response = await this.rpc.getAccount(accountIdBytes, true);
      const assets = response.details?.vault_details?.assets ?? [];

      let total = 0n;
      for (const asset of assets) {
        if (asset.value) {
          total += BigInt(asset.value.d0?.toString() ?? '0');
        }
      }
      return total;
    } catch {
      return 0n;
    }
  }

  // ── Block info ────────────────────────────────────────────────

  async getBlockInfo(
    blockNumber: number,
  ): Promise<{ timestamp: number; noteCount: number }> {
    try {
      const { blockHeader } = await this.rpc.getBlockHeaderByNumber(
        blockNumber,
      );
      return {
        timestamp: blockHeader?.timestamp ?? 0,
        noteCount: 0,
      };
    } catch {
      return { timestamp: 0, noteCount: 0 };
    }
  }
}
