// ============================================================
// Wallet Agentic - Balance Validation
// Verifies expected balance changes on Miden accounts
// ============================================================

import { MidenClient, ValidationResult } from '../core/types.js';

export class BalanceValidator {
  constructor(private client: MidenClient) {}

  /**
   * Take a balance snapshot, execute an operation, then verify the balance
   * changed by exactly `expectedDelta`.
   *
   * `expectedDelta` is signed: positive for credits, negative for debits.
   */
  async validateBalanceChange(
    accountId: string,
    faucetId: string,
    expectedDelta: bigint,
    operation: () => Promise<void>,
  ): Promise<ValidationResult> {
    const before = await this.getBalanceSnapshot(accountId, faucetId);

    await operation();

    // Sync state so the latest balance is visible.
    await this.client.syncState(accountId);

    const after = await this.getBalanceSnapshot(accountId, faucetId);
    const actualDelta = after - before;

    const passed = actualDelta === expectedDelta;

    return {
      check: 'balance_change',
      passed,
      expected: expectedDelta.toString(),
      actual: actualDelta.toString(),
      severity: passed ? 'info' : 'critical',
    };
  }

  /**
   * Return the current balance for an account/faucet pair.
   */
  async getBalanceSnapshot(
    accountId: string,
    faucetId: string,
  ): Promise<bigint> {
    return this.client.getAccountBalance(accountId, faucetId);
  }
}
