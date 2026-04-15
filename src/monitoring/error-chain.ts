// ============================================================
// Error Chain Parser
// miden-client CLI emits structured error chains using Unicode
// box-drawing characters (├─▶ / ╰─▶). This parser extracts the
// chain entries, the deepest root cause, the failing operation,
// and any tonic transport error detail — turning opaque stack
// traces into actionable diagnostic data.
//
// Example input:
//   Error: cli::client_error
//     × client error: RPC error
//     ├─▶ RPC error
//     ├─▶ request to Miden node failed (sync_state): operation was cancelled
//     ├─▶ code: 'The operation was cancelled', message: "Timeout expired",
//     │   source: tonic::transport::Error(Transport, TimeoutExpired(()))
//     ├─▶ transport error
//     ╰─▶ Timeout expired
//
// Parsed output:
//   topMessage:     "client error: RPC error"
//   chain:          ["RPC error", "request to Miden node failed (sync_state)...",
//                    "code: ... tonic::transport::Error(...)",
//                    "transport error", "Timeout expired"]
//   root:           "Timeout expired"
//   operation:      "sync_state"
//   transportError: "Transport, TimeoutExpired(())"
// ============================================================

export interface ParsedErrorChain {
  /** First `×` header line, or first chain entry if no header. */
  topMessage: string;
  /** All chain entries in order, outermost to innermost. */
  chain: string[];
  /** Deepest cause — last chain entry. */
  root: string;
  /** Operation name from "request to Miden node failed (X)" pattern, if present. */
  operation?: string;
  /** Tonic transport error payload, if the chain contains one. */
  transportError?: string;
  /** Raw input, preserved for fallback reporting. */
  raw: string;
}

/**
 * Parse a miden-client CLI error or arbitrary error string into a
 * structured chain. Never throws — returns a best-effort result
 * where `root` falls back to the raw error if no chain is found.
 */
export function parseErrorChain(error: string): ParsedErrorChain {
  const raw = error ?? '';
  const lines = raw.split(/\r?\n/);
  const chain: string[] = [];
  let currentEntry: string | null = null;
  let topMessage: string | undefined;

  for (const line of lines) {
    // Opening header: `× client error: RPC error`
    const headerMatch = line.match(/^\s*×\s*(.+)$/);
    if (headerMatch && !topMessage) {
      topMessage = headerMatch[1].trim();
      continue;
    }

    // New chain entry: `├─▶ ...` or `╰─▶ ...`
    const entryMatch = line.match(/^[\s│]*[├╰]─▶\s*(.+)$/);
    if (entryMatch) {
      if (currentEntry !== null) chain.push(currentEntry);
      currentEntry = entryMatch[1].trim();
      continue;
    }

    // Continuation of the current entry: `│   more detail`
    const contMatch = line.match(/^\s*│\s*(.+)$/);
    if (contMatch && currentEntry !== null) {
      currentEntry += ' ' + contMatch[1].trim();
      continue;
    }
  }
  if (currentEntry !== null) chain.push(currentEntry);

  // Extract the failing gRPC operation from the standard miden-client
  // phrasing: "request to Miden node failed (sync_state)".
  let operation: string | undefined;
  for (const entry of chain) {
    const opMatch = entry.match(/request to Miden node failed\s*\(([^)]+)\)/i);
    if (opMatch) {
      operation = opMatch[1].trim();
      break;
    }
  }

  // Extract the tonic transport error payload if one is present.
  let transportError: string | undefined;
  for (const entry of chain) {
    const tonicMatch = entry.match(/tonic::transport::Error\(([^)]+)\)/);
    if (tonicMatch) {
      transportError = tonicMatch[1].trim();
      break;
    }
  }

  const resolvedTop = topMessage ?? chain[0] ?? raw.slice(0, 200);
  const resolvedRoot =
    chain.length > 0 ? chain[chain.length - 1] : resolvedTop;

  return {
    topMessage: resolvedTop,
    chain,
    root: resolvedRoot,
    operation,
    transportError,
    raw,
  };
}
