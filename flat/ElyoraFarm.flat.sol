// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

// ElyoraFarm, single file for Remix. Source: https://github.com/elyora-liquidity/elyora-hook (src/ElyoraFarm.sol)
// Compiler: solc 0.8.24, optimizer on (200 runs), viaIR: true, EVM version: shanghai.
// In Remix, pick "ElyoraFarm" in the CONTRACT list.
// NOT DEPLOYED. Not audited yet.

interface IERC20 {
    function balanceOf(address) external view returns (uint256);
    function transfer(address, uint256) external returns (bool);
    function transferFrom(address, address, uint256) external returns (bool);
}

/// @title Elyora Farm
/// @notice Stake a token (ELYORA, or a share of an Elyora Stakes vault), earn HYPE. Anyone can add HYPE rewards. A top-up at least as large as
///         what is still left to pay starts a new 7-day stream with both; a smaller one is added to the current stream and keeps its end.
///         There is no owner, no admin key, no lock-up and no fee on staking or unstaking:
///         staked tokens can always be withdrawn, and this contract cannot move it anywhere else.
/// @dev Reward accounting follows the well-known Synthetix StakingRewards model, with three changes:
///      rewards are paid in the native coin, the stream pauses while nobody is staked instead of losing those rewards,
///      and a small top-up cannot push the end of the stream back (in the original, repeated dust top-ups delay what stakers are owed).
contract ElyoraFarm {
    uint256 public constant DURATION = 7 days;
    uint256 private constant PRECISION = 1e30;

    IERC20 public immutable stakingToken;

    uint256 public totalStaked;
    mapping(address => uint256) public balanceOf;

    uint256 public rewardRate;            // HYPE wei per second
    uint256 public periodFinish;          // when the current stream ends
    uint256 public lastUpdate;            // last time rewardPerTokenStored was brought up to date
    uint256 public rewardPerTokenStored;  // scaled by PRECISION
    mapping(address => uint256) public paidPerToken;
    mapping(address => uint256) public rewards;

    uint256 private locked; // 0 or 1 = free, 2 = inside a call

    event Staked(address indexed user, uint256 amount);
    event Withdrawn(address indexed user, uint256 amount);
    event RewardPaid(address indexed user, uint256 amount);
    event RewardAdded(address indexed from, uint256 amount, uint256 rewardRate, uint256 periodFinish);

    error ZeroAmount();
    error TransferFailed();
    error Reentrancy();
    error InsufficientStake();

    modifier nonReentrant() {
        if (locked == 2) revert Reentrancy();
        locked = 2;
        _;
        locked = 1;
    }

    constructor(IERC20 token) {
        stakingToken = token;
    }

    // ---------------- views ----------------

    function lastTimeRewardApplicable() public view returns (uint256) {
        return block.timestamp < periodFinish ? block.timestamp : periodFinish;
    }

    function rewardPerToken() public view returns (uint256) {
        if (totalStaked == 0) return rewardPerTokenStored;
        uint256 t = lastTimeRewardApplicable();
        if (t <= lastUpdate) return rewardPerTokenStored;
        return rewardPerTokenStored + ((t - lastUpdate) * rewardRate * PRECISION) / totalStaked;
    }

    function earned(address account) public view returns (uint256) {
        return rewards[account] + (balanceOf[account] * (rewardPerToken() - paidPerToken[account])) / PRECISION;
    }

    /// @notice HYPE still to be streamed in the current period.
    function rewardLeft() public view returns (uint256) {
        // while nobody is staked the stream is paused: everything after the last update is still to come
        uint256 from = totalStaked == 0 ? lastUpdate : block.timestamp;
        return periodFinish > from ? (periodFinish - from) * rewardRate : 0;
    }

    // ---------------- accounting ----------------

    function _update(address account) internal {
        if (totalStaked == 0) {
            // nobody earns while nobody is staked: the stream is paused, and what was left of it restarts from now
            uint256 remaining = periodFinish > lastUpdate ? periodFinish - lastUpdate : 0;
            if (remaining > 0) periodFinish = block.timestamp + remaining;
            lastUpdate = block.timestamp;
        } else {
            rewardPerTokenStored = rewardPerToken();
            lastUpdate = lastTimeRewardApplicable();
        }
        if (account != address(0)) {
            rewards[account] = earned(account);
            paidPerToken[account] = rewardPerTokenStored;
        }
    }

    // ---------------- staking ----------------

    function stake(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        _update(msg.sender);
        // count what actually arrived, in case the token ever takes a fee on transfer
        uint256 before = stakingToken.balanceOf(address(this));
        if (!stakingToken.transferFrom(msg.sender, address(this), amount)) revert TransferFailed();
        uint256 received = stakingToken.balanceOf(address(this)) - before;
        if (received == 0) revert ZeroAmount();
        totalStaked += received;
        balanceOf[msg.sender] += received;
        emit Staked(msg.sender, received);
    }

    function withdraw(uint256 amount) public nonReentrant {
        if (amount == 0) revert ZeroAmount();
        if (amount > balanceOf[msg.sender]) revert InsufficientStake();
        _update(msg.sender);
        totalStaked -= amount;
        balanceOf[msg.sender] -= amount;
        if (!stakingToken.transfer(msg.sender, amount)) revert TransferFailed();
        emit Withdrawn(msg.sender, amount);
    }

    function claim() public nonReentrant {
        _update(msg.sender);
        uint256 r = rewards[msg.sender];
        if (r == 0) return;
        rewards[msg.sender] = 0;
        (bool ok,) = msg.sender.call{value: r}("");
        if (!ok) revert TransferFailed();
        emit RewardPaid(msg.sender, r);
    }

    /// @notice Withdraw everything and claim rewards in one transaction.
    function exit() external {
        uint256 b = balanceOf[msg.sender];
        if (b > 0) withdraw(b);
        claim();
    }

    // ---------------- rewards ----------------

    /// @notice Add HYPE rewards. A top-up at least as large as what is left starts a new 7-day stream with both;
    ///         a smaller one is added to the current stream, which keeps its end.
    function addRewards() public payable nonReentrant {
        if (msg.value == 0) revert ZeroAmount();
        _update(address(0)); // while nobody is staked this also moves periodFinish so that the paused rest is still ahead
        uint256 left = block.timestamp < periodFinish ? (periodFinish - block.timestamp) * rewardRate : 0;
        if (msg.value >= left) {
            rewardRate = (msg.value + left) / DURATION;
            periodFinish = block.timestamp + DURATION;
        } else {
            // left > msg.value > 0, so periodFinish is still ahead: speed up the current stream instead of making it longer
            rewardRate = (msg.value + left) / (periodFinish - block.timestamp);
        }
        if (rewardRate == 0) revert ZeroAmount();
        lastUpdate = block.timestamp;
        emit RewardAdded(msg.sender, msg.value, rewardRate, periodFinish);
    }

    /// @notice Plain HYPE transfers count as rewards too.
    receive() external payable {
        addRewards();
    }
}
