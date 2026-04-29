# Wallet-Agentic

> Autonomous QA agent for the Miden wallet — runs end-to-end transaction tests on a schedule and reports results to Slack.

## What it does

Wallet-Agentic exercises the full lifecycle of Miden blockchain transactions (faucet requests, sends, note consumption, proving, resilience) and posts structured reports to a Slack channel twice a day. It catches regressions before users hit them and surfaces flaky behavior across 11 scenarios.

## Prerequisites

- **Node.js** 22+ (use `nvm use 22` if you have nvm)
- A running **Miden node RPC endpoint** (testnet or local)
- A **Miden faucet URL**
- A **Slack channel** for reports

## Setup

```bash
git clone https://github.com/Ivanlomoljo26/Wallet-Agentic.git
cd Wallet-Agentic
npm install
cp .env.example .env
# Then fill in MIDEN_NODE_RPC_URL, MIDEN_FAUCET_URL, SLACK_CHANNEL_ID in .env
```

## Running tests

```bash
npm run test:full          # Run all 11 scenarios
npm run test:faucet        # Faucet request tests only
npm run test:send          # Send/receive transaction tests
npm run test:notes         # Note consumption tests
npm run test:proving       # Local vs delegated proving tests
npm run test:concurrent    # Concurrent transaction tests
npm run test:stuck-notes   # Stuck-note detection
npm run test:ntl           # NTL delivery & missing-note detection
npm run test:cross-wallet  # Cross-wallet multi-hop tests
npm run test:resync        # Wallet resync/reconnect tests
npm run test:resilience    # All resilience tests combined
npm run report             # Re-generate report from last run
npm run scheduler          # Start the daemon (8 AM / 8 PM UTC)
```

## Architecture overview

| Folder | Purpose |
|---|---|
| `src/core/` | Agent decision engine, test runner, types, config |
| `src/chains/miden/` | Miden RPC client, wallet ops, faucet, explorer |
| `src/scenarios/` | Test scenarios (each extends `BaseScenario`) |
| `src/monitoring/` | Tx tracking, timing, note consumption, NTL monitoring |
| `src/validation/` | Balance, tx validation, anomaly detection |
| `src/learning/` | Failure patterns, edge-case generation |
| `src/reporting/` | Slack report formatting |
| `src/scheduler/` | Matrix scheduler — posts 3 reports to `#agentic-test` |
| `src/store/` | SQLite persistence |

Scheduled runs trigger at **8:00 AM** and **8:00 PM UTC** daily, executing a 40-tx Transaction Matrix Test and posting:
1. Main report (results, speeds, NTL summary)
2. Per-transaction speed breakdown (thread reply)
3. Root cause analysis (thread reply)

## Adding a new test scenario

1. Create a file in `src/scenarios/miden/`
2. Extend `BaseScenario` from `src/scenarios/base.ts`
3. Implement `run(ctx)`
4. Register it in `src/scenarios/registry.ts`

## Miden concepts

- **Notes** — UTXO-like, replace account balances
- **Note lifecycle** — pending → committed → processing → consumed (or invalid)
- **Consuming stage** — critical window between Processing and Consumed
- **NTL** — off-chain delivery of private note metadata to recipients
- **Proving** — every tx needs a ZK proof (local or delegated)
- **Note tags** — used for filtering and routing

## More context

See [CLAUDE.md](./CLAUDE.md) for internal project context and detailed engineering notes used by Claude Code.
