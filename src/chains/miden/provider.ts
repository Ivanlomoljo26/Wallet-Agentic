// ============================================================
// Miden RPC Client - gRPC interface to a Miden node
// Uses the official Miden proto definitions from 0xMiden/miden-node
// ============================================================

import { createRequire } from 'module';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

// Use createRequire to load CJS-only gRPC modules reliably under tsx/ESM
const require = createRequire(import.meta.url);
const grpc = require('@grpc/grpc-js') as typeof import('@grpc/grpc-js');
const protoLoader = require('@grpc/proto-loader') as typeof import('@grpc/proto-loader');

// Resolve proto path relative to project root
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PROTO_DIR = resolve(__dirname, '..', '..', '..', 'proto');
const RPC_PROTO = resolve(PROTO_DIR, 'rpc.proto');

// ── Proto-derived type helpers ──────────────────────────────

interface Digest {
  d0: string | number | Long;
  d1: string | number | Long;
  d2: string | number | Long;
  d3: string | number | Long;
}

interface Long {
  low: number;
  high: number;
  unsigned: boolean;
}

interface AccountIdProto {
  id: Buffer;
}

interface BlockHeader {
  version: number;
  block_num: number;
  timestamp: number;
  prev_block_commitment: Digest;
  account_root: Digest;
  nullifier_root: Digest;
  note_root: Digest;
  tx_commitment: Digest;
}

interface AccountHeader {
  account_id: AccountIdProto;
  vault_root: Digest;
  storage_commitment: Digest;
  code_commitment: Digest;
  nonce: string | number;
}

export interface AccountState {
  nonce: bigint;
  vaultRoot: string;
  storageRoot: string;
  codeRoot: string;
}

export interface RpcStatusResult {
  version: string;
  store: { version: string; status: string; chain_tip: number };
  block_producer: { version: string; status: string; chain_tip: number };
}

// ── Client class ────────────────────────────────────────────

export class MidenRpcClient {
  private client: any;
  private readonly timeoutMs: number;
  private genesisDigest: string | null = null;

  constructor(
    private rpcUrl: string,
    options?: { timeoutMs?: number },
  ) {
    this.timeoutMs = options?.timeoutMs ?? 15_000;

    // Load proto definitions
    const packageDefinition = protoLoader.loadSync(RPC_PROTO, {
      keepCase: true,
      longs: String,
      enums: String,
      defaults: true,
      oneofs: true,
      includeDirs: [PROTO_DIR],
    });

    const protoDescriptor = grpc.loadPackageDefinition(packageDefinition);
    const rpcPackage = protoDescriptor.rpc as any;

    // Determine credentials based on URL
    const isSecure = rpcUrl.startsWith('https://');
    const credentials = isSecure
      ? grpc.credentials.createSsl()
      : grpc.credentials.createInsecure();

    // Strip protocol prefix for gRPC target
    const target = rpcUrl
      .replace('https://', '')
      .replace('http://', '');

    this.client = new rpcPackage.Api(target, credentials, {
      'grpc.max_receive_message_length': 16 * 1024 * 1024,
      'grpc.max_send_message_length': 16 * 1024 * 1024,
    });
  }

  /**
   * Fetch and cache the genesis commitment digest from the node.
   * Required as an Accept header parameter for write RPC methods.
   */
  async ensureGenesisDigest(): Promise<string> {
    if (this.genesisDigest) return this.genesisDigest;
    const status = await this.call<{}, any>('Status', {});
    const gc = status.genesis_commitment;
    if (gc) {
      // Format genesis commitment as hex digest for the Accept header
      const parts = [gc.d0, gc.d1, gc.d2, gc.d3].map((v: string | number) => {
        const n = BigInt(v);
        return n.toString(16).padStart(16, '0');
      });
      this.genesisDigest = parts.join('');
    }
    return this.genesisDigest ?? '';
  }

  // ── Helper: promisify a unary gRPC call ───────────────────

  private call<TReq, TRes>(
    method: string,
    request: TReq,
    metadata?: Record<string, string>,
  ): Promise<TRes> {
    return new Promise((resolve, reject) => {
      const deadline = new Date(Date.now() + this.timeoutMs);
      const grpcMetadata = new grpc.Metadata();
      if (metadata) {
        for (const [key, value] of Object.entries(metadata)) {
          grpcMetadata.set(key, value);
        }
      }
      this.client[method](
        request,
        grpcMetadata,
        { deadline },
        (err: any | null, response: TRes) => {
          if (err) {
            reject(
              new Error(
                `gRPC ${method} failed (code ${err.code}): ${err.message}`,
              ),
            );
          } else {
            resolve(response);
          }
        },
      );
    });
  }

  // ── Health / Status ───────────────────────────────────────

  async getStatus(): Promise<RpcStatusResult> {
    const response = await this.call<{}, any>('Status', {});
    return response as RpcStatusResult;
  }

  async isHealthy(): Promise<boolean> {
    try {
      await this.getStatus();
      return true;
    } catch {
      return false;
    }
  }

  // ── Block queries ─────────────────────────────────────────

  async getBlockNumber(): Promise<number> {
    const response = await this.call<{}, any>('Status', {});
    return response?.store?.chain_tip ?? 0;
  }

  async getBlockHeaderByNumber(blockNum?: number): Promise<{
    blockHeader: BlockHeader;
    chainLength?: number;
  }> {
    const request: any = {};
    if (blockNum !== undefined) {
      request.block_num = blockNum;
    }
    const response = await this.call<any, any>(
      'GetBlockHeaderByNumber',
      request,
    );
    return {
      blockHeader: response.block_header,
      chainLength: response.chain_length,
    };
  }

  // ── Account queries ───────────────────────────────────────

  async getAccount(
    accountIdBytes: Buffer,
    includeDetails = true,
  ): Promise<{
    blockNum: number;
    witness: any;
    details: any;
  }> {
    const request: any = {
      account_id: { id: accountIdBytes },
    };
    if (includeDetails) {
      request.details = {};
    }
    const response = await this.call<any, any>('GetAccount', request);
    return {
      blockNum: response.block_num?.block_num ?? 0,
      witness: response.witness,
      details: response.details,
    };
  }

  async getAccountState(accountIdHex: string): Promise<AccountState> {
    const accountIdBytes = Buffer.from(accountIdHex.replace(/^0x/, ''), 'hex');
    let response;
    try {
      response = await this.getAccount(accountIdBytes);
    } catch {
      // Account may not exist on-chain yet (freshly generated IDs)
      return {
        nonce: 0n,
        vaultRoot: '',
        storageRoot: '',
        codeRoot: '',
      };
    }
    const header: AccountHeader | undefined = response.details?.header;

    if (!header) {
      return {
        nonce: 0n,
        vaultRoot: '',
        storageRoot: '',
        codeRoot: '',
      };
    }

    return {
      nonce: BigInt(header.nonce ?? 0),
      vaultRoot: digestToHex(header.vault_root),
      storageRoot: digestToHex(header.storage_commitment),
      codeRoot: digestToHex(header.code_commitment),
    };
  }

  // ── Note queries ──────────────────────────────────────────

  async getNotesById(noteIdDigests: Digest[]): Promise<any[]> {
    const request = {
      ids: noteIdDigests.map((d) => ({ id: d })),
    };
    const response = await this.call<any, any>('GetNotesById', request);
    return response.notes ?? [];
  }

  async getNotes(accountIdHex: string): Promise<any[]> {
    // SyncNotes requires note_tags, not account IDs directly.
    // For testing, we use SyncNotes with a broad tag range.
    // This is a simplified implementation.
    try {
      const blockNum = await this.getBlockNumber();
      const request = {
        block_range: { block_from: 0, block_to: blockNum },
        note_tags: [], // empty = all public notes
      };
      const response = await this.call<any, any>('SyncNotes', request);
      return response.blocks?.flatMap((b: any) => b.notes ?? []) ?? [];
    } catch {
      return [];
    }
  }

  async getNote(noteIdHex: string): Promise<any | null> {
    try {
      const digest = hexToDigest(noteIdHex);
      const notes = await this.getNotesById([digest]);
      return notes.length > 0 ? notes[0] : null;
    } catch {
      return null;
    }
  }

  // ── Transaction submission ────────────────────────────────

  async submitTransaction(
    transactionBytes: Buffer,
    transactionInputsBytes?: Buffer,
  ): Promise<{ blockNumber: number }> {
    // Write methods require an Accept header with genesis parameter
    const genesis = await this.ensureGenesisDigest();
    const metadata: Record<string, string> = {};
    if (genesis) {
      metadata['accept'] = `application/vnd.miden; genesis=0x${genesis}`;
    }

    const request: any = {
      transaction: transactionBytes,
    };
    if (transactionInputsBytes) {
      request.transaction_inputs = transactionInputsBytes;
    }
    const response = await this.call<any, any>(
      'SubmitProvenTransaction',
      request,
      metadata,
    );
    return {
      blockNumber: response.block_num ?? 0,
    };
  }

  // ── Nullifier checks ─────────────────────────────────────

  async checkNullifiers(
    nullifierDigests: Digest[],
  ): Promise<any[]> {
    const request = {
      nullifiers: nullifierDigests,
    };
    const response = await this.call<any, any>(
      'CheckNullifiers',
      request,
    );
    return response.proofs ?? [];
  }

  // ── State sync ────────────────────────────────────────────

  async syncNotes(
    blockFrom: number,
    blockTo: number,
    noteTags: number[],
  ): Promise<{
    paginationInfo: { chainTip: number; blockNum: number };
    blocks: any[];
  }> {
    const request = {
      block_range: { block_from: blockFrom, block_to: blockTo },
      note_tags: noteTags,
    };
    const response = await this.call<any, any>('SyncNotes', request);
    return {
      paginationInfo: {
        chainTip: response.pagination_info?.chain_tip ?? 0,
        blockNum: response.pagination_info?.block_num ?? 0,
      },
      blocks: response.blocks ?? [],
    };
  }

  async syncNullifiers(
    blockFrom: number,
    blockTo: number,
    prefixLen: number,
    nullifierPrefixes: number[],
  ): Promise<{
    paginationInfo: { chainTip: number; blockNum: number };
    nullifiers: any[];
  }> {
    const request = {
      block_range: { block_from: blockFrom, block_to: blockTo },
      prefix_len: prefixLen,
      nullifiers: nullifierPrefixes,
    };
    const response = await this.call<any, any>(
      'SyncNullifiers',
      request,
    );
    return {
      paginationInfo: {
        chainTip: response.pagination_info?.chain_tip ?? 0,
        blockNum: response.pagination_info?.block_num ?? 0,
      },
      nullifiers: response.nullifiers ?? [],
    };
  }

  async syncTransactions(
    blockFrom: number,
    blockTo: number,
    accountIds: Buffer[],
  ): Promise<{
    paginationInfo: { chainTip: number; blockNum: number };
    transactions: any[];
  }> {
    const request = {
      block_range: { block_from: blockFrom, block_to: blockTo },
      account_ids: accountIds.map((id) => ({ id })),
    };
    const response = await this.call<any, any>(
      'SyncTransactions',
      request,
    );
    return {
      paginationInfo: {
        chainTip: response.pagination_info?.chain_tip ?? 0,
        blockNum: response.pagination_info?.block_num ?? 0,
      },
      transactions: response.transactions ?? [],
    };
  }

  // ── Cleanup ───────────────────────────────────────────────

  close(): void {
    this.client.close();
  }
}

// ── Utility: Digest ↔ hex conversion ────────────────────────

function longToString(val: string | number | Long | undefined): string {
  if (val === undefined) return '0';
  if (typeof val === 'string') return val;
  if (typeof val === 'number') return String(val);
  // protobuf Long object
  const unsigned = val.unsigned ?? true;
  const low = val.low >>> 0;
  const high = val.high >>> 0;
  if (high === 0) return String(low);
  // Combine as BigInt for accuracy
  const big = (BigInt(high) << 32n) | BigInt(low);
  return big.toString();
}

export function digestToHex(d: Digest | undefined): string {
  if (!d) return '';
  const parts = [d.d0, d.d1, d.d2, d.d3].map((v) => {
    const n = BigInt(longToString(v));
    return n.toString(16).padStart(16, '0');
  });
  return '0x' + parts.join('');
}

export function hexToDigest(hex: string): Digest {
  const clean = hex.replace(/^0x/, '').padStart(64, '0');
  return {
    d0: '0x' + clean.slice(0, 16),
    d1: '0x' + clean.slice(16, 32),
    d2: '0x' + clean.slice(32, 48),
    d3: '0x' + clean.slice(48, 64),
  };
}
