// ============================================================
// Scenario Registry - Central collection and ordering of tests
// ============================================================

import { TestScenario, TestCategory } from '../core/types.js';
import { FaucetRequestScenario } from './miden/faucet-request.js';
import { SendReceiveScenario } from './miden/send-receive.js';
import { NoteConsumptionScenario } from './miden/note-consumption.js';
import { FailedTransactionScenario } from './miden/failed-transaction.js';
import { ConcurrentTransactionsScenario } from './miden/concurrent-transactions.js';
import { ProvingModesScenario } from './miden/proving-modes.js';
import { StuckNoteDetectionScenario } from './miden/stuck-note-detection.js';
import { NTLDeliveryScenario } from './miden/ntl-delivery.js';
import { CrossWalletMultihopScenario } from './miden/cross-wallet-multihop.js';
import { WalletResyncScenario } from './miden/wallet-resync.js';
import { MissingNoteDetectionScenario } from './miden/missing-note-detection.js';

/** Maps user-facing suite names to the categories they include. */
const SUITE_MAP: Record<string, TestCategory[]> = {
  // Composite suites
  smoke: ['faucet', 'send-receive'],
  core: ['faucet', 'send-receive', 'note-consumption', 'failed-tx'],
  stress: ['concurrent', 'proving'],
  resilience: ['stuck-notes', 'ntl', 'resync', 'cross-wallet'],
  full: [
    'faucet',
    'send-receive',
    'note-consumption',
    'failed-tx',
    'concurrent',
    'proving',
    'stuck-notes',
    'ntl',
    'cross-wallet',
    'resync',
    'network-switch',
    'reconnect',
    'edge-case',
  ],
  // Individual category suites
  'faucet': ['faucet'],
  'send': ['send-receive'],
  'send-receive': ['send-receive'],
  'notes': ['note-consumption'],
  'note-consumption': ['note-consumption'],
  'failed-tx': ['failed-tx'],
  'concurrent': ['concurrent'],
  'proving': ['proving'],
  'stuck-notes': ['stuck-notes'],
  'ntl': ['ntl'],
  'cross-wallet': ['cross-wallet'],
  'resync': ['resync'],
};

export class ScenarioRegistry {
  private scenarios: Map<string, TestScenario> = new Map();

  /** Register a scenario. Duplicate IDs overwrite silently. */
  register(scenario: TestScenario): void {
    this.scenarios.set(scenario.id, scenario);
  }

  /** Retrieve a single scenario by ID. */
  get(id: string): TestScenario | undefined {
    return this.scenarios.get(id);
  }

  /** Return every registered scenario. */
  getAll(): TestScenario[] {
    return Array.from(this.scenarios.values());
  }

  /** Filter scenarios by category. */
  getByCategory(category: TestCategory): TestScenario[] {
    return this.getAll().filter((s) => s.category === category);
  }

  /** Return scenarios belonging to a named suite (e.g. "smoke", "core"). */
  getBySuite(suite: string): TestScenario[] {
    const categories = SUITE_MAP[suite];
    if (!categories) return [];
    const categorySet = new Set<TestCategory>(categories);
    return this.getAll().filter((s) => categorySet.has(s.category));
  }

  /**
   * Topological sort so that each scenario runs after its dependencies.
   * Throws if a cycle is detected.
   */
  getExecutionOrder(): TestScenario[] {
    const all = this.getAll();
    const idMap = new Map(all.map((s) => [s.id, s]));
    const visited = new Set<string>();
    const visiting = new Set<string>();
    const ordered: TestScenario[] = [];

    const visit = (id: string) => {
      if (visited.has(id)) return;
      if (visiting.has(id)) {
        throw new Error(`Circular dependency detected involving scenario "${id}"`);
      }
      visiting.add(id);

      const scenario = idMap.get(id);
      if (scenario) {
        for (const dep of scenario.dependencies) {
          visit(dep);
        }
        ordered.push(scenario);
      }

      visiting.delete(id);
      visited.add(id);
    };

    for (const scenario of all) {
      visit(scenario.id);
    }

    return ordered;
  }
}

/** Create a registry pre-loaded with all built-in Miden scenarios. */
export function createDefaultRegistry(): ScenarioRegistry {
  const registry = new ScenarioRegistry();

  // Core scenarios
  registry.register(new FaucetRequestScenario());
  registry.register(new SendReceiveScenario());
  registry.register(new NoteConsumptionScenario());
  registry.register(new FailedTransactionScenario());
  registry.register(new ConcurrentTransactionsScenario());
  registry.register(new ProvingModesScenario());

  // Resilience scenarios
  registry.register(new StuckNoteDetectionScenario());
  registry.register(new NTLDeliveryScenario());
  registry.register(new CrossWalletMultihopScenario());
  registry.register(new WalletResyncScenario());
  registry.register(new MissingNoteDetectionScenario());

  return registry;
}
