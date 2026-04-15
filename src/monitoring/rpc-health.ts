// ============================================================
// RPC Node Health Probe
// Pre-flight reachability check for the Miden node RPC endpoint.
// Mirrors the prover and NTL probe patterns — fast HEAD request
// with a 5s abort timer, network-level failures classified as
// unreachable, HTTP-level responses classified as reachable
// (even if the node refuses HEAD, TCP handshake completion is
// enough to consider the service up).
//
// This is the probe that today's testnet outage would have been
// caught by: turning a mid-sync tonic stack trace into a single
// "NODE RPC UNREACHABLE" banner in the crash alert.
// ============================================================

const PROBE_TIMEOUT_MS = 5_000;

export interface RpcProbeResult {
  checked: boolean;
  reachable: boolean;
  probeLatencyMs?: number;
  httpStatus?: number;
  error?: string;
  endpoint: string;
}

export async function probeRpcNode(endpoint: string): Promise<RpcProbeResult> {
  const result: RpcProbeResult = {
    checked: true,
    reachable: false,
    endpoint,
  };

  const startMs = performance.now();
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
    try {
      const res = await fetch(endpoint, {
        method: 'HEAD',
        signal: controller.signal,
      });
      result.reachable = true;
      result.httpStatus = res.status;
    } finally {
      clearTimeout(timer);
    }
  } catch (err: any) {
    const msg = err?.message ?? String(err);
    const isNetworkFailure =
      /ENOTFOUND|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|abort|timeout/i.test(msg);
    result.reachable = !isNetworkFailure;
    if (isNetworkFailure) {
      result.error = msg.slice(0, 200);
    }
  } finally {
    result.probeLatencyMs = Math.round(performance.now() - startMs);
  }

  return result;
}
