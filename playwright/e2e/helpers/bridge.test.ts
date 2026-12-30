/**
 * @jest-environment node
 */
import type { Page } from '@playwright/test';
import fs from 'fs';
import { JSDOM } from 'jsdom';
import os from 'os';
import path from 'path';
import { formatUnits } from 'viem';
import { sepolia } from 'viem/chains';

import {
  bridgedSendRowOf,
  bridgeOutUsdcx,
  burnSubmitFailure,
  enText,
  expectArcPreselected,
  isArcSnapshotFailure,
  matchesSepoliaReviewPayout,
  parseBridgeReceiveState,
  readNativeDisplaySymbol,
  reviewPayoutProblem,
  reviewQueryParam,
  usdcxChipsProblem,
  usdcxPayoutRowsText,
  waitForReviewSubmitEnabled
} from './bridge';
import {
  ARBITRUM_SEPOLIA_PAYOUT,
  ARC_CHAIN_ID,
  ARC_PAYOUT,
  BASE_SEPOLIA_PAYOUT,
  ETHEREUM_SEPOLIA_PAYOUT,
  USDCX_DECIMALS
} from './usdcx-constants';
import type { ChromeWalletPageApi } from './wallet-page';

const EN = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../../public/_locales/en/en.json'), 'utf8'));

describe('enText', () => {
  it('returns the English copy verbatim when it has no placeholder', () => {
    expect(enText('usdcxCircleWithdrawalNotice')).toBe(EN.usdcxCircleWithdrawalNotice);
  });

  it('replaces every placeholder it is given', () => {
    expect(enText('guardianHistoryPartial', { count: '3' })).toBe(
      String(EN.guardianHistoryPartial).split('$count$').join('3')
    );
  });

  it('throws on a key the English bundle does not have', () => {
    expect(() => enText('noSuchKeyAnywhere')).toThrow('has no "noSuchKeyAnywhere"');
  });

  it('throws when a placeholder is left unreplaced', () => {
    expect(() => enText('guardianHistoryPartial')).toThrow('still holds $count$');
  });

  it('throws on a value the copy has no placeholder for, so stale copy cannot pass', () => {
    expect(() => enText('usdcxCircleWithdrawalNotice', { symbol: 'USDCX' })).toThrow('has no $symbol$');
  });
});

describe('bridgedSendRowOf', () => {
  const projected = {
    id: '5a249251-3b28-4100-b291-fc5396b61271',
    type: 'bridged-send',
    status: 2,
    stage: 'complete',
    stageTimestamps: { 'creating-proposal': 1791663049003, 'signing-proposal': 1791663049686 },
    displayMessage: 'USDCx burn submitted',
    transactionId: '0xdaca157101a0be401b08c153bcaa530b3644bd6bd68a613d18b203462e1e42b5',
    outputNoteIds: ['0x96711658ddfa001c82aefced0d235827cc727e297eec3fbecd15ca10265f434b'],
    requestBytes: [1, 2],
    feeAmount: '133',
    feeFaucetId: 'mtst1apxtmjhlua0s5vt5sg3ymtnyxclasaf0_qr7qqq9wr6w',
    completedAt: 1791663053,
    resultBytes: 'AAEC',
    submitEvidence: [{ attemptId: '5826a0ee', source: 'pin' }],
    extraInputs: {
      provider: 'usdcx',
      destinationAddress: '0x405b05F75F8D299FCd413a3d77F89EDDCBa78026',
      destinationNetwork: 5042002,
      sourceFaucetId: 'mtst1apxtmjhlua0s5vt5sg3ymtnyxclasaf0_qr7qqq9wr6w',
      claimStatus: 'not-applicable',
      usdcxBurn: {
        noteId: '0x96711658ddfa001c82aefced0d235827cc727e297eec3fbecd15ca10265f434b',
        destinationDomain: 26,
        phase: 'confirmed',
        attemptCount: 0,
        destinationBalanceBefore: { balance: '0', blockNumber: '66531904' },
        destinationBalanceConfirmed: { balance: '9983600', blockNumber: '66531958' }
      }
    }
  };

  it('types a USDCx burn row field by field, including both destination balances', () => {
    expect(bridgedSendRowOf(projected)).toEqual({
      id: '5a249251-3b28-4100-b291-fc5396b61271',
      status: 2,
      stage: 'complete',
      stageTimestamps: { 'creating-proposal': 1791663049003, 'signing-proposal': 1791663049686 },
      displayMessage: 'USDCx burn submitted',
      transactionId: '0xdaca157101a0be401b08c153bcaa530b3644bd6bd68a613d18b203462e1e42b5',
      outputNoteIds: ['0x96711658ddfa001c82aefced0d235827cc727e297eec3fbecd15ca10265f434b'],
      requestBytes: [1, 2],
      feeAmount: '133',
      feeFaucetId: 'mtst1apxtmjhlua0s5vt5sg3ymtnyxclasaf0_qr7qqq9wr6w',
      completedAt: 1791663053,
      resultBytes: 'AAEC',
      submitEvidence: [{ attemptId: '5826a0ee', source: 'pin' }],
      extraInputs: {
        provider: 'usdcx',
        destinationAddress: '0x405b05F75F8D299FCd413a3d77F89EDDCBa78026',
        destinationNetwork: 5042002,
        claimStatus: 'not-applicable',
        usdcxBurn: {
          noteId: '0x96711658ddfa001c82aefced0d235827cc727e297eec3fbecd15ca10265f434b',
          destinationDomain: 26,
          phase: 'confirmed',
          attemptCount: 0,
          destinationBalanceBefore: { balance: '0', blockNumber: '66531904' },
          destinationBalanceConfirmed: { balance: '9983600', blockNumber: '66531958' }
        }
      }
    });
  });

  it("parses a row's recorded payout", () => {
    const payout = {
      transactionHash: '0x9c7d4b0f6a1e2d3c4b5a69788796a5b4c3d2e1f00112233445566778899aabbc',
      blockNumber: '66531958',
      value: '9983600'
    };
    const paid = (recorded: Record<string, string>) =>
      bridgedSendRowOf({
        ...projected,
        extraInputs: { ...projected.extraInputs, usdcxBurn: { ...projected.extraInputs.usdcxBurn, payout: recorded } }
      }).extraInputs?.usdcxBurn?.payout;
    expect(paid(payout)).toEqual(payout);
    expect(paid({ transactionHash: payout.transactionHash })).toEqual({ transactionHash: payout.transactionHash });
    expect(paid({})).toEqual({});
  });

  it('reads the latest withdrawal mapping revision', () => {
    const tracked = bridgedSendRowOf({
      ...projected,
      extraInputs: {
        ...projected.extraInputs,
        usdcxBurn: { ...projected.extraInputs.usdcxBurn, withdrawal: { id: 'withdrawal-id', revision: 257 } }
      }
    });
    expect(tracked.extraInputs?.usdcxBurn?.withdrawalRevision).toBe(257);
  });

  it('drops a usdcxBurn that lacks its note id, domain or phase rather than half-typing it', () => {
    const row = bridgedSendRowOf({ ...projected, extraInputs: { provider: 'usdcx', usdcxBurn: { noteId: '0x96' } } });
    expect(row.extraInputs?.usdcxBurn).toBeUndefined();
    expect(row.extraInputs?.provider).toBe('usdcx');
  });

  it('reads a row with no status as -1, as the old reader did', () => {
    expect(bridgedSendRowOf({ id: 'r1' }).status).toBe(-1);
    expect(bridgedSendRowOf({ id: 'r1' }).extraInputs).toBeUndefined();
  });

  it('preserves restoredFromBackup and recovered flags for fresh-row filtering', () => {
    expect(bridgedSendRowOf({ id: 'r1', restoredFromBackup: true, recovered: true })).toMatchObject({
      id: 'r1',
      restoredFromBackup: true,
      recovered: true
    });
  });
});

describe('parseBridgeReceiveState', () => {
  it('keeps every field the hook returns, typed', () => {
    expect(
      parseBridgeReceiveState({
        found: true,
        phase: 'failed',
        displayMessage: 'Bridged from EVM',
        status: 3,
        amount: '2000000000',
        faucetId: 'mtst1apxtmjhlua0s5vt5sg3ymtnyxclasaf0_qr7qqq9wr6w',
        evmTxHash: '0x370bf19aefa34f6f07d7b731d5b5f323a364c6f4116a22768d4e44a16ffeca4d',
        error: 'Circle attested this deposit to a different Miden account.',
        midenNoteId: '0xbf20',
        sourceChainId: 5042002,
        usdcxRemoteRecipient: '0x000000000000000000000000000000008da911727d5b53916f2c221c00c09100',
        usdcxExecuteTxHash: '0x4247d8f8e4786467aad025ce514b2cdcd72bc7fe3757a8f6aa7273ef48256116',
        readyAt: 1791663100,
        cctpForwarded: true,
        cctpForwardFee: '22404'
      })
    ).toEqual({
      found: true,
      phase: 'failed',
      displayMessage: 'Bridged from EVM',
      status: 3,
      amount: '2000000000',
      faucetId: 'mtst1apxtmjhlua0s5vt5sg3ymtnyxclasaf0_qr7qqq9wr6w',
      evmTxHash: '0x370bf19aefa34f6f07d7b731d5b5f323a364c6f4116a22768d4e44a16ffeca4d',
      error: 'Circle attested this deposit to a different Miden account.',
      midenNoteId: '0xbf20',
      sourceChainId: 5042002,
      usdcxRemoteRecipient: '0x000000000000000000000000000000008da911727d5b53916f2c221c00c09100',
      usdcxExecuteTxHash: '0x4247d8f8e4786467aad025ce514b2cdcd72bc7fe3757a8f6aa7273ef48256116',
      readyAt: 1791663100,
      cctpForwarded: true,
      cctpForwardFee: '22404'
    });
  });

  it('reads a missing row as not found', () => {
    expect(parseBridgeReceiveState({ found: false })).toEqual({ found: false });
  });

  it('refuses a phase the wallet does not have', () => {
    expect(() => parseBridgeReceiveState({ found: true, phase: 'settled' })).toThrow('unknown phase "settled"');
  });

  it('refuses an answer that is not a state object', () => {
    expect(() => parseBridgeReceiveState(null)).toThrow('not a state object');
  });
});

describe('usdcxChipsProblem', () => {
  const chips = (pressed: string) =>
    [
      'send-network-arc-testnet',
      'send-network-sepolia',
      'send-network-base-sepolia',
      'send-network-arbitrum-sepolia'
    ].map(testId => ({ testId, pressed: testId === pressed ? 'true' : 'false' }));

  it('accepts the four unpressed destinations in any order, with other EVM destinations', () => {
    const reversed = chips('').reverse();
    expect(usdcxChipsProblem(reversed)).toBeUndefined();
    expect(usdcxChipsProblem([...reversed, { testId: 'send-network-optimism', pressed: 'false' }])).toBeUndefined();
  });

  it('checks that only the explicitly selected destination is pressed', () => {
    const selected = 'send-network-base-sepolia';
    const rows = chips(selected);
    expect(usdcxChipsProblem(rows, selected)).toBeUndefined();
    const withArc = rows.map(row => (row.testId === 'send-network-arc-testnet' ? { ...row, pressed: 'true' } : row));
    expect(usdcxChipsProblem(withArc, selected)).toBe(
      'aria-pressed send-network-arc-testnet=true; only send-network-base-sepolia may be pressed'
    );
  });

  it('names missing and duplicate destinations', () => {
    const rows = chips('');
    expect(usdcxChipsProblem(rows.slice(1))).toBe('missing network row send-network-arc-testnet');
    expect(usdcxChipsProblem([...rows, { testId: 'send-network-sepolia', pressed: 'false' }])).toBe(
      'duplicate network row send-network-sepolia'
    );
    expect(usdcxChipsProblem(rows, 'send-network-optimism')).toBe('missing network row send-network-optimism');
  });

  it.each(['miden', 'solana', 'bitcoin', 'near'])('rejects a non-EVM %s row without pressed state', network => {
    const testId = `send-network-${network}`;
    expect(usdcxChipsProblem([...chips(''), { testId, pressed: null }])).toBe(`unexpected network row ${testId}`);
  });

  it('names any row pressed before an explicit choice', () => {
    expect(usdcxChipsProblem(chips('send-network-arc-testnet'))).toBe(
      'aria-pressed send-network-arc-testnet=true; no row may be pressed'
    );
  });
});

describe('reviewQueryParam', () => {
  it("reads a parameter of the review's hash route", () => {
    const url =
      'chrome-extension://abc/fullpage.html#/send/review?amount=10&to=0x405b&tokenId=mtst1apx_qr7&network=arc-testnet&route=usdcx';
    expect(reviewQueryParam(url, 'network')).toBe('arc-testnet');
    expect(reviewQueryParam(url, 'tokenId')).toBe('mtst1apx_qr7');
    expect(reviewQueryParam('chrome-extension://abc/fullpage.html#/send/review', 'network')).toBeNull();
  });
});

describe('isArcSnapshotFailure', () => {
  it('blames the Arc snapshot only for an RPC-shaped error with no burn row queued', () => {
    expect(isArcSnapshotFailure('HTTP request failed. Status: 429', 0)).toBe(true);
    expect(isArcSnapshotFailure('The request took too long to respond. timed out', 0)).toBe(true);
    expect(isArcSnapshotFailure('HTTP request failed. Status: 429', 1)).toBe(false);
    expect(isArcSnapshotFailure('The amount is below the minimum burn.', 0)).toBe(false);
  });
});

describe('burnSubmitFailure', () => {
  // What viem's error.message, which the review shows, reads on Arbitrum's WalletConnect backend a few blocks behind.
  const WALLET_RPC_ERROR =
    'Missing or invalid parameters.\n\nURL: https://rpc.walletconnect.org/v1?chainId=eip155:421614&projectId=operator-project\n' +
    'Details: unsupported block number 318137572';

  it("keeps Arc's snapshot message as it was", () => {
    expect(burnSubmitFailure(ARC_PAYOUT, 'HTTP request failed. Status: 429', 0)).toBe(
      "Arc RPC unavailable for the wallet's balance snapshot (burn.ts:103), infra: review-error " +
        '"HTTP request failed. Status: 429"'
    );
  });

  it("fails an L2 snapshot refusal as infra naming the wallet RPC's host, never its project id", () => {
    const message = burnSubmitFailure(ARBITRUM_SEPOLIA_PAYOUT, WALLET_RPC_ERROR, 0);
    expect(message).toMatch(
      /^Arbitrum Sepolia RPC rpc\.walletconnect\.org unavailable for the wallet's balance snapshot \(burn\.ts:103\), infra: review-error "/
    );
    expect(message).toContain('projectId=<redacted>');
    expect(message).toContain('unsupported block number 318137572');
    expect(message).not.toContain('operator-project');
  });

  it('calls anything else, or an RPC error once a row was queued, a refusal, still without the project id', () => {
    expect(burnSubmitFailure(BASE_SEPOLIA_PAYOUT, 'The amount is below the minimum burn.', 0)).toBe(
      'the review refused the burn: review-error "The amount is below the minimum burn.", 0 new usdcx rows'
    );
    const queued = burnSubmitFailure(BASE_SEPOLIA_PAYOUT, WALLET_RPC_ERROR, 1);
    expect(queued).toMatch(/^the review refused the burn: review-error "/);
    expect(queued).not.toContain('operator-project');
  });
});

describe('readNativeDisplaySymbol', () => {
  const pageRunningHere = () =>
    ({ evaluate: async <T>(callback: (arg: T) => unknown, arg: T) => callback(arg) }) as unknown as Page;
  const native = 'mtst1apxtmjhlua0s5vt5sg3ymtnyxclasaf0_qr7qqq9wr6w';

  afterEach(() => {
    Reflect.deleteProperty(globalThis, '__TEST_STORE__');
  });

  it("reads the native row's symbol from the current account only", async () => {
    Reflect.set(globalThis, '__TEST_STORE__', {
      getState: () => ({
        currentAccount: { publicKey: 'acct-a' },
        balances: {
          'acct-b': [{ tokenId: native, metadata: { symbol: 'MIDEN' } }],
          'acct-a': [{ tokenId: native, metadata: { symbol: 'USDCX' } }]
        }
      })
    });
    await expect(readNativeDisplaySymbol(pageRunningHere(), native)).resolves.toBe('USDCX');
  });

  it('throws naming the rows it saw when the native row is missing', async () => {
    Reflect.set(globalThis, '__TEST_STORE__', {
      getState: () => ({ currentAccount: { publicKey: 'acct-a' }, balances: { 'acct-a': [{ tokenId: 'other' }] } })
    });
    await expect(readNativeDisplaySymbol(pageRunningHere(), native)).rejects.toThrow('balance rows: other');
  });
});

describe('usdcxPayoutRowsText', () => {
  const VARIES = { fee: 'Deducted from the payout. Varies with network fees.' };

  it("reads only the fee row, which promises no bound, on every destination's own burn", () => {
    for (const chain of [ARC_PAYOUT, BASE_SEPOLIA_PAYOUT, ARBITRUM_SEPOLIA_PAYOUT, ETHEREUM_SEPOLIA_PAYOUT]) {
      expect(usdcxPayoutRowsText(chain.chainId, formatUnits(chain.burnUnits, USDCX_DECIMALS))).toEqual(VARIES);
    }
    expect(usdcxPayoutRowsText(sepolia.id, '10')).toEqual(VARIES);
  });

  it('checks both ready Sepolia USDC rows against gross without accepting the pending fee text', () => {
    expect(matchesSepoliaReviewPayout('5', '1.234567 USDC', '3.765433 USDC')).toBe(true);
    expect(matchesSepoliaReviewPayout('5', VARIES.fee, null)).toBe(false);
    expect(matchesSepoliaReviewPayout('5', '1.234567 USDC', '3.765432 USDC')).toBe(false);
    expect(matchesSepoliaReviewPayout('5', '5 USDC', '0 USDC')).toBe(false);
  });

  it('refuses an amount the allowance takes whole, which the wallet refuses, and takes the least amount above it', () => {
    expect(() => usdcxPayoutRowsText(ARC_CHAIN_ID, '0.1')).toThrow(
      '0.1 USDCx does not exceed the 0.1 USDC payout fee allowance on Arc Testnet'
    );
    expect(usdcxPayoutRowsText(ARC_CHAIN_ID, '0.100001')).toEqual(VARIES);
    expect(() => usdcxPayoutRowsText(ETHEREUM_SEPOLIA_PAYOUT.chainId, '2.999999')).toThrow(
      '2.999999 USDCx is below the 3 USDCx minimum on Sepolia'
    );
    expect(usdcxPayoutRowsText(ETHEREUM_SEPOLIA_PAYOUT.chainId, '3')).toEqual(VARIES);
  });
});

describe('bridgeOutUsdcx', () => {
  it('refuses an amount the Arc fee allowance takes whole before it touches the page', async () => {
    const touched: string[] = [];
    const page = new Proxy(
      {},
      {
        get: (_target, property) => {
          touched.push(String(property));
          return () => Promise.reject(new Error('the page was driven'));
        }
      }
    );
    const wallet = { page, extensionId: 'abc' } as unknown as ChromeWalletPageApi;
    await expect(
      bridgeOutUsdcx(wallet, {
        destAddress: '0x405b05F75F8D299FCd413a3d77F89EDDCBa78026',
        amount: '0.1',
        nativeTokenId: 'mtst1apxtmjhlua0s5vt5sg3ymtnyxclasaf0_qr7qqq9wr6w',
        nativeSymbol: 'USDCX',
        screenshotDir: path.join(os.tmpdir(), 'bridge-out-usdcx-refused')
      })
    ).rejects.toThrow('0.1 USDCx does not exceed the 0.1 USDC payout fee allowance on Arc Testnet');
    expect(touched).toEqual([]);
  });

  it("refuses an amount the destination's allowance takes whole, naming that destination, before it touches the page", async () => {
    const touched: string[] = [];
    const page = new Proxy(
      {},
      {
        get: (_target, property) => {
          touched.push(String(property));
          return () => Promise.reject(new Error('the page was driven'));
        }
      }
    );
    const wallet = { page, extensionId: 'abc' } as unknown as ChromeWalletPageApi;
    await expect(
      bridgeOutUsdcx(wallet, {
        destAddress: '0x405b05F75F8D299FCd413a3d77F89EDDCBa78026',
        amount: '0.1',
        nativeTokenId: 'mtst1apxtmjhlua0s5vt5sg3ymtnyxclasaf0_qr7qqq9wr6w',
        nativeSymbol: 'USDCX',
        screenshotDir: path.join(os.tmpdir(), 'bridge-out-usdcx-refused-l2'),
        payoutChain: BASE_SEPOLIA_PAYOUT
      })
    ).rejects.toThrow('0.1 USDCx does not exceed the 0.1 USDC payout fee allowance on Base Sepolia');
    expect(touched).toEqual([]);
  });
});

describe('expectArcPreselected', () => {
  const pageWithPicker = (pressed: string, extraRow?: string, presentation: 'compact' | 'command' = 'compact') => {
    const { document } = new JSDOM().window;
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    const title = document.createElement('h2');
    title.id = 'network-title';
    title.textContent = 'Select network';
    dialog.setAttribute('aria-labelledby', title.id);
    dialog.append(title);
    if (presentation === 'compact') dialog.dataset.state = 'open';
    else dialog.dataset.commandPopover = '';
    for (const id of [
      'picker',
      'options',
      'arc-testnet',
      'sepolia',
      'base-sepolia',
      'arbitrum-sepolia',
      'optimism',
      'miden'
    ]) {
      if (['optimism', 'miden'].includes(id) && `send-network-${id}` !== extraRow) continue;
      const row = document.createElement('button');
      row.dataset.testid = `send-network-${id}`;
      if (!['picker', 'options', 'miden'].includes(id)) {
        row.setAttribute('aria-pressed', String(row.dataset.testid === pressed));
      }
      dialog.append(row);
    }
    const dismiss = () => dialog.remove();
    const evaluate = (root: ParentNode, selector: string) => ({
      evaluateAll: async (read: (elements: Element[]) => unknown) => read([...root.querySelectorAll(selector)])
    });
    const page = {
      getByTestId: (testId: string) => ({
        click: async () => {
          expect(testId).toBe('send-network-picker');
          document.body.append(dialog);
        },
        waitFor: async ({ state }: { state: string }) => {
          expect(state).toBe('hidden');
          expect(document.querySelector(`[data-testid="${testId}"]`)).toBeNull();
        }
      }),
      locator: (selector: string) => ({
        ...evaluate(document, selector),
        getByRole: (role: string, { name }: { name: string }) => ({
          click: async () => {
            expect(document.querySelector(selector)).toBe(dialog);
            expect(role).toBe('button');
            expect(name).toBe('Close');
            expect(presentation).toBe('compact');
            dismiss();
          }
        })
      }),
      getByRole: (role: string, { name }: { name: string }) => ({
        locator: (selector: string) => {
          expect(role).toBe('dialog');
          expect(name).toBe(title.textContent);
          return evaluate(document, selector);
        }
      }),
      keyboard: {
        press: async (key: string) => {
          expect(key).toBe('Escape');
          dismiss();
        }
      }
    } as unknown as Page;
    return { page, dialog };
  };

  it.each(['compact', 'command'] as const)(
    'checks unselected USDCx destinations and dismisses the %s picker',
    async presentation => {
      const { page, dialog } = pageWithPicker('', undefined, presentation);

      await expect(expectArcPreselected(page, 300)).resolves.toBeUndefined();
      expect(dialog.isConnected).toBe(false);
    }
  );

  it('rejects an unexpected destination even if it has no pressed state', async () => {
    await expect(
      expectArcPreselected(pageWithPicker('send-network-arc-testnet', 'send-network-miden').page, 300)
    ).rejects.toThrow('send-network-miden');
  });

  it('allows another configured EVM destination without clicking any destination', async () => {
    const { page, dialog } = pageWithPicker('', 'send-network-optimism');

    await expect(expectArcPreselected(page, 300)).resolves.toBeUndefined();
    expect(dialog.isConnected).toBe(false);
  });

  it('rejects a preselected Arc row before closing the sheet', async () => {
    const { page, dialog } = pageWithPicker('send-network-arc-testnet');

    await expect(expectArcPreselected(page, 300)).rejects.toThrow('send-network-arc-testnet=true');
    expect(dialog.isConnected).toBe(true);
  });
});

describe('waitForReviewSubmitEnabled', () => {
  const reviewPage = (submitEnabled: () => boolean, reviewError: string | null) =>
    ({
      getByTestId: (testId: string) =>
        testId === 'send-review-submit'
          ? { isEnabled: async () => submitEnabled() }
          : { isVisible: async () => reviewError !== null, textContent: async () => reviewError }
    }) as unknown as Page;

  it('waits while the submit is disabled and no refusal shows, then resolves once it enables', async () => {
    let reads = 0;
    const page = reviewPage(() => ++reads >= 3, null);
    await expect(waitForReviewSubmitEnabled(page, 10_000)).resolves.toBeUndefined();
    expect(reads).toBe(3);
  });

  it('throws the review-error text at once instead of waiting out its timeout', async () => {
    const refusal = enText('usdcxSendMoreThanPayoutFee', { amount: '0.1', network: 'Arc Testnet' });
    const page = reviewPage(() => false, refusal);
    await expect(waitForReviewSubmitEnabled(page, 60_000)).rejects.toThrow(
      `the review refused the burn before submit: review-error "${refusal}"`
    );
  });
});

describe('reviewPayoutProblem', () => {
  const mockPage = (
    rows: Record<string, { count: number; hidden?: boolean; text?: string | null; throwText?: boolean }>
  ) => {
    const timeouts: Array<number | undefined> = [];
    const page = {
      getByTestId: (testId: string) => ({
        locator: () => ({
          filter: (opts?: { visible?: boolean }) => ({
            count: async () => {
              const row = rows[testId];
              if (!row) return 0;
              if (opts?.visible && row.hidden) return 0;
              return row.count;
            },
            first: () => ({
              textContent: async (opts?: { timeout?: number }) => {
                timeouts.push(opts?.timeout);
                if (rows[testId]?.throwText) throw new Error('detached');
                return rows[testId]?.text ?? null;
              }
            })
          })
        })
      })
    } as unknown as Page;
    return { page, timeouts };
  };

  it('reports missing net row without blocking when hidden, then returns ok once visible with short timeout', async () => {
    const first = mockPage({
      'usdcx-payout-fee': { count: 1, text: '1.234567 USDC' },
      'usdcx-payout-net': { count: 1, hidden: true, text: '3.765433 USDC' }
    });
    await expect(reviewPayoutProblem(first.page, true, '5', 'ignored')).resolves.toBe(
      'fee="1.234567 USDC", net=missing'
    );
    expect(first.timeouts).toEqual([250]);

    const second = mockPage({
      'usdcx-payout-fee': { count: 1, text: '1.234567 USDC' },
      'usdcx-payout-net': { count: 1, text: '3.765433 USDC' }
    });
    await expect(reviewPayoutProblem(second.page, true, '5', 'ignored')).resolves.toBe('ok');
    expect(second.timeouts).toEqual([250, 250]);
  });

  it('returns missing when textContent throws on transient detach', async () => {
    const { page } = mockPage({ 'usdcx-payout-fee': { count: 1, throwText: true } });
    await expect(reviewPayoutProblem(page, false, '5', 'Varies')).resolves.toBe('fee=missing');
  });

  it('checks normalized fee copy for non-Sepolia destinations', async () => {
    const { page } = mockPage({ 'usdcx-payout-fee': { count: 1, text: '  Varies   with fees  ' } });
    await expect(reviewPayoutProblem(page, false, '5', 'Varies with fees')).resolves.toBe('ok');
  });

  it('rejects duplicate visible payout rows instead of reading the first one', async () => {
    const duplicateFee = mockPage({
      'usdcx-payout-fee': { count: 2, text: '1.234567 USDC' },
      'usdcx-payout-net': { count: 1, text: '3.765433 USDC' }
    });
    await expect(reviewPayoutProblem(duplicateFee.page, true, '5', 'ignored')).resolves.toBe('fee=multiple');

    const duplicateNet = mockPage({
      'usdcx-payout-fee': { count: 1, text: '1.234567 USDC' },
      'usdcx-payout-net': { count: 2, text: '3.765433 USDC' }
    });
    await expect(reviewPayoutProblem(duplicateNet.page, true, '5', 'ignored')).resolves.toBe(
      'fee="1.234567 USDC", net=multiple'
    );
  });
});
