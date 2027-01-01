/**
 * The calls that Borrow sends through the relay, built by the real builders of the wallet, must be the calls of
 * `borrow-calls.json`. The Worker's `test/borrow-call-rules.test.ts` runs that file through the call rules, so a
 * builder that changes fails here, before a user gets `target_not_allowed`.
 *
 * When this test fails, a deployed relay can refuse the new calls. Do these steps in this order:
 * 1. Write the file again: `BORROW_CALLS_WRITE=1 npx jest services/evm-relay/wallet-calls`.
 * 2. Copy the file to the branch that the relay is deployed from, if that is another branch, and run
 *    `npx jest services/evm-relay/test/borrow-call-rules.test.ts` there. Change `src/default-call-rules.json` if it fails.
 * 3. Deploy the relay. Then release the wallet.
 *
 * The file is not in `test/`, because the type check of the Worker does not know the import paths of the wallet.
 *
 * @jest-environment node
 */
import { describe, expect, it } from '@jest/globals';
import { compactDepositCalls } from 'app/templates/EvmConnectModal/relay-fee-estimate';
import {
  type BatchMarket,
  type BurnTerms,
  buildAddCalls,
  buildMoreCalls,
  buildOpenCalls,
  buildRepayCalls,
  buildReturnUsdcCalls,
  buildSellCalls,
  buildTakeCalls,
  buildUnwrapCalls
} from 'lib/borrow/batches';
import { type EthLock, lockCallOf } from 'lib/borrow/eth-return';
import { type CompactLockConfig, compactLockId } from 'lib/epoch/bridge-in-lock-scan';
import type { BatchCall } from 'lib/evm-relay/batch';
import type { UsdcxExecutorSource } from 'lib/usdcx/constant';
import { buildExecutorBurnIntent } from 'lib/usdcx/executor';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Address, zeroAddress } from 'viem';
import { arc, base, mainnet } from 'viem/chains';

const FILE = join(__dirname, 'borrow-calls.json');

/** The loan address of the file. Its letters have two cases, as a checksummed address has. */
const LOAN_ADDRESS: Address = '0x52908400098527886E0F7030069857D2E4169EE7';

/** The contracts of the mainnet wallet-config document, the Epoch allocator and Circle. */
const TOKEN_MESSENGER_WITH_FEES: Address = '0x71f54F818671cD0D7ea140Da213e5C8b5C92a408';
const TARGET: UsdcxExecutorSource['target'] = {
  midenDomain: 10007,
  chain: arc,
  domain: 26,
  executor: '0xFa7be2f04F3Ad4ca969260729c6d45B5625984A7',
  handler: '0x16529813203f77e036576666336554a1210dce4d',
  xReserve: '0x8888888199b2Df864bf678259607d6D5EBb4e3Ce',
  usdc: '0x3600000000000000000000000000000000000000',
  attestationApi: 'https://xreserve-api.circle.com',
  irisApi: 'https://iris-api.circle.com'
};
const ALLOCATOR: Address = '0xC7a2E29b7ef4543a3e7c50057d83beDfCdE2fb0C';
const COMPACT: Address = '0x00000000000000171ede64904551eeDF3C6C9788';

interface Market {
  chain: UsdcxExecutorSource['chain'];
  domain: number;
  market: BatchMarket;
}

const MARKETS: readonly Market[] = [
  {
    chain: mainnet,
    domain: 0,
    market: {
      pool: '0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2',
      collateral: { symbol: 'ETH', contractAddress: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2' },
      loan: { symbol: 'USDC', contractAddress: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48' },
      swapRouter: '0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45'
    }
  },
  {
    chain: base,
    domain: 6,
    market: {
      pool: '0xA238Dd80C259a72e81d7e4664a9801593F98d1c5',
      collateral: { symbol: 'ETH', contractAddress: '0x4200000000000000000000000000000000000006' },
      loan: { symbol: 'USDC', contractAddress: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' },
      swapRouter: '0x2626664c2603336E57B271c5C0b26F421741e481'
    }
  }
];

const ETH = 10n ** 18n;
const USDC = 10n ** 6n;

/** Every shape of every builder. A new builder, or a new option of a builder, needs a line here. */
function batchesOf({ chain, domain, market }: Market): Record<string, BatchCall[]> {
  const source: UsdcxExecutorSource = {
    route: 'cctp-executor',
    chain,
    domain,
    usdc: market.loan.contractAddress,
    tokenMessengerWithFees: TOKEN_MESSENGER_WITH_FEES,
    irisApi: TARGET.irisApi,
    target: TARGET
  };
  const burn: BurnTerms = {
    source,
    plan: {
      intent: buildExecutorBurnIntent('50', source, `0x${'00'.repeat(16)}${'ab'.repeat(16)}`, LOAN_ADDRESS),
      // Circle signs the quote. The relay does not read it.
      quote: { signedQuote: `0x${'51'.repeat(200)}`, feeTotalAmount: 25_000n }
    }
  };
  const lock: CompactLockConfig = {
    chainId: chain.id,
    compact: COMPACT,
    allocator: ALLOCATOR,
    resetPeriod: 4,
    scope: 0
  };
  const ethLock: EthLock = {
    config: lock,
    id: compactLockId(ALLOCATOR, lock.resetPeriod, lock.scope, zeroAddress),
    balance: ETH,
    withdrawal: { status: 'Disabled', withdrawableAt: 0 }
  };
  const owner = { market, address: LOAN_ADDRESS, feeUnits: 20_000n };
  const sale = { ...owner, sellWei: ETH, minimumUsdcUnits: 1_500n * USDC, collateralWei: 2n * ETH };
  const repayment = { ...owner, availableUnits: 100n * USDC, collateralWei: ETH };
  const deposit = compactDepositCalls(lock, zeroAddress, ETH);
  return {
    open: buildOpenCalls({ ...owner, supplyWei: ETH, borrowUnits: 60n * USDC, burn }).calls,
    more: buildMoreCalls({ ...owner, borrowUnits: 60n * USDC, burn }).calls,
    add: buildAddCalls({ ...owner, availableWei: ETH }).calls,
    take: buildTakeCalls({ ...owner, take: { wei: ETH, all: false } }).calls,
    takeAll: buildTakeCalls({ ...owner, take: { wei: ETH, all: true } }).calls,
    takeAllWithIdleWeth: buildTakeCalls({ ...owner, take: { wei: ETH, all: true }, idleWethWei: 5n }).calls,
    sell: buildSellCalls({ ...sale, closes: false }).calls,
    sellAndClose: buildSellCalls({ ...sale, closes: true }).calls,
    repay: buildRepayCalls({ ...repayment, closes: false }).calls,
    repayAndClose: buildRepayCalls({ ...repayment, closes: true }).calls,
    repayAndCloseWithIdleWeth: buildRepayCalls({ ...repayment, closes: true, idleWethWei: 5n }).calls,
    returnEth: deposit,
    returnEthWithWeth: [...buildUnwrapCalls({ ...owner, wethWei: ETH }), ...deposit],
    returnUsdc: buildReturnUsdcCalls({ ...owner, availableUnits: 60n * USDC, burn }).calls,
    lockEnable: [lockCallOf('enable', ethLock, LOAN_ADDRESS)],
    lockDisable: [lockCallOf('disable', ethLock, LOAN_ADDRESS)],
    lockWithdraw: [lockCallOf('withdraw', ethLock, LOAN_ADDRESS)]
  };
}

const wire = (calls: readonly BatchCall[]) =>
  calls.map(({ to, value, data }) => ({ to, value: value.toString(), data }));

const chains = Object.fromEntries(
  MARKETS.map(entry => [
    entry.chain.id,
    Object.fromEntries(Object.entries(batchesOf(entry)).map(([name, calls]) => [name, wire(calls)]))
  ])
);

describe('the calls of Borrow for the relay', () => {
  if (process.env.BORROW_CALLS_WRITE === '1') {
    writeFileSync(FILE, `${JSON.stringify({ sender: LOAN_ADDRESS, chains }, null, 2)}\n`);
  }

  it('are the calls that the call rules of the relay are tested with', () => {
    expect(JSON.parse(readFileSync(FILE, 'utf8'))).toEqual({ sender: LOAN_ADDRESS, chains });
  });
});
