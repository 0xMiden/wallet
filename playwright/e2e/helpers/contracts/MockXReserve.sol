// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

interface IERC20 {
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

/// A stand-in for Circle's xReserve on a local Anvil, for the hermetic
/// deposit-address suite. It has only what the wallet calls on the direct
/// xReserve deposit route (`lib/usdcx/protocol.ts`, `XRESERVE_ABI`):
///   - isRemoteDomainRegistered -> true for every domain;
///   - depositToRemote: the real signature. It pulls `value` of `localToken`
///     from the caller with transferFrom, so a deposit with no approval
///     reverts, and it counts the deposit.
/// Circle's attestation and the Miden mint are not part of this double.
///
/// Deployed (runtime) bytecode is embedded in ../relay-evm-doubles.ts. To
/// regenerate after editing, copy this file into an empty directory and run there:
/// `forge inspect --root . --contracts . --use 0.8.35 --optimize --optimizer-runs 200 MockXReserve deployedBytecode`
contract MockXReserve {
    uint256 public depositCount;
    uint256 public depositedTotal;

    event DepositedToRemote(
        address indexed sender,
        uint256 value,
        uint32 remoteDomain,
        bytes32 remoteRecipient,
        address localToken
    );

    function isRemoteDomainRegistered(uint32) external pure returns (bool) {
        return true;
    }

    function depositToRemote(
        uint256 value,
        uint32 remoteDomain,
        bytes32 remoteRecipient,
        address localToken,
        uint256,
        bytes calldata
    ) external {
        require(IERC20(localToken).transferFrom(msg.sender, address(this), value), "MockXReserve: transferFrom failed");
        depositCount += 1;
        depositedTotal += value;
        emit DepositedToRemote(msg.sender, value, remoteDomain, remoteRecipient, localToken);
    }
}
