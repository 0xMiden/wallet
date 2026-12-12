export function assertE2eTransactionsAllowed(): void {
  if (process.env.MIDEN_E2E_TEST === 'true' && process.env.MIDEN_E2E_NO_TRANSACTIONS === 'true') {
    throw new Error('Transactions are disabled in this E2E build');
  }
}
