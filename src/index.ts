#!/usr/bin/env node
import { resolve } from 'path';
import { loadConfig } from './core/config.js';
import { bootstrapEnvironment } from './core/bootstrap.js';
import { AgentCore } from './core/agent.js';
import { createDefaultRegistry } from './scenarios/registry.js';
import { MidenWalletClient } from './chains/miden/wallet.js';
import { MidenRpcClient } from './chains/miden/provider.js';
import { createDataStore } from './store/db.js';
import { QAScheduler } from './scheduler/scheduler.js';
import { createWebhookSender } from './reporting/slack-webhook.js';

async function main() {
  const args = process.argv.slice(2);
  const suiteFlag = args.indexOf('--suite');
  const suite = suiteFlag !== -1 ? args[suiteFlag + 1] : undefined;
  const reportOnly = args.includes('--report-only');
  const jsonOutput = args.includes('--json');
  const schedulerMode = args.includes('--scheduler');

  // Load configuration
  let config = loadConfig();

  // Initialize database
  const store = createDataStore(config.dbPath);

  // Initialize Miden client
  const rpcClient = new MidenRpcClient(config.miden.nodeRpcUrl);
  const midenClient = new MidenWalletClient(rpcClient, config.miden.faucetUrl);

  // Bootstrap: create wallets if needed, fund wallet A
  if (!reportOnly) {
    console.log('🚀 Wallet Agentic — Bootstrapping...\n');

    // Check node connectivity first
    const healthy = await rpcClient.isHealthy();
    if (!healthy) {
      console.error(`❌ Cannot reach Miden node at ${config.miden.nodeRpcUrl}`);
      console.error('   Please check MIDEN_NODE_RPC_URL in your .env file.');
      process.exit(2);
    }
    console.log(`✅ Connected to Miden node at ${config.miden.nodeRpcUrl}\n`);

    config = await bootstrapEnvironment(config, midenClient);

    // Register isolated CLI instances — each wallet has its own
    // miden-client store, keystore, and config (like separate machines).
    const baseDir = resolve('data');
    midenClient.registerWallet({
      label: 'walletA',
      accountId: config.wallets.walletA,
      workingDir: resolve(baseDir, 'wallet-a'),
    });
    midenClient.registerWallet({
      label: 'walletB',
      accountId: config.wallets.walletB,
      workingDir: resolve(baseDir, 'wallet-b'),
    });
    midenClient.registerWallet({
      label: 'walletC',
      accountId: config.wallets.walletC,
      workingDir: resolve(baseDir, 'wallet-c'),
    });
    console.log('🔐 Registered 3 isolated wallet instances\n');
  }

  // Initialize scenario registry
  const registry = createDefaultRegistry();

  // Initialize agent
  const agent = new AgentCore(config, registry, midenClient, store);

  if (reportOnly) {
    // Just print the last run's report
    const report = agent.getLastRunReport();
    if (report) {
      console.log(report);
    } else {
      console.log('No previous test runs found.');
    }
    return;
  }

  // Scheduler mode: run matrix test on morning/evening schedule
  if (schedulerMode) {
    const slackSend = config.slack.webhookUrl
      ? createWebhookSender(config.slack.webhookUrl)
      : undefined;
    const scheduler = new QAScheduler(config, slackSend);

    // Handle graceful shutdown
    const shutdown = async () => {
      console.log('\nReceived shutdown signal...');
      await scheduler.stop();
      rpcClient.close();
      process.exit(0);
    };

    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);

    console.log('🚀 Wallet Agentic — Matrix Test Scheduler\n');
    console.log('   Test: Transaction Matrix (40 txs)');
    console.log('   Morning run: ' +
      `${String(config.scheduler.morningHour).padStart(2, '0')}:${String(config.scheduler.morningMinute).padStart(2, '0')} UTC`);
    console.log('   Evening run: ' +
      `${String(config.scheduler.eveningHour).padStart(2, '0')}:${String(config.scheduler.eveningMinute).padStart(2, '0')} UTC`);
    console.log('   Channel: #' + config.slack.channelName);
    console.log('   Network: ' + config.miden.network);
    console.log('   Press Ctrl+C to stop\n');

    scheduler.start();

    // Keep the process alive
    await new Promise<void>(() => {});
    return;
  }

  // One-shot mode: run the test suite and exit
  const summary = await agent.runTestSuite(suite);

  if (jsonOutput) {
    // Output JSON for programmatic consumption
    const output = {
      ...summary,
      results: summary.results.map((r) => ({
        ...r,
        timestamp: r.timestamp.toISOString(),
      })),
      timestamp: summary.timestamp.toISOString(),
      slackReport: agent.generateSlackReport(summary),
    };
    console.log(JSON.stringify(output, null, 2));
  } else {
    // Output Slack-formatted report
    console.log('\n📨 Slack Report:\n');
    console.log(agent.generateSlackReport(summary));
  }

  // Output the report for Slack sending (written to stdout when --json is used)
  // The scheduled task / Claude agent will parse this and send via Slack MCP
  const exitCode =
    summary.failed > 0 || summary.errors > 0 ? 1 : 0;
  process.exit(exitCode);
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(2);
});
