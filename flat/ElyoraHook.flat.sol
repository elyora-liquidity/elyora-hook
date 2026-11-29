// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

// ElyoraHook, flattened into one file for Remix and explorer verification.
// Source: https://github.com/elyora-liquidity/elyora-hook (src/v4/V4.sol + src/ElyoraHook.sol)
// Compiler: solc 0.8.24, optimizer on (200 runs), viaIR: true, EVM version: shanghai.
// In Remix, pick "ElyoraHook" in the CONTRACT list (the other entries are small helper libraries).
// NOT DEPLOYED. Not audited yet.

// The small part of Uniswap v4-core that the Elyora hook uses, written out so the repository builds with plain solc.
// Layouts and selectors match v4-core (https://github.com/Uniswap/v4-core).

struct PoolKey {
    address currency0; // address(0) = native HYPE
    address currency1;
    uint24 fee;
    int24 tickSpacing;
    address hooks;
}

struct SwapParams {
    bool zeroForOne;
    int256 amountSpecified;
    uint160 sqrtPriceLimitX96;
}

struct ModifyLiquidityParams {
    int24 tickLower;
    int24 tickUpper;
    int256 liquidityDelta;
    bytes32 salt;
}

/// @dev v4 packs two int128 amounts into one int256: amount0 in the upper 128 bits, amount1 in the lower.
type BalanceDelta is int256;

library BalanceDeltaLibrary {
    function amount0(BalanceDelta d) internal pure returns (int128 a) {
        assembly ("memory-safe") { a := sar(128, d) }
    }
    function amount1(BalanceDelta d) internal pure returns (int128 a) {
        assembly ("memory-safe") { a := signextend(15, d) }
    }
}

interface IPoolManager {
    function initialize(PoolKey memory key, uint160 sqrtPriceX96) external returns (int24 tick);
    function unlock(bytes calldata data) external returns (bytes memory);
    function modifyLiquidity(PoolKey memory key, ModifyLiquidityParams memory params, bytes calldata hookData)
        external
        returns (BalanceDelta callerDelta, BalanceDelta feesAccrued);
    function swap(PoolKey memory key, SwapParams memory params, bytes calldata hookData)
        external
        returns (BalanceDelta swapDelta);
    function sync(address currency) external;
    function settle() external payable returns (uint256 paid);
    function take(address currency, address to, uint256 amount) external;
    function extsload(bytes32 slot) external view returns (bytes32 value);
}

interface IERC20Min {
    function transferFrom(address, address, uint256) external returns (bool);
    function transfer(address, uint256) external returns (bool);
}

library PoolIdLib {
    function toId(PoolKey memory key) internal pure returns (bytes32 id) {
        assembly ("memory-safe") { id := keccak256(key, 0xa0) }
    }
}

library V4Constants {
    // LPFeeLibrary
    uint24 internal constant DYNAMIC_FEE_FLAG = 0x800000;
    uint24 internal constant OVERRIDE_FEE_FLAG = 0x400000;
    // StateLibrary: PoolManager keeps `mapping(PoolId => Pool.State) _pools` at slot 6; slot0 is the first word of Pool.State
    bytes32 internal constant POOLS_SLOT = bytes32(uint256(6));
    // TickMath
    int24 internal constant MIN_TICK = -887272;
    int24 internal constant MAX_TICK = 887272;
    uint160 internal constant MIN_SQRT_PRICE = 4295128739;
    uint160 internal constant MAX_SQRT_PRICE = 1461446703485210103287273052203988822378723970342;
}

/// @dev Full-precision a * b / c (512-bit intermediate), rounding down. Standard algorithm (Remco Bloemen, MIT).
library FullMath {
    function mulDiv(uint256 a, uint256 b, uint256 denominator) internal pure returns (uint256 result) {
        unchecked {
            uint256 prod0;
            uint256 prod1;
            assembly ("memory-safe") {
                let mm := mulmod(a, b, not(0))
                prod0 := mul(a, b)
                prod1 := sub(sub(mm, prod0), lt(mm, prod0))
            }
            require(denominator > prod1, "mulDiv");
            if (prod1 == 0) {
                assembly ("memory-safe") { result := div(prod0, denominator) }
                return result;
            }
            uint256 remainder;
            assembly ("memory-safe") {
                remainder := mulmod(a, b, denominator)
                prod1 := sub(prod1, gt(remainder, prod0))
                prod0 := sub(prod0, remainder)
            }
            uint256 twos = denominator & (0 - denominator);
            assembly ("memory-safe") {
                denominator := div(denominator, twos)
                prod0 := div(prod0, twos)
                twos := add(div(sub(0, twos), twos), 1)
            }
            prod0 |= prod1 * twos;
            uint256 inv = (3 * denominator) ^ 2;
            inv *= 2 - denominator * inv;
            inv *= 2 - denominator * inv;
            inv *= 2 - denominator * inv;
            inv *= 2 - denominator * inv;
            inv *= 2 - denominator * inv;
            inv *= 2 - denominator * inv;
            result = prod0 * inv;
        }
    }
}


/// @title Elyora hook
/// @notice Uniswap v4 hook for Elyora Pools on Elysium.
///         1. Fees that follow the market: a base fee per pool, a launch fee that starts high and falls to the base fee,
///            and an extra fee while the price is moving fast. All of it goes to the pool's LPs.
///         2. Limit orders that close themselves: an order sits in one tick range; when a swap pushes the price all the
///            way through it, this hook takes the liquidity out in the same transaction, so the order cannot undo itself.
///            The owner claims the result any time. Elyora's fee is 1% of what the order bought, taken at claim.
/// @dev    The hook never changes swap amounts (no return-delta permissions), it only sets the LP fee. Any router that
///         supports Uniswap v4 dynamic-fee pools can trade through it. Permissions: beforeInitialize (to refuse pools not created
///         through createPool), beforeSwap, afterSwap: the hook address must end in the bits 0x20C0 (mined CREATE2 salt).
///         No owner, no upgrade, no pause. Fee limits are constants.
contract ElyoraHook {
    using BalanceDeltaLibrary for BalanceDelta;
    using PoolIdLib for PoolKey;

    // ---------------- constants ----------------
    IPoolManager public constant POOL_MANAGER = IPoolManager(0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1); // Elysium
    /// @notice Where the 1% limit-order fee goes. Fixed in the code.
    address public constant FEE_TO = 0x710E3b690eBc703A166e4754783C49937F4F4121;
    uint256 public constant ORDER_FEE_BPS = 100; // 1%

    uint24 public constant LAUNCH_FEE = 250_000;     // 25% at the first block of a new pool...
    uint256 public constant LAUNCH_WINDOW = 120;     // ...falling to the base fee over 2 minutes
    uint256 public constant MOVE_WINDOW = 60;        // the "fast move" is measured against the price at most 60 s ago
    uint24 public constant EXTRA_PER_TICK = 10;      // +0.001% fee per tick (0.01%) of price move in that window
    uint24 public constant MAX_EXTRA = 20_000;       // the move adds at most +2%
    uint24 public constant MAX_FEE = 100_000;        // never above 10% after the launch window

    // ---------------- pools ----------------
    struct Pool {
        uint24 baseFee;
        uint40 launchedAt;
        int24 refTick;       // price reference for the fast-move fee
        uint40 refTime;
        int24 tickLowerLast; // last range boundary seen, for filling orders
        bool exists;
    }
    mapping(bytes32 => Pool) public pools;
    mapping(bytes32 => PoolKey) internal keys;

    // ---------------- limit orders ----------------
    struct Epoch {
        bool filled;
        bytes32 poolId;
        int24 tickLower;
        bool zeroForOne;      // true: the order sells currency0 for currency1
        uint128 liquidityTotal;
        uint256 amount0;      // what the epoch holds after it filled (and fees from cancellations)
        uint256 amount1;
        mapping(address => uint128) liquidity;
    }
    uint256 public epochCount;
    mapping(uint256 => Epoch) internal epochs;
    mapping(bytes32 => uint256) public epochAt; // keccak(poolId, tickLower, zeroForOne) => open epoch

    uint256 private locked; // 0 or 1 = free, 2 = inside a call

    event PoolCreated(bytes32 indexed poolId, uint24 baseFee);
    event OrderPlaced(address indexed owner, uint256 indexed epoch, bytes32 indexed poolId, int24 tickLower, bool zeroForOne, uint128 liquidity);
    event OrderFilled(uint256 indexed epoch, uint256 amount0, uint256 amount1);
    event OrderCancelled(address indexed owner, uint256 indexed epoch, uint128 liquidity);
    event OrderClaimed(address indexed owner, uint256 indexed epoch, uint256 amount0, uint256 amount1, uint256 fee);

    error NotPoolManager();
    error NotThisHook();
    error BadPool();
    error BadFee();
    error WrongSide();
    error ZeroLiquidity();
    error NotFilled();
    error AlreadyFilled();
    error NothingToClaim();
    error TransferFailed();
    error Reentrancy();
    error NotEnoughNative();

    modifier onlyPoolManager() {
        if (msg.sender != address(POOL_MANAGER)) revert NotPoolManager();
        _;
    }
    modifier nonReentrant() {
        if (locked == 2) revert Reentrancy();
        locked = 2;
        _;
        locked = 1;
    }

    receive() external payable {} // native HYPE from the PoolManager

    // =====================================================================
    // pool creation
    // =====================================================================

    /// @notice Create an Elyora Pool on this hook. The base fee is one of 0.05%, 0.3%, 1%, 2% or 5%.
    function createPool(PoolKey calldata key, uint160 sqrtPriceX96, uint24 baseFee) external returns (int24 tick) {
        if (key.hooks != address(this) || key.fee != V4Constants.DYNAMIC_FEE_FLAG) revert BadPool();
        if (baseFee != 500 && baseFee != 3000 && baseFee != 10_000 && baseFee != 20_000 && baseFee != 50_000) revert BadFee();
        tick = POOL_MANAGER.initialize(key, sqrtPriceX96);
        // v4 does not call a hook's own callbacks when the hook is the caller, so the pool is recorded here
        bytes32 id = key.toId();
        pools[id] = Pool({baseFee: baseFee, launchedAt: uint40(block.timestamp), refTick: tick,
            refTime: uint40(block.timestamp), tickLowerLast: _floor(tick, key.tickSpacing), exists: true});
        keys[id] = key;
        emit PoolCreated(id, baseFee);
    }

    /// @dev Called by the PoolManager when anyone else tries to create a pool on this hook: refused, so every pool on
    ///      this hook went through createPool and has its fee settings. (The hook's own initialize skips this call.)
    function beforeInitialize(address, PoolKey calldata, uint160) external view onlyPoolManager returns (bytes4) {
        revert NotThisHook();
    }

    // =====================================================================
    // fees
    // =====================================================================

    /// @notice The LP fee a swap would pay right now, in hundredths of a basis point (10_000 = 1%).
    function currentFee(bytes32 poolId) public view returns (uint24) {
        Pool memory p = pools[poolId];
        (, int24 tick) = _slot0(poolId);
        return _fee(p, tick);
    }

    function _fee(Pool memory p, int24 tick) internal view returns (uint24 fee) {
        // fast-move part: how far the price is from where it was at most MOVE_WINDOW seconds ago
        int24 ref = block.timestamp >= p.refTime + MOVE_WINDOW ? tick : p.refTick;
        uint256 move = tick >= ref ? uint256(int256(tick - ref)) : uint256(int256(ref - tick));
        uint256 extra = move * EXTRA_PER_TICK;
        if (extra > MAX_EXTRA) extra = MAX_EXTRA;
        fee = uint24(p.baseFee + extra);
        if (fee > MAX_FEE) fee = MAX_FEE;
        // launch part: starts at LAUNCH_FEE and falls in a straight line to the normal fee
        uint256 age = block.timestamp - p.launchedAt;
        if (age < LAUNCH_WINDOW && LAUNCH_FEE > fee) {
            fee = uint24(fee + (uint256(LAUNCH_FEE - fee) * (LAUNCH_WINDOW - age)) / LAUNCH_WINDOW);
        }
    }

    function beforeSwap(address, PoolKey calldata key, SwapParams calldata, bytes calldata)
        external
        onlyPoolManager
        returns (bytes4, int256, uint24)
    {
        bytes32 id = key.toId();
        Pool storage p = pools[id];
        (, int24 tick) = _slot0(id);
        if (block.timestamp >= p.refTime + MOVE_WINDOW) { p.refTick = tick; p.refTime = uint40(block.timestamp); }
        uint24 fee = _fee(p, tick);
        return (this.beforeSwap.selector, 0, fee | V4Constants.OVERRIDE_FEE_FLAG);
    }

    // =====================================================================
    // limit orders: filling
    // =====================================================================

    function afterSwap(address, PoolKey calldata key, SwapParams calldata params, BalanceDelta, bytes calldata)
        external
        onlyPoolManager
        returns (bytes4, int128)
    {
        bytes32 id = key.toId();
        Pool storage p = pools[id];
        (, int24 tick) = _slot0(id);
        int24 ts = key.tickSpacing;
        int24 now_ = _floor(tick, ts);
        int24 last = p.tickLowerLast;
        // ranges the price moved all the way through: they now hold only what their orders were buying.
        // A swap that sells currency0 pushes the price down and fills orders that sell currency1, and the other way round.
        bool fillSide = !params.zeroForOne;
        int24 lower;
        int24 upper;
        if (now_ < last) { lower = now_ + ts; upper = last; }
        else { lower = last; upper = now_ - ts; }
        for (int24 t = lower; t <= upper; t += ts) {
            uint256 e = epochAt[_slot(id, t, fillSide)];
            if (e != 0) _fill(key, id, e, t, fillSide);
        }
        p.tickLowerLast = now_;
        return (this.afterSwap.selector, 0);
    }

    function _fill(PoolKey calldata key, bytes32 id, uint256 e, int24 tickLower, bool zeroForOne) internal {
        Epoch storage ep = epochs[e];
        epochAt[_slot(id, tickLower, zeroForOne)] = 0; // new orders at this range start a new epoch
        ep.filled = true;
        (BalanceDelta d,) = POOL_MANAGER.modifyLiquidity(key,
            ModifyLiquidityParams({tickLower: tickLower, tickUpper: tickLower + key.tickSpacing,
                liquidityDelta: -int256(uint256(ep.liquidityTotal)), salt: bytes32(0)}), "");
        uint256 a0 = _pos(d.amount0());
        uint256 a1 = _pos(d.amount1());
        if (a0 > 0) POOL_MANAGER.take(key.currency0, address(this), a0);
        if (a1 > 0) POOL_MANAGER.take(key.currency1, address(this), a1);
        ep.amount0 += a0;
        ep.amount1 += a1;
        emit OrderFilled(e, ep.amount0, ep.amount1);
    }

    // =====================================================================
    // limit orders: user actions
    // =====================================================================

    /// @notice Place a limit order: one tick range [tickLower, tickLower + tickSpacing] that holds only what you sell.
    /// @param zeroForOne true to sell currency0 (the range must sit above the price), false to sell currency1 (below it).
    /// @dev Send HYPE as value when selling native HYPE (any extra is refunded); approve this hook for an ERC20.
    function place(PoolKey calldata key, int24 tickLower, bool zeroForOne, uint128 liquidity)
        external
        payable
        nonReentrant
        returns (uint256 e)
    {
        bytes32 id = key.toId();
        if (!pools[id].exists) revert BadPool();
        if (liquidity == 0) revert ZeroLiquidity();
        if (tickLower % key.tickSpacing != 0) revert WrongSide();
        (, int24 tick) = _slot0(id);
        if (zeroForOne ? tickLower <= tick : tickLower + key.tickSpacing > tick) revert WrongSide();

        bytes32 s = _slot(id, tickLower, zeroForOne);
        e = epochAt[s];
        if (e == 0) {
            e = ++epochCount;
            epochAt[s] = e;
            Epoch storage n = epochs[e];
            n.poolId = id; n.tickLower = tickLower; n.zeroForOne = zeroForOne;
        }
        Epoch storage ep = epochs[e];
        ep.liquidityTotal += liquidity;
        ep.liquidity[msg.sender] += liquidity;

        bytes memory r = POOL_MANAGER.unlock(abi.encode(uint8(0), msg.sender, key, tickLower, int256(uint256(liquidity)), msg.value));
        uint256 nativeUsed = abi.decode(r, (uint256));
        _sendNative(msg.sender, msg.value - nativeUsed); // refund what the range did not need
        emit OrderPlaced(msg.sender, e, id, tickLower, zeroForOne, liquidity);
    }

    /// @notice Cancel an order that has not filled. You get back what it holds now; fees it earned stay with the
    ///         others in the same range (or come to you if you are the last one). 1% of any part it already bought goes to Elyora.
    function cancel(uint256 e) external nonReentrant {
        Epoch storage ep = epochs[e];
        if (ep.filled) revert AlreadyFilled();
        uint128 l = ep.liquidity[msg.sender];
        if (l == 0) revert ZeroLiquidity();
        PoolKey memory key = keys[ep.poolId];
        ep.liquidity[msg.sender] = 0;
        ep.liquidityTotal -= l;
        bytes memory r = POOL_MANAGER.unlock(abi.encode(uint8(1), msg.sender, key, ep.tickLower, -int256(uint256(l)), uint256(0)));
        (uint256 p0, uint256 p1, uint256 f0, uint256 f1) = abi.decode(r, (uint256, uint256, uint256, uint256));
        ep.amount0 += f0;
        ep.amount1 += f1;
        if (ep.liquidityTotal == 0) { // last one out takes the fees kept for the range
            p0 += ep.amount0; p1 += ep.amount1; ep.amount0 = 0; ep.amount1 = 0;
            epochAt[_slot(ep.poolId, ep.tickLower, ep.zeroForOne)] = 0;
        }
        _payOut(key, ep.zeroForOne, msg.sender, p0, p1, e, true);
        emit OrderCancelled(msg.sender, e, l);
    }

    /// @notice Claim a filled order: your share of what the range holds, minus 1% of the side it bought.
    function claim(uint256 e) external nonReentrant {
        Epoch storage ep = epochs[e];
        if (!ep.filled) revert NotFilled();
        uint128 l = ep.liquidity[msg.sender];
        if (l == 0) revert NothingToClaim();
        uint256 a0 = (ep.amount0 * l) / ep.liquidityTotal;
        uint256 a1 = (ep.amount1 * l) / ep.liquidityTotal;
        ep.amount0 -= a0;
        ep.amount1 -= a1;
        ep.liquidityTotal -= l;
        ep.liquidity[msg.sender] = 0;
        _payOut(keys[ep.poolId], ep.zeroForOne, msg.sender, a0, a1, e, false);
    }

    function _payOut(PoolKey memory key, bool zeroForOne, address to, uint256 a0, uint256 a1, uint256 e, bool cancelled) internal {
        // the side the order was buying: currency1 when it sold currency0, and the other way round
        uint256 fee;
        if (zeroForOne) { fee = (a1 * ORDER_FEE_BPS) / 10_000; a1 -= fee; _send(key.currency1, FEE_TO, fee); }
        else { fee = (a0 * ORDER_FEE_BPS) / 10_000; a0 -= fee; _send(key.currency0, FEE_TO, fee); }
        _send(key.currency0, to, a0);
        _send(key.currency1, to, a1);
        if (!cancelled) emit OrderClaimed(to, e, a0, a1, fee);
    }

    // =====================================================================
    // PoolManager callback
    // =====================================================================

    function unlockCallback(bytes calldata data) external onlyPoolManager returns (bytes memory) {
        (uint8 op, address user, PoolKey memory key, int24 tickLower, int256 liq, uint256 nativeBudget) =
            abi.decode(data, (uint8, address, PoolKey, int24, int256, uint256));
        (BalanceDelta d, BalanceDelta fees) = POOL_MANAGER.modifyLiquidity(key,
            ModifyLiquidityParams({tickLower: tickLower, tickUpper: tickLower + key.tickSpacing, liquidityDelta: liq, salt: bytes32(0)}), "");
        if (op == 0) {
            // place: the user pays what the range needs. Native HYPE only ever comes from this call's msg.value,
            // never from HYPE the hook holds for other orders.
            uint256 n0 = _neg(d.amount0());
            uint256 n1 = _neg(d.amount1());
            uint256 nativeUsed = key.currency0 == address(0) ? n0 : 0;
            if (nativeUsed > nativeBudget) revert NotEnoughNative();
            _settle(key.currency0, user, n0);
            _settle(key.currency1, user, n1);
            return abi.encode(nativeUsed);
        }
        // cancel: everything comes to the hook; split it into the user's principal and the range's fees
        uint256 t0 = _pos(d.amount0());
        uint256 t1 = _pos(d.amount1());
        if (t0 > 0) POOL_MANAGER.take(key.currency0, address(this), t0);
        if (t1 > 0) POOL_MANAGER.take(key.currency1, address(this), t1);
        uint256 f0 = _pos(fees.amount0());
        uint256 f1 = _pos(fees.amount1());
        if (f0 > t0) f0 = t0;
        if (f1 > t1) f1 = t1;
        return abi.encode(t0 - f0, t1 - f1, f0, f1);
    }

    function _settle(address currency, address from, uint256 amount) internal {
        if (amount == 0) return;
        if (currency == address(0)) {
            POOL_MANAGER.settle{value: amount}();
        } else {
            POOL_MANAGER.sync(currency);
            if (!IERC20Min(currency).transferFrom(from, address(POOL_MANAGER), amount)) revert TransferFailed();
            POOL_MANAGER.settle();
        }
    }

    // =====================================================================
    // helpers
    // =====================================================================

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

    function _slot0(bytes32 id) internal view returns (uint160 sqrtPriceX96, int24 tick) {
        bytes32 v = POOL_MANAGER.extsload(keccak256(abi.encode(id, V4Constants.POOLS_SLOT)));
        sqrtPriceX96 = uint160(uint256(v));
        tick = int24(int256(uint256(v) >> 160));
    }

    function _slot(bytes32 id, int24 tickLower, bool zeroForOne) internal pure returns (bytes32) {
        return keccak256(abi.encode(id, tickLower, zeroForOne));
    }

    function _floor(int24 tick, int24 ts) internal pure returns (int24 f) {
        f = (tick / ts) * ts;
        if (tick < 0 && tick % ts != 0) f -= ts;
    }

    function _pos(int128 a) internal pure returns (uint256) {
        return a > 0 ? uint256(uint128(a)) : 0;
    }

    function _neg(int128 a) internal pure returns (uint256) {
        return a < 0 ? uint256(uint128(-a)) : 0;
    }

    // ---------------- views for the app ----------------

    function epochInfo(uint256 e)
        external
        view
        returns (bool filled, bytes32 poolId, int24 tickLower, bool zeroForOne, uint128 liquidityTotal, uint256 amount0, uint256 amount1)
    {
        Epoch storage ep = epochs[e];
        return (ep.filled, ep.poolId, ep.tickLower, ep.zeroForOne, ep.liquidityTotal, ep.amount0, ep.amount1);
    }

    function liquidityOf(uint256 e, address owner) external view returns (uint128) {
        return epochs[e].liquidity[owner];
    }

    function poolKey(bytes32 id) external view returns (PoolKey memory) {
        return keys[id];
    }
}
