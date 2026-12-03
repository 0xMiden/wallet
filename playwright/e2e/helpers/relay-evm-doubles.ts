import {
  type Address,
  createTestClient,
  encodeFunctionData,
  http,
  parseAbi,
  publicActions,
  walletActions,
  type Hash,
  type Hex
} from 'viem';
import { sepolia } from 'viem/chains';

/**
 * Stateful on-chain doubles for the hermetic deposit-address suite, placed on a local Anvil with `anvil_setCode`.
 *
 * The iOS doubles (`../ios/helpers/evm-doubles.ts`) keep no state: MockUsdc answers a constant balance and a MAX
 * allowance. The relay suite must see the relay send the approval and the deposit in one batch, and it must read the
 * money facts from the chain (the amount bridged, the fee paid, the balance left at the deposit address). These
 * doubles keep real balances. Sources: `./contracts/MockStatefulErc20.sol` and `./contracts/MockXReserve.sol`
 * (solc 0.8.35, optimizer 200 runs; each source names its regenerate command).
 */

/** Deployed (runtime) bytecode of MockStatefulErc20. */
export const MOCK_STATEFUL_ERC20_RUNTIME: Hex =
  '0x608060405234801561000f575f5ffd5b50600436106100b1575f3560e01c806370a082311161006e57806370a08231146101675780637a1395aa1461018657806395d89b41146101aa578063a9059cbb146101ca578063dd62ed3e146101dd578063f8b2cb4f14610207575f5ffd5b806306fdde03146100b5578063095ea7b3146100eb57806318160ddd1461010e57806323b872dd14610125578063313ce5671461013857806340c10f1914610152575b5f5ffd5b6040805180820190915260088152672aa9a21021b7b4b760c11b60208201525b6040516100e2919061052a565b60405180910390f35b6100fe6100f936600461057a565b61022f565b60405190151581526020016100e2565b61011760025481565b6040519081526020016100e2565b6100fe6101333660046105a2565b61029b565b61014061035f565b60405160ff90911681526020016100e2565b61016561016036600461057a565b61037c565b005b6101176101753660046105dc565b5f6020819052908152604090205481565b6101656101943660046105fc565b6003805460ff191660ff92909216919091179055565b6040805180820190915260048152635553444360e01b60208201526100d5565b6100fe6101d836600461057a565b610402565b6101176101eb36600461061c565b600160209081525f928352604080842090915290825290205481565b6101176102153660046105dc565b6001600160a01b03165f9081526020819052604090205490565b335f8181526001602090815260408083206001600160a01b038716808552925280832085905551919290917f8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925906102899086815260200190565b60405180910390a35060015b92915050565b6001600160a01b0383165f9081526001602090815260408083203384529091528120545f198114610349578281101561031b5760405162461bcd60e51b815260206004820152601c60248201527f4d6f636b537461746566756c45726332303a20616c6c6f77616e63650000000060448201526064015b60405180910390fd5b6103258382610661565b6001600160a01b0386165f9081526001602090815260408083203384529091529020555b610354858585610417565b506001949350505050565b6003545f9060ff1615610376575060035460ff1690565b50601290565b8060025f82825461038d9190610674565b90915550506001600160a01b0382165f90815260208190526040812080548392906103b9908490610674565b90915550506040518181526001600160a01b038316905f907fddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef9060200160405180910390a35050565b5f61040e338484610417565b50600192915050565b6001600160a01b0383165f9081526020819052604090205481111561047e5760405162461bcd60e51b815260206004820152601a60248201527f4d6f636b537461746566756c45726332303a2062616c616e63650000000000006044820152606401610312565b6001600160a01b0383165f90815260208190526040812080548392906104a5908490610661565b90915550506001600160a01b0382165f90815260208190526040812080548392906104d1908490610674565b92505081905550816001600160a01b0316836001600160a01b03167fddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef8360405161051d91815260200190565b60405180910390a3505050565b602081525f82518060208401528060208501604085015e5f604082850101526040601f19601f83011684010191505092915050565b80356001600160a01b0381168114610575575f5ffd5b919050565b5f5f6040838503121561058b575f5ffd5b6105948361055f565b946020939093013593505050565b5f5f5f606084860312156105b4575f5ffd5b6105bd8461055f565b92506105cb6020850161055f565b929592945050506040919091013590565b5f602082840312156105ec575f5ffd5b6105f58261055f565b9392505050565b5f6020828403121561060c575f5ffd5b813560ff811681146105f5575f5ffd5b5f5f6040838503121561062d575f5ffd5b6106368361055f565b91506106446020840161055f565b90509250929050565b634e487b7160e01b5f52601160045260245ffd5b818103818111156102955761029561064d565b808201808211156102955761029561064d56fea2646970667358221220022937de6a2fc922280ca67ef0eb7960b9c053ae4d335e49746964bc38759edf64736f6c63430008230033';

/** Deployed (runtime) bytecode of MockXReserve. */
export const MOCK_XRESERVE_RUNTIME: Hex =
  '0x608060405234801561000f575f5ffd5b506004361061004a575f3560e01c80630bc956dc1461004e5780632dfdf0b51461006a578063f54a69c314610072578063faadb53b14610096575b5f5ffd5b61005760015481565b6040519081526020015b60405180910390f35b6100575f5481565b61008661008036600461021f565b50600190565b6040519015158152602001610061565b6100a96100a436600461023f565b6100ab565b005b6040516323b872dd60e01b8152336004820152306024820152604481018890526001600160a01b038516906323b872dd906064016020604051808303815f875af11580156100fb573d5f5f3e3d5ffd5b505050506040513d601f19601f8201168201806040525081019061011f91906102f7565b6101795760405162461bcd60e51b815260206004820152602160248201527f4d6f636b58526573657276653a207472616e7366657246726f6d206661696c656044820152601960fa1b606482015260840160405180910390fd5b60015f5f82825461018a9190610316565b925050819055508660015f8282546101a29190610316565b90915550506040805188815263ffffffff881660208201529081018690526001600160a01b038516606082015233907f37fcb2abc7e33b598757a4e438bf0bb251c009a0db30c22bd39c76ebb99790659060800160405180910390a250505050505050565b803563ffffffff8116811461021a575f5ffd5b919050565b5f6020828403121561022f575f5ffd5b61023882610207565b9392505050565b5f5f5f5f5f5f5f60c0888a031215610255575f5ffd5b8735965061026560208901610207565b95506040880135945060608801356001600160a01b0381168114610287575f5ffd5b93506080880135925060a088013567ffffffffffffffff8111156102a9575f5ffd5b8801601f81018a136102b9575f5ffd5b803567ffffffffffffffff8111156102cf575f5ffd5b8a60208284010111156102e0575f5ffd5b602082019350809250505092959891949750929550565b5f60208284031215610307575f5ffd5b81518015158114610238575f5ffd5b8082018082111561033557634e487b7160e01b5f52601160045260245ffd5b9291505056fea2646970667358221220d1593a5b78253f942e29386465a788ad4c8f657867c923282619865c6612161464736f6c63430008230033';

const ERC20_ABI = parseAbi([
  'function balanceOf(address account) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function mint(address to, uint256 amount)',
  'function setDecimals(uint8 value)'
]);

const XRESERVE_ABI = parseAbi([
  'function depositCount() view returns (uint256)',
  'function depositedTotal() view returns (uint256)'
]);

/**
 * The account that sends the test's own transactions (a mint, a decimals change). Anvil impersonates it, so the suite
 * holds no private key for it. It is never the relayer, so its nonces never race the relay's.
 */
const FUNDER: Address = '0x000000000000000000000000000000000f0ade01';
const FUNDER_GAS_WEI = 10n ** 20n;

/** An Anvil client with the test, public and wallet actions, on the chain id the served document names. */
function anvilClient(rpcUrl: string) {
  return createTestClient({ chain: sepolia, mode: 'anvil', transport: http(rpcUrl) })
    .extend(publicActions)
    .extend(walletActions);
}

type AnvilClient = ReturnType<typeof anvilClient>;

async function installCode(client: AnvilClient, address: Address, runtime: Hex, label: string): Promise<void> {
  await client.setCode({ address, bytecode: runtime });
  const code = await client.getCode({ address });
  if (code === undefined || code === '0x') throw new Error(`${label}: no code at ${address} after anvil_setCode`);
}

/** Send one transaction from the impersonated funder and fail when it reverts. */
async function sendFromFunder(client: AnvilClient, to: Address, data: Hex, label: string): Promise<Hash> {
  await client.impersonateAccount({ address: FUNDER });
  await client.setBalance({ address: FUNDER, value: FUNDER_GAS_WEI });
  // eslint-disable-next-line no-restricted-syntax -- a test-double write on the local Anvil, not a wallet transaction.
  const hash = await client.sendTransaction({ account: FUNDER, to, data, chain: sepolia });
  const receipt = await client.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new Error(`${label}: transaction ${hash} reverted`);
  return hash;
}

/** Place MockStatefulErc20 at `address`. Its `decimals()` answers `decimals`. */
export async function installStatefulErc20(rpcUrl: string, address: Address, decimals: number): Promise<void> {
  const client = anvilClient(rpcUrl);
  await installCode(client, address, MOCK_STATEFUL_ERC20_RUNTIME, 'installStatefulErc20');
  // The token answers 18 while its stored decimals are zero, so only another scale needs a write.
  if (decimals === 18) return;
  await sendFromFunder(
    client,
    address,
    encodeFunctionData({ abi: ERC20_ABI, functionName: 'setDecimals', args: [decimals] }),
    'setDecimals'
  );
}

/** Place MockXReserve at `address`. */
export async function installMockXReserve(rpcUrl: string, address: Address): Promise<void> {
  await installCode(anvilClient(rpcUrl), address, MOCK_XRESERVE_RUNTIME, 'installMockXReserve');
}

/** Mint `amount` base units of the stateful token at `token` to `to`: the user's payment to the deposit address. */
export async function mintErc20(rpcUrl: string, token: Address, to: Address, amount: bigint): Promise<Hash> {
  return sendFromFunder(
    anvilClient(rpcUrl),
    token,
    encodeFunctionData({ abi: ERC20_ABI, functionName: 'mint', args: [to, amount] }),
    'mint'
  );
}

/** The balance of `owner` in base units of the token at `token`. */
export async function readErc20Balance(rpcUrl: string, token: Address, owner: Address): Promise<bigint> {
  return anvilClient(rpcUrl).readContract({ address: token, abi: ERC20_ABI, functionName: 'balanceOf', args: [owner] });
}

/** The allowance that `owner` gives `spender` on the token at `token`. */
export async function readErc20Allowance(
  rpcUrl: string,
  token: Address,
  owner: Address,
  spender: Address
): Promise<bigint> {
  return anvilClient(rpcUrl).readContract({
    address: token,
    abi: ERC20_ABI,
    functionName: 'allowance',
    args: [owner, spender]
  });
}

/** The deposits that MockXReserve counted, and their sum in base units. */
export async function readXReserveDeposits(
  rpcUrl: string,
  xReserve: Address
): Promise<{ count: bigint; total: bigint }> {
  const client = anvilClient(rpcUrl);
  const [count, total] = await Promise.all([
    client.readContract({ address: xReserve, abi: XRESERVE_ABI, functionName: 'depositCount' }),
    client.readContract({ address: xReserve, abi: XRESERVE_ABI, functionName: 'depositedTotal' })
  ]);
  return { count, total };
}

/** Set the native balance of `address`: the user's ETH payment, or the relayer's gas. */
export async function setEthBalance(rpcUrl: string, address: Address, wei: bigint): Promise<void> {
  await anvilClient(rpcUrl).setBalance({ address, value: wei });
}

/** The native balance of `address` in wei. */
export async function readEthBalance(rpcUrl: string, address: Address): Promise<bigint> {
  return anvilClient(rpcUrl).getBalance({ address });
}

/** The code at `address`: an EIP-7702 delegation reads `0xef0100` and the delegate's address. */
export async function readCode(rpcUrl: string, address: Address): Promise<Hex | undefined> {
  return anvilClient(rpcUrl).getCode({ address });
}

/**
 * The mined transaction `hash`: its status, its type, and the lower-case address of each contract that logged in it.
 * One relayed batch is one transaction, so the token's Approval and the deposit's event share one receipt.
 */
export async function readMinedTransaction(
  rpcUrl: string,
  hash: Hash
): Promise<{ status: 'success' | 'reverted'; type: string; logAddresses: string[] }> {
  const client = anvilClient(rpcUrl);
  const receipt = await client.getTransactionReceipt({ hash });
  return {
    status: receipt.status,
    type: receipt.type,
    logAddresses: receipt.logs.map(log => log.address.toLowerCase())
  };
}

/** The code that an EIP-7702 delegation to `delegate` leaves at the delegating address. */
export function delegationCodeOf(delegate: Address): Hex {
  return `0xef0100${delegate.slice(2).toLowerCase()}`;
}
