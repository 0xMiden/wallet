// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// A stateful ERC-20 for the hermetic deposit-address suite on a local Anvil.
///
/// The iOS MockUsdc is stateless: every balance is constant and every allowance
/// is MAX, so the Epoch SDK skips `approve` and no balance moves. The relay
/// suite must see the approve and the deposit in one batch, and must read the
/// money facts (the bridged amount, the fee, the balance left at the relay
/// address) from the chain. This token keeps real balances and allowances.
///
/// The harness places it with `anvil_setCode`, so no constructor runs.
/// `decimals()` is 18 until a call to `setDecimals` (the Epoch fake quotes
/// 18 decimals; Circle USDC has 6). `mint` is open: it is a test double.
///
/// Deployed (runtime) bytecode is embedded in ../relay-evm-doubles.ts. To
/// regenerate after editing, copy this file into an empty directory and run there:
/// `forge inspect --root . --contracts . --use 0.8.35 --optimize --optimizer-runs 200 MockStatefulErc20 deployedBytecode`
contract MockStatefulErc20 {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    uint256 public totalSupply;
    uint8 private configuredDecimals;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    function name() external pure returns (string memory) {
        return "USD Coin";
    }

    function symbol() external pure returns (string memory) {
        return "USDC";
    }

    function decimals() external view returns (uint8) {
        return configuredDecimals == 0 ? 18 : configuredDecimals;
    }

    function setDecimals(uint8 value) external {
        configuredDecimals = value;
    }

    /// The deposit screen reads the balance through this name too.
    function getBalance(address account) external view returns (uint256) {
        return balanceOf[account];
    }

    function mint(address to, uint256 amount) external {
        totalSupply += amount;
        balanceOf[to] += amount;
        emit Transfer(address(0), to, amount);
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        emit Approval(msg.sender, spender, amount);
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        move(msg.sender, to, amount);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        uint256 allowed = allowance[from][msg.sender];
        if (allowed != type(uint256).max) {
            require(allowed >= amount, "MockStatefulErc20: allowance");
            allowance[from][msg.sender] = allowed - amount;
        }
        move(from, to, amount);
        return true;
    }

    function move(address from, address to, uint256 amount) private {
        require(balanceOf[from] >= amount, "MockStatefulErc20: balance");
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        emit Transfer(from, to, amount);
    }
}
