// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

// ElyoraHook, flattened into one file for Remix and explorer verification.
// Source: https://github.com/elyora-liquidity/elyora-hook (src/v4/V4.sol + src/ElyoraHook.sol)
// Compiler: solc 0.8.24, optimizer on (200 runs), viaIR: true, EVM version: shanghai.
// In Remix, pick "ElyoraHook" in the CONTRACT list (the other entries are small helper libraries).
// Fixes after review by HEY Research Lab (GHSA-h542-v2v4-r3fj): fees per order, bitmap of order ranges. NOT DEPLOYED.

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
///            Trading fees a range earns while it is open are tracked per order, so each order gets the fees earned
///            while it was in the range, no more and no less.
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
        uint256 amount0;      // principal the epoch holds after it filled (trading fees are tracked separately)
        uint256 amount1;
        uint256 feePerLiq0;   // trading fees earned per unit of liquidity, scaled by FEE_P
        uint256 feePerLiq1;
        uint256 feeHeld0;     // trading fees the hook holds for this epoch and has not paid out yet
        uint256 feeHeld1;
        mapping(address => uint128) liquidity;
        mapping(address => uint256) feeDebt0;
        mapping(address => uint256) feeDebt1;
        mapping(address => uint256) feeOwed0;
        mapping(address => uint256) feeOwed1;
    }
    uint256 private constant FEE_P = 1e36;
    uint256 public epochCount;
    mapping(uint256 => Epoch) internal epochs;
    mapping(bytes32 => uint256) public epochAt; // keccak(poolId, tickLower, zeroForOne) => open epoch
    /// @dev Ranges that hold an open epoch, per pool and side, as a bitmap of compressed ticks (tickLower / tickSpacing),
    ///      256 ranges per word, so afterSwap only visits ranges that hold orders.
    mapping(bytes32 => mapping(bool => mapping(int16 => uint256))) internal orderBits;
    /// @notice Smallest tick spacing a pool on this hook can use, which bounds the bitmap words a swap reads.
    int24 public constant MIN_TICK_SPACING = 10;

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
        if (key.hooks != address(this) || key.fee != V4Constants.DYNAMIC_FEE_FLAG || key.tickSpacing < MIN_TICK_SPACING) revert BadPool();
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
        if (lower <= upper) _fillRanges(key, id, lower / ts, upper / ts, fillSide);
        p.tickLowerLast = now_;
        return (this.afterSwap.selector, 0);
    }

    /// @dev Fill every open epoch on this side whose range lies in compressed ticks [cLo, cHi]: walk the bitmap word by
    ///      word and visit only the set bits.
    function _fillRanges(PoolKey calldata key, bytes32 id, int24 cLo, int24 cHi, bool side) internal {
        int24 ts = key.tickSpacing;
        for (int16 w = int16(cLo >> 8); w <= int16(cHi >> 8); ++w) {
            uint256 bits = orderBits[id][side][w];
            if (bits == 0) { if (w == type(int16).max) break; continue; }
            int24 base = int24(w) * 256;
            for (uint256 b = bits; b != 0; b &= b - 1) {
                int24 c = base + int24(uint24(_lsb(b)));
                if (c < cLo || c > cHi) continue;
                int24 t = c * ts;
                uint256 e = epochAt[_slot(id, t, side)];
                if (e != 0) _fill(key, id, e, t, side);
            }
            if (w == type(int16).max) break;
        }
    }

    function _fill(PoolKey calldata key, bytes32 id, uint256 e, int24 tickLower, bool zeroForOne) internal {
        Epoch storage ep = epochs[e];
        _close(id, tickLower, zeroForOne); // new orders at this range start a new epoch
        ep.filled = true;
        (BalanceDelta d, BalanceDelta fees) = POOL_MANAGER.modifyLiquidity(key,
            ModifyLiquidityParams({tickLower: tickLower, tickUpper: tickLower + key.tickSpacing,
                liquidityDelta: -int256(uint256(ep.liquidityTotal)), salt: bytes32(0)}), "");
        uint256 a0 = _pos(d.amount0());
        uint256 a1 = _pos(d.amount1());
        if (a0 > 0) POOL_MANAGER.take(key.currency0, address(this), a0);
        if (a1 > 0) POOL_MANAGER.take(key.currency1, address(this), a1);
        (uint256 f0, uint256 f1) = _feesWithin(fees, a0, a1);
        _bookFees(ep, f0, f1);
        ep.amount0 += a0 - f0;
        ep.amount1 += a1 - f1;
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
            _setBit(id, tickLower / key.tickSpacing, zeroForOne, true);
        }

        // adding to the range's position also returns the fees it earned since its last change: they belong to the
        // orders already in the epoch, so they are booked for them before this order's liquidity counts
        bytes memory r = POOL_MANAGER.unlock(abi.encode(uint8(0), msg.sender, key, tickLower, int256(uint256(liquidity)), msg.value));
        (uint256 nativeUsed, uint256 f0, uint256 f1) = abi.decode(r, (uint256, uint256, uint256));
        Epoch storage ep = epochs[e];
        _bookFees(ep, f0, f1);
        _accrue(ep, msg.sender);
        ep.liquidityTotal += liquidity;
        ep.liquidity[msg.sender] += liquidity;
        _sendNative(msg.sender, msg.value - nativeUsed); // refund what the range did not need
        emit OrderPlaced(msg.sender, e, id, tickLower, zeroForOne, liquidity);
    }

    /// @notice Cancel an order that has not filled. You get back what it holds now plus the trading fees it earned.
    ///         1% of any part it already bought goes to Elyora.
    function cancel(uint256 e) external nonReentrant {
        Epoch storage ep = epochs[e];
        if (ep.filled) revert AlreadyFilled();
        uint128 l = ep.liquidity[msg.sender];
        if (l == 0) revert ZeroLiquidity();
        PoolKey memory key = keys[ep.poolId];
        bytes memory r = POOL_MANAGER.unlock(abi.encode(uint8(1), msg.sender, key, ep.tickLower, -int256(uint256(l)), uint256(0)));
        (uint256 p0, uint256 p1, uint256 f0, uint256 f1) = abi.decode(r, (uint256, uint256, uint256, uint256));
        _bookFees(ep, f0, f1);          // fees of the whole range up to now, shared by everyone still in it
        _accrue(ep, msg.sender);
        ep.liquidity[msg.sender] = 0;
        ep.liquidityTotal -= l;
        (uint256 g0, uint256 g1) = _takeFees(ep, msg.sender);
        p0 += g0; p1 += g1;
        if (ep.liquidityTotal == 0) { // last one out: rounding dust of the fees goes with it, the range is free again
            p0 += ep.feeHeld0; p1 += ep.feeHeld1; ep.feeHeld0 = 0; ep.feeHeld1 = 0;
            _close(ep.poolId, ep.tickLower, ep.zeroForOne);
        }
        _payOut(key, ep.zeroForOne, msg.sender, p0, p1, e, true);
        emit OrderCancelled(msg.sender, e, l);
    }

    /// @notice Claim a filled order: your share of what the range bought, the trading fees your order earned, minus 1%
    ///         of the side it bought.
    function claim(uint256 e) external nonReentrant {
        Epoch storage ep = epochs[e];
        if (!ep.filled) revert NotFilled();
        uint128 l = ep.liquidity[msg.sender];
        if (l == 0) revert NothingToClaim();
        _accrue(ep, msg.sender);
        uint256 a0 = (ep.amount0 * l) / ep.liquidityTotal;
        uint256 a1 = (ep.amount1 * l) / ep.liquidityTotal;
        ep.amount0 -= a0;
        ep.amount1 -= a1;
        ep.liquidityTotal -= l;
        ep.liquidity[msg.sender] = 0;
        (uint256 g0, uint256 g1) = _takeFees(ep, msg.sender);
        a0 += g0; a1 += g1;
        if (ep.liquidityTotal == 0) { a0 += ep.feeHeld0; a1 += ep.feeHeld1; ep.feeHeld0 = 0; ep.feeHeld1 = 0; }
        _payOut(keys[ep.poolId], ep.zeroForOne, msg.sender, a0, a1, e, false);
    }

    // ---------------- fee bookkeeping per order ----------------

    function _bookFees(Epoch storage ep, uint256 f0, uint256 f1) internal {
        if (f0 == 0 && f1 == 0) return;
        ep.feeHeld0 += f0;
        ep.feeHeld1 += f1;
        if (ep.liquidityTotal == 0) return; // nobody to credit: stays in feeHeld for the last one out
        ep.feePerLiq0 += (f0 * FEE_P) / ep.liquidityTotal;
        ep.feePerLiq1 += (f1 * FEE_P) / ep.liquidityTotal;
    }

    function _accrue(Epoch storage ep, address user) internal {
        uint256 l = ep.liquidity[user];
        if (l > 0) {
            ep.feeOwed0[user] += (l * (ep.feePerLiq0 - ep.feeDebt0[user])) / FEE_P;
            ep.feeOwed1[user] += (l * (ep.feePerLiq1 - ep.feeDebt1[user])) / FEE_P;
        }
        ep.feeDebt0[user] = ep.feePerLiq0;
        ep.feeDebt1[user] = ep.feePerLiq1;
    }

    function _takeFees(Epoch storage ep, address user) internal returns (uint256 g0, uint256 g1) {
        g0 = ep.feeOwed0[user];
        g1 = ep.feeOwed1[user];
        if (g0 > ep.feeHeld0) g0 = ep.feeHeld0; // never more than the epoch holds (rounding)
        if (g1 > ep.feeHeld1) g1 = ep.feeHeld1;
        ep.feeOwed0[user] = 0;
        ep.feeOwed1[user] = 0;
        ep.feeHeld0 -= g0;
        ep.feeHeld1 -= g1;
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
        // v4 returns principal plus the fees the range position earned since its last change: split them
        uint256 t0 = _pos(d.amount0());
        uint256 t1 = _pos(d.amount1());
        if (op == 0) {
            // place: the user pays the principal only. The fees are taken by the hook and booked for the epoch's orders.
            // Native HYPE only ever comes from this call's msg.value, never from HYPE the hook holds for other orders.
            uint256 n0 = _neg(d.amount0() - fees.amount0());
            uint256 n1 = _neg(d.amount1() - fees.amount1());
            uint256 nativeUsed = key.currency0 == address(0) ? n0 : 0;
            if (nativeUsed > nativeBudget) revert NotEnoughNative();
            _settle(key.currency0, user, n0);
            _settle(key.currency1, user, n1);
            uint256 g0 = _pos(fees.amount0());
            uint256 g1 = _pos(fees.amount1());
            if (g0 > 0) POOL_MANAGER.take(key.currency0, address(this), g0);
            if (g1 > 0) POOL_MANAGER.take(key.currency1, address(this), g1);
            return abi.encode(nativeUsed, g0, g1);
        }
        // cancel: everything comes to the hook; split it into the user's principal and the range's fees
        if (t0 > 0) POOL_MANAGER.take(key.currency0, address(this), t0);
        if (t1 > 0) POOL_MANAGER.take(key.currency1, address(this), t1);
        (uint256 f0, uint256 f1) = _feesWithin(fees, t0, t1);
        return abi.encode(t0 - f0, t1 - f1, f0, f1);
    }

    /// @dev The fee part of a removal, never more than what was actually received.
    function _feesWithin(BalanceDelta fees, uint256 t0, uint256 t1) internal pure returns (uint256 f0, uint256 f1) {
        f0 = _pos(fees.amount0());
        f1 = _pos(fees.amount1());
        if (f0 > t0) f0 = t0;
        if (f1 > t1) f1 = t1;
    }

    // ---------------- range bitmap ----------------

    function _close(bytes32 id, int24 tickLower, bool zeroForOne) internal {
        epochAt[_slot(id, tickLower, zeroForOne)] = 0;
        _setBit(id, tickLower / keys[id].tickSpacing, zeroForOne, false);
    }

    function _setBit(bytes32 id, int24 c, bool side, bool on) internal {
        int16 w = int16(c >> 8);
        uint256 m = uint256(1) << (uint24(c) & 0xff);
        if (on) orderBits[id][side][w] |= m;
        else orderBits[id][side][w] &= ~m;
    }

    /// @dev Index of the lowest set bit of a non-zero word.
    function _lsb(uint256 x) internal pure returns (uint8 r) {
        r = 255;
        if (x & type(uint128).max > 0) { r -= 128; } else { x >>= 128; }
        if (x & type(uint64).max > 0) { r -= 64; } else { x >>= 64; }
        if (x & type(uint32).max > 0) { r -= 32; } else { x >>= 32; }
        if (x & type(uint16).max > 0) { r -= 16; } else { x >>= 16; }
        if (x & type(uint8).max > 0) { r -= 8; } else { x >>= 8; }
        if (x & 0xf > 0) { r -= 4; } else { x >>= 4; }
        if (x & 0x3 > 0) { r -= 2; } else { x >>= 2; }
        if (x & 0x1 > 0) { r -= 1; }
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

    /// @notice Trading fees an order in epoch `e` has earned so far (booked up to the last change of the range).
    function feesOf(uint256 e, address owner) external view returns (uint256 fee0, uint256 fee1) {
        Epoch storage ep = epochs[e];
        uint256 l = ep.liquidity[owner];
        fee0 = ep.feeOwed0[owner] + (l * (ep.feePerLiq0 - ep.feeDebt0[owner])) / FEE_P;
        fee1 = ep.feeOwed1[owner] + (l * (ep.feePerLiq1 - ep.feeDebt1[owner])) / FEE_P;
    }

    function liquidityOf(uint256 e, address owner) external view returns (uint128) {
        return epochs[e].liquidity[owner];
    }

    function poolKey(bytes32 id) external view returns (PoolKey memory) {
        return keys[id];
    }
}
