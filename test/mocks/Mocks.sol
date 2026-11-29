// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @dev Minimal ERC20 for tests.
contract TestToken {
    string public name = "Test ELYORA";
    string public symbol = "tELY";
    uint8 public decimals = 18;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 amount) external { balanceOf[to] += amount; totalSupply += amount; }
    function approve(address s, uint256 a) external returns (bool) { allowance[msg.sender][s] = a; return true; }
    function transfer(address to, uint256 a) external returns (bool) { balanceOf[msg.sender] -= a; balanceOf[to] += a; return true; }
    function transferFrom(address f, address to, uint256 a) external returns (bool) {
        if (allowance[f][msg.sender] != type(uint256).max) allowance[f][msg.sender] -= a;
        balanceOf[f] -= a; balanceOf[to] += a; return true;
    }
}

interface IStakes {
    function stake(uint256) external;
    function withdraw(uint256) external;
    function claim() external;
    function exit() external;
}

/// @dev Stakes, then tries to re-enter when it receives HYPE.
contract Reenterer {
    IStakes public s;
    TestToken public t;
    uint256 public mode; // 1 = re-enter claim, 2 = re-enter withdraw
    bool public reentered;
    constructor(IStakes _s, TestToken _t) { s = _s; t = _t; }
    function go(uint256 amount) external { t.approve(address(s), type(uint256).max); s.stake(amount); }
    function attack(uint256 m) external { mode = m; s.claim(); }
    receive() external payable {
        if (mode == 1) { mode = 0; s.claim(); reentered = true; }
        else if (mode == 2) { mode = 0; s.withdraw(1); reentered = true; }
    }
}
