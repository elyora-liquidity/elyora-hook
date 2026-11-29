// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {PoolKey, ModifyLiquidityParams, BalanceDelta, BalanceDeltaLibrary, IPoolManager, IERC20Min, PoolIdLib,
    V4Constants} from "./v4/V4.sol";

/// @title Elyora Orders
/// @notice Limit orders on any Uniswap v4 pool, including Montra pools. An order is one tick range that holds only
///         what you sell. As the price trades through it, it converts and earns the pool's fees. Once the price has
///         moved all the way through, anyone (the Elyora bot, or you) can settle it: the liquidity comes out of the pool,
///         so the order cannot undo itself. Then you claim it. Elyora's fee is 1% of what the order bought.
/// @dev    Every order is its own position (salt = order id), so orders never share funds.
///         Only the order's owner can cancel or claim it. Settling only moves the order's liquidity out of the pool
///         into this contract under the same order. No owner, admin, pause or upgrade. Protocol fees are booked per
///         currency and can only be sent to FEE_TO.
contract ElyoraOrders {
    using BalanceDeltaLibrary for BalanceDelta;
    using PoolIdLib for PoolKey;

    IPoolManager public constant POOL_MANAGER = IPoolManager(0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1); // Elysium
    address public constant FEE_TO = 0x710E3b690eBc703A166e4754783C49937F4F4121;
    uint256 public constant FEE_BPS = 100; // 1% of what the order bought

    struct Order {
        address owner;
        bool zeroForOne;   // true: sells currency0 for currency1
        bool settled;      // liquidity taken out of the pool after the price crossed it
        bool closed;       // claimed or cancelled
        int24 tickLower;
        uint128 liquidity;
        uint256 amount0;   // held by this contract after settling
        uint256 amount1;
        PoolKey key;
    }

    uint256 public orderCount;
    mapping(uint256 => Order) internal orders;
    mapping(address => uint256) public protocolOwed; // currency => fees booked for FEE_TO

    uint256 private locked;

    event Placed(uint256 indexed id, address indexed owner, bytes32 indexed poolId, int24 tickLower, bool zeroForOne, uint128 liquidity, uint256 amountIn);
    event Settled(uint256 indexed id, uint256 amount0, uint256 amount1);
    event Claimed(uint256 indexed id, address indexed owner, uint256 amount0, uint256 amount1, uint256 fee);
    event Cancelled(uint256 indexed id, address indexed owner, uint256 amount0, uint256 amount1, uint256 fee);
    event ProtocolFeesClaimed(address indexed currency, uint256 amount);

    error Reentrancy();
    error NotPoolManager();
    error NotOwner();
    error WrongSide();
    error ZeroLiquidity();
    error NotCrossed();
    error AlreadySettled();
    error NotSettled();
    error Closed();
    error NotEnoughNative();
    error TransferFailed();

    modifier nonReentrant() {
        if (locked == 2) revert Reentrancy();
        locked = 2;
        _;
        locked = 1;
    }

    receive() external payable {} // native HYPE from the PoolManager

    // =====================================================================
    // user actions
    // =====================================================================

    /// @notice Place an order in [tickLower, tickLower + tickSpacing].
    /// @param zeroForOne true to sell currency0 (the range must be above the price), false to sell currency1 (below it)
    /// @dev Selling native HYPE: send it as value, the rest is refunded. Selling a token: approve this contract first.
    function place(PoolKey calldata key, int24 tickLower, bool zeroForOne, uint128 liquidity)
        external
        payable
        nonReentrant
        returns (uint256 id)
    {
        if (liquidity == 0) revert ZeroLiquidity();
        if (tickLower % key.tickSpacing != 0) revert WrongSide();
        int24 tick = _tick(key.toId());
        if (zeroForOne ? tickLower <= tick : tickLower + key.tickSpacing > tick) revert WrongSide();

        id = ++orderCount;
        Order storage o = orders[id];
        o.owner = msg.sender;
        o.zeroForOne = zeroForOne;
        o.tickLower = tickLower;
        o.liquidity = liquidity;
        o.key = key;

        bytes memory r = POOL_MANAGER.unlock(abi.encode(uint8(0), id, msg.sender, msg.value));
        (uint256 paid, uint256 nativeUsed) = abi.decode(r, (uint256, uint256));
        _sendNative(msg.sender, msg.value - nativeUsed);
        emit Placed(id, msg.sender, key.toId(), tickLower, zeroForOne, liquidity, paid);
    }

    /// @notice Take a fully crossed order out of the pool. Anyone can call it; the result stays with the order.
    function settle(uint256 id) public nonReentrant {
        Order storage o = orders[id];
        if (o.owner == address(0) || o.closed) revert Closed();
        if (o.settled) revert AlreadySettled();
        if (!crossed(id)) revert NotCrossed();
        POOL_MANAGER.unlock(abi.encode(uint8(1), id, address(0), uint256(0)));
    }

    /// @notice Settle many orders in one transaction; orders that are not ready are skipped.
    function settleMany(uint256[] calldata ids) external {
        for (uint256 i; i < ids.length; ++i) {
            Order storage o = orders[ids[i]];
            if (o.owner != address(0) && !o.closed && !o.settled && crossed(ids[i])) settle(ids[i]);
        }
    }

    /// @notice Claim a settled order: everything it holds, minus 1% of what it bought.
    function claim(uint256 id) external nonReentrant {
        Order storage o = orders[id];
        if (o.owner != msg.sender) revert NotOwner();
        if (o.closed) revert Closed();
        if (!o.settled) revert NotSettled();
        o.closed = true;
        (uint256 a0, uint256 a1, uint256 fee) = _payOut(o, o.amount0, o.amount1);
        o.amount0 = 0;
        o.amount1 = 0;
        emit Claimed(id, msg.sender, a0, a1, fee);
    }

    /// @notice Cancel an order that has not been settled. You get what it holds now; 1% of any part it already
    ///         bought goes to Elyora, nothing if it bought nothing.
    function cancel(uint256 id) external nonReentrant {
        Order storage o = orders[id];
        if (o.owner != msg.sender) revert NotOwner();
        if (o.closed) revert Closed();
        if (o.settled) revert AlreadySettled(); // a settled order is claimed instead
        o.closed = true;
        bytes memory r = POOL_MANAGER.unlock(abi.encode(uint8(2), id, address(0), uint256(0)));
        (uint256 got0, uint256 got1) = abi.decode(r, (uint256, uint256));
        (uint256 a0, uint256 a1, uint256 fee) = _payOut(o, got0, got1);
        emit Cancelled(id, msg.sender, a0, a1, fee);
    }

    /// @notice Send the protocol fees booked in one currency to FEE_TO. Anyone can call it.
    function claimProtocolFees(address currency) external nonReentrant {
        uint256 a = protocolOwed[currency];
        protocolOwed[currency] = 0;
        _send(currency, FEE_TO, a);
        emit ProtocolFeesClaimed(currency, a);
    }

    // =====================================================================
    // views
    // =====================================================================

    /// @notice True when the price has moved all the way through the order's range.
    function crossed(uint256 id) public view returns (bool) {
        Order storage o = orders[id];
        int24 tick = _tick(o.key.toId());
        return o.zeroForOne ? tick >= o.tickLower + o.key.tickSpacing : tick < o.tickLower;
    }

    function getOrder(uint256 id)
        external
        view
        returns (address owner, bool zeroForOne, bool settled, bool closed, int24 tickLower, uint128 liquidity,
            uint256 amount0, uint256 amount1, PoolKey memory key)
    {
        Order storage o = orders[id];
        return (o.owner, o.zeroForOne, o.settled, o.closed, o.tickLower, o.liquidity, o.amount0, o.amount1, o.key);
    }

    // =====================================================================
    // inside the PoolManager lock
    // =====================================================================

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(POOL_MANAGER)) revert NotPoolManager();
        (uint8 op, uint256 id, address user, uint256 nativeBudget) = abi.decode(data, (uint8, uint256, address, uint256));
        Order storage o = orders[id];
        PoolKey memory key = o.key;
        int256 delta = op == 0 ? int256(uint256(o.liquidity)) : -int256(uint256(o.liquidity));
        (BalanceDelta d,) = POOL_MANAGER.modifyLiquidity(key,
            ModifyLiquidityParams({tickLower: o.tickLower, tickUpper: o.tickLower + key.tickSpacing,
                liquidityDelta: delta, salt: bytes32(id)}), "");

        if (op == 0) {
            // place: the user pays the range. Native HYPE only from this call's msg.value.
            uint256 n0 = _neg(d.amount0());
            uint256 n1 = _neg(d.amount1());
            uint256 nativeUsed = (key.currency0 == address(0) ? n0 : 0);
            if (nativeUsed > nativeBudget) revert NotEnoughNative();
            _payFrom(key.currency0, user, n0);
            _payFrom(key.currency1, user, n1);
            return abi.encode(n0 + n1, nativeUsed);
        }
        // settle or cancel: everything the position holds (principal and fees) comes to this contract
        uint256 a0 = _pos(d.amount0());
        uint256 a1 = _pos(d.amount1());
        if (a0 > 0) POOL_MANAGER.take(key.currency0, address(this), a0);
        if (a1 > 0) POOL_MANAGER.take(key.currency1, address(this), a1);
        if (op == 1) {
            o.settled = true;
            o.amount0 = a0;
            o.amount1 = a1;
            emit Settled(id, a0, a1);
        }
        return abi.encode(a0, a1);
    }

    // =====================================================================
    // helpers
    // =====================================================================

    function _payOut(Order storage o, uint256 a0, uint256 a1) internal returns (uint256, uint256, uint256 fee) {
        // the side the order was buying: currency1 when it sold currency0, and the other way round
        if (o.zeroForOne) { fee = (a1 * FEE_BPS) / 10_000; a1 -= fee; protocolOwed[o.key.currency1] += fee; }
        else { fee = (a0 * FEE_BPS) / 10_000; a0 -= fee; protocolOwed[o.key.currency0] += fee; }
        _send(o.key.currency0, o.owner, a0);
        _send(o.key.currency1, o.owner, a1);
        return (a0, a1, fee);
    }

    function _payFrom(address currency, address from, uint256 amount) internal {
        if (amount == 0) return;
        if (currency == address(0)) {
            POOL_MANAGER.settle{value: amount}();
        } else {
            POOL_MANAGER.sync(currency);
            if (!IERC20Min(currency).transferFrom(from, address(POOL_MANAGER), amount)) revert TransferFailed();
            POOL_MANAGER.settle();
        }
    }

    function _send(address currency, address to, uint256 amount) internal {
        if (amount == 0) return;
        if (currency == address(0)) _sendNative(to, amount);
        else if (!IERC20Min(currency).transfer(to, amount)) revert TransferFailed();
    }

    function _sendNative(address to, uint256 amount) internal {
        if (amount == 0) return;
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert TransferFailed();
    }

    function _tick(bytes32 poolId) internal view returns (int24) {
        bytes32 v = POOL_MANAGER.extsload(keccak256(abi.encode(poolId, V4Constants.POOLS_SLOT)));
        return int24(int256(uint256(v) >> 160));
    }

    function _pos(int128 a) internal pure returns (uint256) {
        return a > 0 ? uint256(uint128(a)) : 0;
    }

    function _neg(int128 a) internal pure returns (uint256) {
        return a < 0 ? uint256(uint128(-a)) : 0;
    }
}
