/** The functions of Aave V3, WETH and Uniswap `SwapRouter02` that Borrow uses. Circle's ABI is in `lib/usdcx`. */
import { parseAbi } from 'viem';

/** Aave gives one kind of debt: the variable rate. */
export const AAVE_VARIABLE_RATE = 2n;

export const AAVE_POOL_ABI = parseAbi([
  'function supply(address asset, uint256 amount, address onBehalfOf, uint16 referralCode)',
  'function borrow(address asset, uint256 amount, uint256 interestRateMode, uint16 referralCode, address onBehalfOf)',
  'function repay(address asset, uint256 amount, uint256 interestRateMode, address onBehalfOf) returns (uint256)',
  'function withdraw(address asset, uint256 amount, address to) returns (uint256)',
  'function ADDRESSES_PROVIDER() view returns (address)'
]);

export const AAVE_ADDRESSES_PROVIDER_ABI = parseAbi([
  'function getPriceOracle() view returns (address)',
  'function getPoolDataProvider() view returns (address)'
]);

export const AAVE_ORACLE_ABI = parseAbi(['function getAssetPrice(address asset) view returns (uint256)']);

export const AAVE_DATA_PROVIDER_ABI = parseAbi([
  'function getReserveTokensAddresses(address asset) view returns (address aToken, address stableDebtToken, address variableDebtToken)',
  'function getReserveConfigurationData(address asset) view returns (uint256 decimals, uint256 ltv, uint256 liquidationThreshold, uint256 liquidationBonus, uint256 reserveFactor, bool usageAsCollateralEnabled, bool borrowingEnabled, bool stableBorrowRateEnabled, bool isActive, bool isFrozen)',
  'function getPaused(address asset) view returns (bool isPaused)',
  'function getReserveCaps(address asset) view returns (uint256 borrowCap, uint256 supplyCap)',
  'function getVirtualUnderlyingBalance(address asset) view returns (uint256)',
  'function getReserveData(address asset) view returns (uint256 unbacked, uint256 accruedToTreasuryScaled, uint256 totalAToken, uint256 totalStableDebt, uint256 totalVariableDebt, uint256 liquidityRate, uint256 variableBorrowRate, uint256 stableBorrowRate, uint256 averageStableBorrowRate, uint256 liquidityIndex, uint256 variableBorrowIndex, uint40 lastUpdateTimestamp)'
]);

export const WETH_DEPOSIT_ABI = parseAbi(['function deposit() payable']);

export const SWAP_ROUTER_ABI = parseAbi([
  'struct ExactInputSingleParams { address tokenIn; address tokenOut; uint24 fee; address recipient; uint256 amountIn; uint256 amountOutMinimum; uint160 sqrtPriceLimitX96; }',
  'function exactInputSingle(ExactInputSingleParams params) payable returns (uint256 amountOut)',
  'function unwrapWETH9(uint256 amountMinimum, address recipient) payable'
]);

/** The balance of an ERC-20 token, and the balance of the native coin, which Multicall3 gives. */
export const BALANCE_ABI = parseAbi([
  'function balanceOf(address account) view returns (uint256)',
  'function getEthBalance(address addr) view returns (uint256)'
]);
