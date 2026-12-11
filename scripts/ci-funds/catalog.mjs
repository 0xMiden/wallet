/**
 * The CI funds monitor's catalog: which secrets hold CI funds, and which chains and tokens to read for them.
 *
 * Every entry names a GitHub secret or variable. The snapshot script (snapshot.mjs) reads the value from the
 * environment variable of the same name, derives the PUBLIC address and writes only that address and its balances.
 * A value that is not set is skipped, so a job passes only the secrets it already holds.
 */

/** @typedef {'testnet' | 'mainnet'} FundsNetwork */

/**
 * @typedef {object} FundsSource
 * @property {string} id stable id of the source, used in the published data
 * @property {string} env the secret or variable that holds it, read from the environment variable of the same name
 * @property {'evm-key' | 'evm-from-key-pair' | 'miden-seed' | 'miden-guardian' | 'miden-account-id'} kind
 *   evm-key: a 0x-prefixed or bare 64-hex secp256k1 key.
 *   evm-from-key-pair: the EVM half of a `<hot>:<evm>` Guardian key pair.
 *   miden-seed: a BIP-39 phrase of a public single-key (ECDSA) Miden account, HD index 0.
 *   miden-guardian: the hot half of a `<hot>:<evm>` Guardian key pair; the account is found with a signed lookup.
 *   miden-account-id: a public Miden account id (bech32 or 0x hex) held in a repository variable.
 * @property {FundsNetwork} network
 * @property {string} label what the page shows
 * @property {string[]} workflows names of the workflows that spend from it
 */

/** @type {FundsSource[]} */
export const SOURCES = [
  {
    id: 'testnet-usdcx-live-evm',
    env: 'USDCX_LIVE_EVM_PRIVATE_KEY',
    kind: 'evm-key',
    network: 'testnet',
    label: 'USDCx live deposit key',
    workflows: ['E2E USDCx Bridge-IN (live)']
  },
  {
    id: 'testnet-usdcx-harness-evm',
    env: 'USDCX_HARNESS_ARC_KEY',
    kind: 'evm-key',
    network: 'testnet',
    label: 'USDCx harness key',
    workflows: ['E2E USDCx']
  },
  {
    id: 'testnet-deposit-address-evm',
    env: 'E2E_TESTNET_RELAY_EVM_KEY',
    kind: 'evm-key',
    network: 'testnet',
    label: 'Deposit-address suite key',
    workflows: ['E2E Deposit Address']
  },
  {
    id: 'testnet-usdcx-relayer',
    env: 'USDCX_RELAYER_ACCOUNT_ID',
    kind: 'miden-account-id',
    network: 'testnet',
    label: 'USDCx relayer account',
    workflows: ['E2E USDCx Bridge-IN (live)']
  },
  {
    id: 'mainnet-evm',
    env: 'E2E_MAINNET_EVM_KEY',
    kind: 'evm-key',
    network: 'mainnet',
    label: 'Mainnet EVM key',
    workflows: ['E2E Mainnet Nightly']
  },
  {
    id: 'mainnet-guardian-evm',
    env: 'E2E_MAINNET_GUARDIAN_KEY_PAIR',
    kind: 'evm-from-key-pair',
    network: 'mainnet',
    label: 'Mainnet Guardian pair, EVM key',
    workflows: ['E2E Mainnet Nightly', 'E2E Upgrade']
  },
  {
    id: 'mainnet-guardian',
    env: 'E2E_MAINNET_GUARDIAN_KEY_PAIR',
    kind: 'miden-guardian',
    network: 'mainnet',
    label: 'Mainnet Guardian account',
    workflows: ['E2E Mainnet Nightly', 'E2E Upgrade']
  },
  {
    id: 'mainnet-plain',
    env: 'E2E_MAINNET_PLAIN_SEED',
    kind: 'miden-seed',
    network: 'mainnet',
    label: 'Mainnet single-key account',
    workflows: ['E2E Mainnet Nightly']
  },
  {
    id: 'mainnet-canary',
    env: 'MAINNET_CANARY_ACCOUNT',
    kind: 'miden-account-id',
    network: 'mainnet',
    label: 'Mainnet wallet canary account',
    workflows: ['E2E Mainnet Wallet Canary']
  }
];

/**
 * @typedef {object} EvmToken
 * @property {string} symbol
 * @property {string | null} address the ERC-20 contract, or null for the chain's native coin
 * @property {string} [usd] 'stable' when one unit is one US dollar, 'ETH' when priced as ether
 */

/**
 * @typedef {object} EvmChain
 * @property {number} chainId
 * @property {string} name
 * @property {string} rpc a public node that also answers a browser on 0xmiden.github.io
 * @property {string} explorer
 * @property {EvmToken[]} tokens
 */

/**
 * The chains each network's EVM keys are read on. Arc's native coin is USDC, which its ERC-20 interface at
 * 0x3600… also reports, so only that interface is read there, never both.
 *
 * @type {Record<FundsNetwork, EvmChain[]>}
 */
export const EVM_CHAINS = {
  testnet: [
    {
      chainId: 11155111,
      name: 'Ethereum Sepolia',
      rpc: 'https://ethereum-sepolia-rpc.publicnode.com',
      explorer: 'https://sepolia.etherscan.io',
      tokens: [
        { symbol: 'ETH', address: null, usd: 'ETH' },
        { symbol: 'USDC', address: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238', usd: 'stable' },
        { symbol: 'Epoch USDC', address: '0x2BB4FfD7E2c6D432b697554Efd77fA13bdbefd69', usd: 'stable' }
      ]
    },
    {
      chainId: 84532,
      name: 'Base Sepolia',
      rpc: 'https://base-sepolia-rpc.publicnode.com',
      explorer: 'https://sepolia.basescan.org',
      tokens: [
        { symbol: 'ETH', address: null, usd: 'ETH' },
        { symbol: 'USDC', address: '0x036CbD53842c5426634e7929541eC2318f3dCF7e', usd: 'stable' }
      ]
    },
    {
      chainId: 421614,
      name: 'Arbitrum Sepolia',
      rpc: 'https://arbitrum-sepolia-rpc.publicnode.com',
      explorer: 'https://sepolia.arbiscan.io',
      tokens: [
        { symbol: 'ETH', address: null, usd: 'ETH' },
        { symbol: 'USDC', address: '0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d', usd: 'stable' }
      ]
    },
    {
      chainId: 5042002,
      name: 'Arc Testnet',
      rpc: 'https://rpc.testnet.arc.io',
      explorer: 'https://explorer.testnet.arc.io',
      tokens: [{ symbol: 'USDC', address: '0x3600000000000000000000000000000000000000', usd: 'stable' }]
    }
  ],
  mainnet: [
    {
      chainId: 1,
      name: 'Ethereum',
      rpc: 'https://ethereum-rpc.publicnode.com',
      explorer: 'https://etherscan.io',
      tokens: [
        { symbol: 'ETH', address: null, usd: 'ETH' },
        { symbol: 'USDC', address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', usd: 'stable' }
      ]
    },
    {
      chainId: 8453,
      name: 'Base',
      rpc: 'https://base-rpc.publicnode.com',
      explorer: 'https://basescan.org',
      tokens: [
        { symbol: 'ETH', address: null, usd: 'ETH' },
        { symbol: 'USDC', address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', usd: 'stable' }
      ]
    },
    {
      chainId: 42161,
      name: 'Arbitrum',
      rpc: 'https://arbitrum-one-rpc.publicnode.com',
      explorer: 'https://arbiscan.io',
      tokens: [
        { symbol: 'ETH', address: null, usd: 'ETH' },
        { symbol: 'USDC', address: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', usd: 'stable' }
      ]
    },
    {
      chainId: 5042,
      name: 'Arc',
      rpc: 'https://rpc.mainnet.arc.io',
      explorer: 'https://explorer.arc.io',
      tokens: [{ symbol: 'USDC', address: '0x3600000000000000000000000000000000000000', usd: 'stable' }]
    }
  ]
};

/**
 * @typedef {object} MidenNetwork
 * @property {string} rpc
 * @property {string | null} explorer null while the network has no public explorer
 * @property {'mtst' | 'mm'} bech32
 * @property {string} config the wallet-config document, read for the network's Guardian operators
 * @property {Record<string, 'stable' | 'ETH'>} pricedFaucets how the page prices a faucet's token, by faucet id
 *   (0x hex): 'stable' at one US dollar a unit, 'ETH' at the price of ether. By id, never by symbol, since any faucet
 *   can take any symbol.
 */

/** @type {Record<FundsNetwork, MidenNetwork>} */
export const MIDEN_NETWORKS = {
  testnet: {
    rpc: 'https://rpc.testnet.miden.io',
    explorer: 'https://testnet.midenscan.com',
    bech32: 'mtst',
    config: 'https://raw.githubusercontent.com/0xMiden/wallet-config/main/testnet.json',
    pricedFaucets: {}
  },
  mainnet: {
    rpc: 'https://rpc.mainnet.miden.io',
    explorer: null,
    bech32: 'mm',
    config: 'https://raw.githubusercontent.com/0xMiden/wallet-config/main/mainnet.json',
    pricedFaucets: {
      // USDCX, the native asset.
      '0xe69e6ca6e39df1b10c1e5399399feb': 'stable',
      // ETH on Miden: wallet-config's nearIntents.midenAssets.eth.
      '0x419f8f4bff72959132aa7cea15a4c1': 'ETH'
    }
  }
};
