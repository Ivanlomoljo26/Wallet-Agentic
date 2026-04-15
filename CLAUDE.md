# Wallet Agentic - Miden Transaction Testing System

## Overview
Autonomous QA agent that tests end-to-end transaction flows on the Miden blockchain.
Runs scheduled morning/evening test suites and reports results to Slack.

## Running Tests
```bash
npm run test:full          # Run all test scenarios (11 scenarios)
npm run test:faucet        # Faucet request tests only
npm run test:send          # Send/receive transaction tests
npm run test:notes         # Note consumption tests
npm run test:proving       # Local vs delegated proving tests
npm run test:concurrent    # Concurrent transaction tests
npm run test:stuck-notes   # Stuck note (consuming stage) detection
npm run test:ntl           # NTL delivery & missing note detection
npm run test:cross-wallet  # Cross-wallet multi-hop transactions
npm run test:resync        # Wallet resync/reconnect tests
npm run test:resilience    # All resilience tests combined
npm run report             # Generate report from last run without re-running
npm run scheduler          # Start scheduled daemon (morning/evening runs)
```

## Architecture
- `src/core/` - Agent decision engine, test runner, types, config
- `src/chains/miden/` - Miden RPC client, wallet operations, faucet, explorer
- `src/scenarios/` - Test scenario definitions (each extends BaseScenario)
- `src/monitoring/` - Transaction tracking, timing, note consumption, stuck note detection, NTL monitoring
- `src/validation/` - Balance checks, transaction validation, anomaly detection
- `src/learning/` - Failure pattern storage, edge-case generation, test optimization
- `src/reporting/` - Slack report formatting and sending
- `src/scheduler/` - Matrix test scheduler (8 AM / 8 PM UTC), posts 3 reports to #agentic-test
- `src/store/` - SQLite persistence layer

## Adding New Test Scenarios
1. Create a new file in `src/scenarios/miden/`
2. Extend `BaseScenario` from `src/scenarios/base.ts`
3. Implement the `run(ctx)` method
4. Register in `src/scenarios/registry.ts`

## Miden-Specific Concepts
- **Notes**: Miden uses a UTXO-like model with notes instead of account balances
- **Note Lifecycle**: pending → committed → processing → consumed (or invalid)
- **Consuming Stage**: The critical period between Processing and Consumed states
- **NTL (Note Transfer Layer)**: Off-chain delivery of private note metadata to recipients
- **Note Consumption**: Receiving funds requires consuming incoming notes
- **Proving**: Transactions require ZK proofs (local or delegated to a prover service)
- **Account Types**: Regular accounts vs faucet accounts
- **Note Tags**: Used for filtering and identifying note types

## Environment Variables
Copy `.env.example` to `.env` and fill in:
- `MIDEN_NODE_RPC_URL` - Miden node RPC endpoint
- `MIDEN_FAUCET_URL` - Faucet service URL
- `SLACK_CHANNEL_ID` - Slack channel for reports

## Scheduled Runs
Morning: 8:00 AM UTC daily
Evening: 8:00 PM UTC daily
Both run the Transaction Matrix Test (40 txs) and send 3 reports to #agentic-test:
1. Main report (results, speeds, NTL summary)
2. Per-transaction speed breakdown (thread reply)
3. Root cause analysis (thread reply)
Start with `npm run scheduler` for daemon mode, or configure via systemd/pm2.
